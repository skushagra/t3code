import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { SCRATCHPAD_MAX_BYTES, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { ScratchpadService } from "./ScratchpadService.ts";

const provide = Effect.provide(
  ScratchpadService.layer.pipe(
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provideMerge(
      ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-scratchpad-test-" }),
    ),
    Layer.provideMerge(NodeServices.layer),
  ),
);

const threadId = ThreadId.make("t1");
const EMPTY_REVISION = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const padFiles = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const directory = path.join(stateDir, "scratchpads");
  return (yield* fs.exists(directory)) ? (yield* fs.readDirectory(directory)).toSorted() : [];
});

it.effect(
  "an unknown thread reads as an empty markdown pad, private, revision of the empty string",
  () =>
    Effect.gen(function* () {
      const pads = yield* ScratchpadService;
      assert.deepStrictEqual(yield* pads.read(threadId), {
        threadId,
        content: "",
        revision: EMPTY_REVISION,
        language: "markdown",
        agentAccess: false,
        savePath: null,
        hasPrevious: false,
      });
      assert.deepStrictEqual(yield* pads.listThreadIds(), []);
    }).pipe(provide),
);

it.effect("writeAsUser on the current revision saves without a previous version", () =>
  Effect.gen(function* () {
    const pads = yield* ScratchpadService;
    const first = yield* pads.writeAsUser({
      threadId,
      content: "one",
      baseRevision: EMPTY_REVISION,
    });
    const second = yield* pads.writeAsUser({
      threadId,
      content: "two",
      baseRevision: first.revision,
    });
    assert.strictEqual(second.replacedNewer, false);
    const state = yield* pads.read(threadId);
    assert.deepStrictEqual(
      [state.content, state.revision, state.hasPrevious],
      ["two", second.revision, false],
    );
    assert.strictEqual((yield* padFiles).length, 1);
    assert.deepStrictEqual(yield* pads.listThreadIds(), [threadId]);
  }).pipe(provide),
);

it.effect(
  "writeAsUser on a stale revision keeps the replaced text as previous and reports replacedNewer",
  () =>
    Effect.gen(function* () {
      const pads = yield* ScratchpadService;
      yield* pads.writeAsUser({ threadId, content: "newer", baseRevision: EMPTY_REVISION });
      const result = yield* pads.writeAsUser({
        threadId,
        content: "mine",
        baseRevision: EMPTY_REVISION,
      });
      assert.strictEqual(result.replacedNewer, true);
      assert.strictEqual((yield* pads.read(threadId)).content, "mine");
      yield* pads.restorePrevious(threadId);
      assert.strictEqual((yield* pads.read(threadId)).content, "newer");
    }).pipe(provide),
);

it.effect(
  "writeAsAgent refuses not_shared when agent access is off, and conflict on a stale revision",
  () =>
    Effect.gen(function* () {
      const pads = yield* ScratchpadService;
      const input = { threadId, content: "agent", expectedRevision: EMPTY_REVISION };
      assert.strictEqual((yield* pads.writeAsAgent(input).pipe(Effect.flip)).reason, "not_shared");
      const appendError = yield* pads.appendAsAgent({ threadId, text: "x" }).pipe(Effect.flip);
      assert.strictEqual(appendError.reason, "not_shared");

      yield* pads.setSettings({ threadId, agentAccess: true, language: "typescript" });
      yield* pads.writeAsAgent(input);
      assert.strictEqual((yield* pads.writeAsAgent(input).pipe(Effect.flip)).reason, "conflict");
      const state = yield* pads.read(threadId);
      assert.deepStrictEqual(
        [state.content, state.language, state.agentAccess],
        ["agent", "typescript", true],
      );
    }).pipe(provide),
);

it.effect(
  "appendAsAgent adds text at the end and leaves the previous version an agent replace kept",
  () =>
    Effect.gen(function* () {
      const pads = yield* ScratchpadService;
      const mine = yield* pads.writeAsUser({
        threadId,
        content: "mine",
        baseRevision: EMPTY_REVISION,
      });
      yield* pads.setSettings({ threadId, agentAccess: true });
      yield* pads.writeAsAgent({ threadId, content: "agent", expectedRevision: mine.revision });
      yield* pads.appendAsAgent({ threadId, text: " end" });
      assert.strictEqual((yield* pads.read(threadId)).content, "agent\n end");
      yield* pads.restorePrevious(threadId);
      assert.strictEqual((yield* pads.read(threadId)).content, "mine");
    }).pipe(provide),
);

it.effect("appendAsAgent adds no second newline, and none to an empty pad", () =>
  Effect.gen(function* () {
    const pads = yield* ScratchpadService;
    yield* pads.setSettings({ threadId, agentAccess: true });
    yield* pads.appendAsAgent({ threadId, text: "one\n" });
    yield* pads.appendAsAgent({ threadId, text: "two" });
    const state = yield* pads.read(threadId);
    assert.deepStrictEqual([state.content, state.hasPrevious], ["one\ntwo", false]);
  }).pipe(provide),
);

it.effect("agent writes that change nothing keep the previous version and publish nothing", () =>
  Effect.gen(function* () {
    const pads = yield* ScratchpadService;
    yield* pads.writeAsUser({ threadId, content: "a", baseRevision: EMPTY_REVISION });
    const { revision } = yield* pads.writeAsUser({ threadId, content: "b", baseRevision: "stale" });
    yield* pads.setSettings({ threadId, agentAccess: true });
    const first = yield* Deferred.make<void>();
    const fiber = yield* pads.subscribe(threadId).pipe(
      Stream.tap(() => Deferred.succeed(first, undefined)),
      Stream.take(2),
      Stream.runCollect,
      Effect.forkChild,
    );
    yield* Deferred.await(first);
    const unchanged = { revision, replacedNewer: false };
    assert.deepStrictEqual(
      yield* pads.writeAsAgent({ threadId, content: "b", expectedRevision: revision }),
      unchanged,
    );
    assert.deepStrictEqual(yield* pads.appendAsAgent({ threadId, text: "" }), unchanged);
    yield* pads.setSettings({ threadId, language: "json" });
    const states = yield* Fiber.join(fiber);
    assert.deepStrictEqual(
      Array.from(states, (state) => state.language),
      ["markdown", "json"],
    );
    yield* pads.restorePrevious(threadId);
    assert.strictEqual((yield* pads.read(threadId)).content, "a");
  }).pipe(provide),
);

it.effect(
  "an agent write followed by a stale writeAsUser keeps the agent's text as the previous version and reports replacedNewer true",
  () =>
    Effect.gen(function* () {
      const pads = yield* ScratchpadService;
      const base = yield* pads.writeAsUser({
        threadId,
        content: "mine",
        baseRevision: EMPTY_REVISION,
      });
      yield* pads.setSettings({ threadId, agentAccess: true });
      yield* pads.writeAsAgent({ threadId, content: "agent", expectedRevision: base.revision });
      const result = yield* pads.writeAsUser({
        threadId,
        content: "mine, edited",
        baseRevision: base.revision,
      });
      assert.strictEqual(result.replacedNewer, true);
      yield* pads.restorePrevious(threadId);
      assert.strictEqual((yield* pads.read(threadId)).content, "agent");
    }).pipe(provide),
);

it.effect(
  "clear then restorePrevious brings the text back, and restoring again swaps it back",
  () =>
    Effect.gen(function* () {
      const pads = yield* ScratchpadService;
      const error = yield* pads.restorePrevious(threadId).pipe(Effect.flip);
      assert.strictEqual(error.reason, "no_previous");

      yield* pads.writeAsUser({ threadId, content: "keep", baseRevision: EMPTY_REVISION });
      yield* pads.clear(threadId);
      // Clearing an empty pad must not overwrite the kept text.
      yield* pads.clear(threadId);
      assert.strictEqual((yield* pads.read(threadId)).content, "");
      yield* pads.restorePrevious(threadId);
      assert.strictEqual((yield* pads.read(threadId)).content, "keep");
      yield* pads.restorePrevious(threadId);
      const state = yield* pads.read(threadId);
      assert.deepStrictEqual([state.content, state.hasPrevious], ["", true]);
    }).pipe(provide),
);

it.effect("writes over 1048576 UTF-8 bytes fail too_large on user, agent and append paths", () =>
  Effect.gen(function* () {
    const pads = yield* ScratchpadService;
    yield* pads.setSettings({ threadId, agentAccess: true });
    // Two bytes per character, so the character count stays under the cap.
    const over = "é".repeat(SCRATCHPAD_MAX_BYTES / 2 + 1);
    const full = "a".repeat(SCRATCHPAD_MAX_BYTES);
    const user = pads.writeAsUser({ threadId, content: over, baseRevision: EMPTY_REVISION });
    const agent = pads.writeAsAgent({ threadId, content: over, expectedRevision: EMPTY_REVISION });
    assert.strictEqual((yield* user.pipe(Effect.flip)).reason, "too_large");
    assert.strictEqual((yield* agent.pipe(Effect.flip)).reason, "too_large");
    yield* pads.writeAsUser({ threadId, content: full, baseRevision: EMPTY_REVISION });
    const append = yield* pads.appendAsAgent({ threadId, text: "a" }).pipe(Effect.flip);
    assert.strictEqual(append.reason, "too_large");
    assert.strictEqual((yield* pads.read(threadId)).content.length, SCRATCHPAD_MAX_BYTES);
  }).pipe(provide),
);

it.effect("thread ids containing ':' '%' and 500 characters all round-trip", () =>
  Effect.gen(function* () {
    const pads = yield* ScratchpadService;
    const ids = ["a:b", "a%3Ab", "x".repeat(500)].map((id) => ThreadId.make(id));
    for (const id of ids) {
      yield* pads.writeAsUser({ threadId: id, content: id, baseRevision: EMPTY_REVISION });
    }
    for (const id of ids) {
      assert.strictEqual((yield* pads.read(id)).content, id);
    }
    assert.deepStrictEqual((yield* pads.listThreadIds()).toSorted(), ids.toSorted());
  }).pipe(provide),
);

it.effect(
  "saveAs refuses a relative path, refuses an existing file without overwrite, writes with overwrite, exports input.content when given, and records savePath",
  () =>
    Effect.gen(function* () {
      const pads = yield* ScratchpadService;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const target = path.join(baseDir, "export.md");
      yield* pads.writeAsUser({ threadId, content: "stored", baseRevision: EMPTY_REVISION });

      const relative = yield* pads
        .saveAs({ threadId, path: "export.md", overwrite: true })
        .pipe(Effect.flip);
      assert.strictEqual(relative.reason, "invalid_path");

      const saved = yield* pads
        .saveAs({ threadId, path: "~/export.md", overwrite: false })
        .pipe(Effect.provideService(HostProcess.HomeDirectory, baseDir));
      assert.strictEqual(saved.path, target);
      assert.strictEqual(yield* fs.readFileString(target), "stored");
      assert.strictEqual((yield* pads.read(threadId)).savePath, target);
      if (HostProcess.Platform.defaultValue() !== "win32") {
        // An export is an ordinary file: 0644 less the umask, unlike the owner-only pad files.
        const ordinary = path.join(baseDir, "ordinary");
        yield* fs.writeFileString(ordinary, "", { mode: 0o644 });
        const mode = (file: string) => Effect.map(fs.stat(file), (info) => info.mode & 0o777);
        assert.strictEqual(yield* mode(target), yield* mode(ordinary));
      }

      const exists = yield* pads
        .saveAs({ threadId, path: target, overwrite: false })
        .pipe(Effect.flip);
      assert.strictEqual(exists.reason, "exists");

      const content = "a".repeat(SCRATCHPAD_MAX_BYTES + 1);
      yield* pads.saveAs({ threadId, path: target, overwrite: true, content });
      assert.strictEqual((yield* fs.readFileString(target)).length, content.length);
      assert.strictEqual((yield* pads.read(threadId)).content, "stored");
    }).pipe(provide),
);

it.effect(
  "subscribe emits the current state and then the state after a write to that thread only, never the same state twice",
  () =>
    Effect.gen(function* () {
      const pads = yield* ScratchpadService;
      const first = yield* Deferred.make<void>();
      const fiber = yield* pads.subscribe(threadId).pipe(
        Stream.tap(() => Deferred.succeed(first, undefined)),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Deferred.await(first);
      // Both publish a change that leaves the state as it was.
      yield* pads.setSettings({ threadId, language: "markdown" });
      yield* pads.clear(threadId);
      yield* pads.writeAsUser({
        threadId: ThreadId.make("other"),
        content: "no",
        baseRevision: EMPTY_REVISION,
      });
      yield* pads.writeAsUser({ threadId, content: "yes", baseRevision: EMPTY_REVISION });
      const states = yield* Fiber.join(fiber);
      assert.deepStrictEqual(
        Array.from(states, (state) => [state.threadId, state.content]),
        [
          [threadId, ""],
          [threadId, "yes"],
        ],
      );
    }).pipe(provide),
);

it.effect("deleteForThreads removes the row and both files", () =>
  Effect.gen(function* () {
    const pads = yield* ScratchpadService;
    const sql = yield* SqlClient.SqlClient;
    yield* pads.writeAsUser({ threadId, content: "one", baseRevision: EMPTY_REVISION });
    yield* pads.writeAsUser({ threadId, content: "two", baseRevision: "stale" });
    assert.strictEqual((yield* padFiles).length, 2);

    yield* pads.deleteForThreads([threadId]);
    assert.deepStrictEqual(yield* padFiles, []);
    assert.deepStrictEqual(yield* sql`SELECT * FROM fork_scratchpads`, []);
  }).pipe(provide),
);
