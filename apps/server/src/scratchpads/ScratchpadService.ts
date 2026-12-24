// oxlint-disable effecttsgo/node-builtin-import -- synchronous sha256 of pad text and thread ids
import * as NodeCrypto from "node:crypto";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  SCRATCHPAD_DEFAULT_LANGUAGE,
  SCRATCHPAD_MAX_BYTES,
  ScratchpadError,
  ThreadId,
  type ScratchpadSaveAsInput,
  type ScratchpadSaveAsResult,
  type ScratchpadSettingsInput,
  type ScratchpadState,
  type ScratchpadWriteInput,
  type ScratchpadWriteResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";

const isScratchpadError = Schema.is(ScratchpadError);

const fail = (reason: ScratchpadError["reason"], message: string, cause?: unknown) =>
  new ScratchpadError({ reason, message, ...(cause === undefined ? {} : { cause }) });

const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

// The revision stands for the text, so this compares states without comparing up to 1 MB.
const sameState = (a: ScratchpadState, b: ScratchpadState) =>
  a.revision === b.revision &&
  a.language === b.language &&
  a.agentAccess === b.agentAccess &&
  a.savePath === b.savePath &&
  a.hasPrevious === b.hasPrevious;

const requireWithinCap = (content: string) =>
  Buffer.byteLength(content, "utf8") > SCRATCHPAD_MAX_BYTES
    ? Effect.fail(fail("too_large", "The scratchpad holds at most 1 MB."))
    : Effect.void;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const directory = path.join(stateDir, "scratchpads");
  const lock = yield* Semaphore.make(1);
  // Unbounded: subscribers filter by thread, so dropping an id could lose their only signal.
  const changes = yield* PubSub.unbounded<ThreadId>();

  yield* sql`CREATE TABLE IF NOT EXISTS fork_scratchpads (thread_id TEXT PRIMARY KEY, language TEXT NOT NULL, agent_access INTEGER NOT NULL, save_path TEXT, updated_at TEXT NOT NULL)`;

  const textPath = (threadId: ThreadId) => path.join(directory, `${sha256(threadId)}.txt`);
  const previousPath = (threadId: ThreadId) => path.join(directory, `${sha256(threadId)}.prev.txt`);

  const readIfExists = (filePath: string) =>
    fs.readFileString(filePath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );
  const readText = (threadId: ThreadId) =>
    Effect.map(readIfExists(textPath(threadId)), (text) => text ?? "");

  const writeFile = (filePath: string, contents: string, newFileMode?: number) =>
    writeFileStringAtomically({ filePath, contents, newFileMode }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
  const writeText = (threadId: ThreadId, content: string) =>
    content === ""
      ? fs.remove(textPath(threadId), { force: true })
      : writeFile(textPath(threadId), content);
  const keepPrevious = (threadId: ThreadId, text: string) =>
    text === "" ? Effect.void : writeFile(previousPath(threadId), text);

  const settings = (threadId: ThreadId) =>
    sql<{ language: string; agentAccess: number; savePath: string | null }>`SELECT language,
      agent_access AS "agentAccess", save_path AS "savePath"
      FROM fork_scratchpads WHERE thread_id = ${threadId}`.pipe(Effect.map((rows) => rows[0]));

  /** Runs before any file write: pruning finds pads through their rows. */
  const touchRow = Effect.fn("ScratchpadService.touchRow")(function* (threadId: ThreadId) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`INSERT INTO fork_scratchpads (thread_id, language, agent_access, updated_at)
      VALUES (${threadId}, ${SCRATCHPAD_DEFAULT_LANGUAGE}, 0, ${now})
      ON CONFLICT (thread_id) DO UPDATE SET updated_at = excluded.updated_at`;
  });

  const io = <A, E, R>(effect: Effect.Effect<A, E, R>, message: string) =>
    effect.pipe(
      Effect.mapError((error) => (isScratchpadError(error) ? error : fail("io", message, error))),
    );

  // Uninterruptible so a cancelled request cannot write without telling subscribers.
  const mutate = <A, E, R>(threadId: ThreadId, body: Effect.Effect<A, E, R>, message: string) =>
    lock.withPermit(
      io(body, message).pipe(
        Effect.tap(() => PubSub.publish(changes, threadId)),
        Effect.uninterruptible,
      ),
    );

  const read: ScratchpadService["Service"]["read"] = Effect.fn("ScratchpadService.read")(
    function* (threadId) {
      // Locked so the text and the previous-version flag come from the same write.
      return yield* lock.withPermit(
        io(
          Effect.gen(function* () {
            const row = yield* settings(threadId);
            const content = yield* readText(threadId);
            return {
              threadId,
              content,
              revision: sha256(content),
              language: row?.language ?? SCRATCHPAD_DEFAULT_LANGUAGE,
              agentAccess: row?.agentAccess === 1,
              savePath: row?.savePath ?? null,
              hasPrevious: yield* fs.exists(previousPath(threadId)),
            };
          }),
          "Could not read the scratchpad.",
        ),
      );
    },
  );

  const subscribe: ScratchpadService["Service"]["subscribe"] = (threadId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading so a change between the two is not lost.
        const subscription = yield* PubSub.subscribe(changes);
        return Stream.concat(
          Stream.fromEffect(read(threadId)),
          Stream.fromSubscription(subscription).pipe(
            // Each batch holds every change queued since the last read: one read covers them.
            Stream.chunks,
            Stream.filter((batch) => batch.includes(threadId)),
            Stream.mapEffect(() => read(threadId)),
          ),
        ).pipe(Stream.changesWith(sameState));
      }),
    );

  const writeAsUser: ScratchpadService["Service"]["writeAsUser"] = Effect.fn(
    "ScratchpadService.writeAsUser",
  )(function* ({ threadId, content, baseRevision }) {
    yield* requireWithinCap(content);
    return yield* mutate(
      threadId,
      Effect.gen(function* () {
        const current = yield* readText(threadId);
        const replacedNewer =
          baseRevision !== sha256(current) && current !== "" && current !== content;
        yield* touchRow(threadId);
        if (replacedNewer) yield* keepPrevious(threadId, current);
        yield* writeText(threadId, content);
        return { revision: sha256(content), replacedNewer };
      }),
      "Could not save the scratchpad.",
    );
  });

  const clear: ScratchpadService["Service"]["clear"] = Effect.fn("ScratchpadService.clear")(
    function* (threadId) {
      yield* mutate(
        threadId,
        Effect.gen(function* () {
          const current = yield* readText(threadId);
          yield* touchRow(threadId);
          yield* keepPrevious(threadId, current);
          yield* writeText(threadId, "");
        }),
        "Could not clear the scratchpad.",
      );
    },
  );

  const restorePrevious: ScratchpadService["Service"]["restorePrevious"] = Effect.fn(
    "ScratchpadService.restorePrevious",
  )(function* (threadId) {
    yield* mutate(
      threadId,
      Effect.gen(function* () {
        const previous = yield* readIfExists(previousPath(threadId));
        if (previous === null) {
          return yield* fail("no_previous", "There is no previous version to restore.");
        }
        const current = yield* readText(threadId);
        yield* touchRow(threadId);
        // Kept even when empty, so restoring again swaps back.
        yield* writeFile(previousPath(threadId), current);
        yield* writeText(threadId, previous);
      }),
      "Could not restore the previous version.",
    );
  });

  const setSettings: ScratchpadService["Service"]["setSettings"] = Effect.fn(
    "ScratchpadService.setSettings",
  )(function* ({ threadId, language, agentAccess }) {
    yield* mutate(
      threadId,
      Effect.gen(function* () {
        yield* touchRow(threadId);
        if (language !== undefined) {
          yield* sql`UPDATE fork_scratchpads SET language = ${language} WHERE thread_id = ${threadId}`;
        }
        if (agentAccess !== undefined) {
          yield* sql`UPDATE fork_scratchpads SET agent_access = ${agentAccess ? 1 : 0}
            WHERE thread_id = ${threadId}`;
        }
      }),
      "Could not change the scratchpad settings.",
    );
  });

  // Not size-capped: it is how text too large to store gets out of the editor.
  const saveAs: ScratchpadService["Service"]["saveAs"] = Effect.fn("ScratchpadService.saveAs")(
    function* (input) {
      const expanded = input.path.startsWith("~/")
        ? expandHomePath(input.path, yield* HostProcess.HomeDirectory)
        : input.path;
      if (!path.isAbsolute(expanded)) {
        return yield* fail("invalid_path", "Enter an absolute path, or one starting with ~/.");
      }
      const target = path.resolve(expanded);
      return yield* mutate(
        input.threadId,
        Effect.gen(function* () {
          if (!input.overwrite && (yield* fs.exists(target))) {
            return yield* fail("exists", `A file already exists at ${target}.`);
          }
          // An export is the user's own file, so not owner-only like the pads.
          yield* writeFile(target, input.content ?? (yield* readText(input.threadId)), 0o644);
          yield* touchRow(input.threadId);
          yield* sql`UPDATE fork_scratchpads SET save_path = ${target}
            WHERE thread_id = ${input.threadId}`;
          return { path: target };
        }),
        "Could not save the file.",
      );
    },
  );

  /** `keep` copies the replaced text to the previous version; an append replaces nothing. */
  const agentWrite = (
    threadId: ThreadId,
    keep: boolean,
    next: (current: string) => Effect.Effect<string, ScratchpadError>,
  ) =>
    lock.withPermit(
      io(
        Effect.gen(function* () {
          const row = yield* settings(threadId);
          if (row?.agentAccess !== 1) {
            return yield* fail("not_shared", "This scratchpad is not shared with the agent.");
          }
          const current = yield* readText(threadId);
          const content = yield* next(current);
          const result = { revision: sha256(content), replacedNewer: false };
          // A no-op must leave the previous version alone.
          if (content === current) return result;
          yield* requireWithinCap(content);
          yield* touchRow(threadId);
          if (keep) yield* keepPrevious(threadId, current);
          yield* writeText(threadId, content);
          yield* PubSub.publish(changes, threadId);
          return result;
        }),
        "Could not save the scratchpad.",
      ).pipe(Effect.uninterruptible),
    );

  const writeAsAgent: ScratchpadService["Service"]["writeAsAgent"] = Effect.fn(
    "ScratchpadService.writeAsAgent",
  )(function* ({ threadId, content, expectedRevision }) {
    return yield* agentWrite(threadId, true, (current) =>
      sha256(current) === expectedRevision
        ? Effect.succeed(content)
        : Effect.fail(fail("conflict", "The scratchpad changed. Read it again before writing.")),
    );
  });

  const appendAsAgent: ScratchpadService["Service"]["appendAsAgent"] = Effect.fn(
    "ScratchpadService.appendAsAgent",
  )(function* ({ threadId, text }) {
    return yield* agentWrite(threadId, false, (current) => {
      // Keeps an appended note off the last line.
      const separator = text === "" || current === "" || current.endsWith("\n") ? "" : "\n";
      return Effect.succeed(current + separator + text);
    });
  });

  const deleteForThreads: ScratchpadService["Service"]["deleteForThreads"] = Effect.fn(
    "ScratchpadService.deleteForThreads",
  )(function* (threadIds) {
    for (const threadId of threadIds) {
      // Files first: a failure keeps the row, so a later prune retries.
      yield* mutate(
        threadId,
        Effect.gen(function* () {
          yield* fs.remove(textPath(threadId), { force: true });
          yield* fs.remove(previousPath(threadId), { force: true });
          yield* sql`DELETE FROM fork_scratchpads WHERE thread_id = ${threadId}`;
        }),
        "Could not delete the scratchpad.",
      );
    }
  });

  const listThreadIds: ScratchpadService["Service"]["listThreadIds"] = Effect.fn(
    "ScratchpadService.listThreadIds",
  )(function* () {
    const rows = yield* io(
      sql<{ threadId: string }>`SELECT thread_id AS "threadId" FROM fork_scratchpads`,
      "Could not list the scratchpads.",
    );
    return rows.map((row) => ThreadId.make(row.threadId));
  });

  return ScratchpadService.of({
    read,
    subscribe,
    writeAsUser,
    clear,
    restorePrevious,
    setSettings,
    saveAs,
    writeAsAgent,
    appendAsAgent,
    deleteForThreads,
    listThreadIds,
  });
});

// Fork-owned table and files, outside migrations and orchestration events, so an upstream
// build can ignore them entirely.
export class ScratchpadService extends Context.Service<
  ScratchpadService,
  {
    readonly read: (threadId: ThreadId) => Effect.Effect<ScratchpadState, ScratchpadError>;
    /** The current state, then each changed state of this thread's pad. */
    readonly subscribe: (threadId: ThreadId) => Stream.Stream<ScratchpadState, ScratchpadError>;
    /** Always lands; newer text it replaces is kept as the previous version. */
    readonly writeAsUser: (
      input: ScratchpadWriteInput,
    ) => Effect.Effect<ScratchpadWriteResult, ScratchpadError>;
    readonly clear: (threadId: ThreadId) => Effect.Effect<void, ScratchpadError>;
    /** Swaps the current and previous text. */
    readonly restorePrevious: (threadId: ThreadId) => Effect.Effect<void, ScratchpadError>;
    readonly setSettings: (input: ScratchpadSettingsInput) => Effect.Effect<void, ScratchpadError>;
    readonly saveAs: (
      input: ScratchpadSaveAsInput,
    ) => Effect.Effect<ScratchpadSaveAsResult, ScratchpadError>;
    readonly writeAsAgent: (input: {
      readonly threadId: ThreadId;
      readonly content: string;
      readonly expectedRevision: string;
    }) => Effect.Effect<ScratchpadWriteResult, ScratchpadError>;
    readonly appendAsAgent: (input: {
      readonly threadId: ThreadId;
      readonly text: string;
    }) => Effect.Effect<ScratchpadWriteResult, ScratchpadError>;
    readonly deleteForThreads: (
      threadIds: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<void, ScratchpadError>;
    readonly listThreadIds: () => Effect.Effect<ReadonlyArray<ThreadId>, ScratchpadError>;
  }
>()("t3/scratchpads/ScratchpadService") {
  static readonly layer = Layer.effect(ScratchpadService, make);
}
