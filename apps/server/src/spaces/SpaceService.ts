import {
  Space,
  SpaceError,
  SpaceId,
  SpaceProjectAssignment,
  SpaceThreadAssignment,
  spaceNameKey,
  type ProjectId,
  type SpaceAssignProjectsInput,
  type SpaceAssignThreadsInput,
  type SpaceCreateInput,
  type SpaceDeleteInput,
  type SpaceRenameInput,
  type SpaceReorderInput,
  type SpaceSnapshot,
  type ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { findSpace } from "./spaceMembership.ts";

const DEFAULT_SPACE_NAME = "Personal";
const DEFAULT_SPACE_KEY = "default_space_id";

const decodeSpaces = Schema.decodeUnknownEffect(Schema.Array(Space));
const decodeProjects = Schema.decodeUnknownEffect(Schema.Array(SpaceProjectAssignment));
const decodeThreads = Schema.decodeUnknownEffect(Schema.Array(SpaceThreadAssignment));

const isSpaceError = Schema.is(SpaceError);

const fail = (reason: SpaceError["reason"], message: string, cause?: unknown) =>
  new SpaceError({ reason, message, ...(cause === undefined ? {} : { cause }) });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  // Every change re-emits the whole snapshot, so slow subscribers need only the newest signal.
  const changes = yield* PubSub.sliding<void>(1);
  const notifyChanged = PubSub.publish(changes, undefined).pipe(Effect.asVoid);

  const newId = Effect.map(random.uuidV4(), (uuid) => SpaceId.make(`space:${uuid}`));
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const insertSpace = Effect.fn("SpaceService.insertSpace")(function* (
    name: string,
    sortKey: number,
  ) {
    const id = yield* newId;
    const now = yield* nowIso;
    yield* sql`
        INSERT INTO fork_spaces (space_id, name, name_key, sort_key, created_at, updated_at)
        VALUES (${id}, ${name}, ${spaceNameKey(name)}, ${sortKey}, ${now}, ${now})
      `;
    return { id, name, sortKey, createdAt: now, updatedAt: now } satisfies Space;
  });

  const spaceColumns = sql`space_id AS "id", name, sort_key AS "sortKey", created_at AS "createdAt",
    updated_at AS "updatedAt"`;
  const selectSpaces = sql`SELECT ${spaceColumns} FROM fork_spaces ORDER BY sort_key ASC, created_at ASC`;

  yield* sql`CREATE TABLE IF NOT EXISTS fork_spaces (space_id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE, sort_key INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`;
  yield* sql`CREATE TABLE IF NOT EXISTS fork_space_projects (project_id TEXT PRIMARY KEY, space_id TEXT NOT NULL)`;
  yield* sql`CREATE TABLE IF NOT EXISTS fork_space_threads (thread_id TEXT PRIMARY KEY, space_id TEXT NOT NULL)`;
  yield* sql`CREATE TABLE IF NOT EXISTS fork_space_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`;

  const storedDefault = sql<{ id: string }>`SELECT m.value AS "id" FROM fork_space_meta m
    JOIN fork_spaces s ON s.space_id = m.value WHERE m.key = ${DEFAULT_SPACE_KEY}`;

  const setDefault = Effect.fn("SpaceService.setDefault")(function* (id: string) {
    yield* sql`INSERT INTO fork_space_meta (key, value) VALUES (${DEFAULT_SPACE_KEY}, ${id})
      ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
    // Rows only place items outside the default.
    yield* sql`DELETE FROM fork_space_projects WHERE space_id = ${id}`;
    yield* sql`DELETE FROM fork_space_threads WHERE space_id = ${id}`;
  });

  /** A missing default, or one naming a deleted space, becomes the first space by sort key. */
  const healDefault = Effect.gen(function* () {
    const stored = yield* storedDefault;
    if (stored[0] !== undefined) return stored[0].id;
    const first = yield* sql<{ id: string }>`SELECT space_id AS "id" FROM fork_spaces
      ORDER BY sort_key ASC, created_at ASC LIMIT 1`;
    const id = first[0]?.id ?? (yield* insertSpace(DEFAULT_SPACE_NAME, 0)).id;
    yield* setDefault(id);
    return id;
  });

  yield* sql.withTransaction(healDefault);

  const storage = <A, E, R>(effect: Effect.Effect<A, E, R>, message: string) =>
    effect.pipe(Effect.mapError((cause) => fail("storage", message, cause)));

  const snapshot = Effect.fn("SpaceService.snapshot")(function* () {
    const read = Effect.gen(function* () {
      const spaces = yield* decodeSpaces(yield* selectSpaces);
      const stored = yield* storedDefault;
      const projects = yield* sql`SELECT project_id AS "projectId", space_id AS "spaceId"
        FROM fork_space_projects ORDER BY project_id`;
      const threads = yield* sql`SELECT thread_id AS "threadId", space_id AS "spaceId"
        FROM fork_space_threads ORDER BY thread_id`;
      // Every write heals the stored default first, so the fallback only covers outside edits.
      const defaultSpaceId = stored[0]?.id ?? spaces[0]?.id;
      if (defaultSpaceId === undefined) {
        return yield* fail("storage", "No workspace exists.");
      }
      return {
        spaces,
        defaultSpaceId: SpaceId.make(defaultSpaceId),
        projects: yield* decodeProjects(projects),
        threads: yield* decodeThreads(threads),
      };
    });
    return yield* storage(read.pipe(NodeSqliteClient.readOnly), "Could not read workspaces.");
  });

  const subscribeSnapshot: SpaceService["Service"]["subscribeSnapshot"] = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading so a change between the two is not lost.
        const subscription = yield* PubSub.subscribe(changes);
        return Stream.concat(
          Stream.fromEffect(snapshot()),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => snapshot())),
        );
      }),
    );

  const spaceExists = (id: string) =>
    sql<{ id: string }>`SELECT space_id AS "id" FROM fork_spaces WHERE space_id = ${id}`.pipe(
      Effect.map((rows) => rows.length > 0),
    );

  const requireSpace = (id: string) =>
    Effect.flatMap(spaceExists(id), (found) =>
      found ? Effect.void : Effect.fail(fail("not_found", `No workspace has id ${id}.`)),
    );

  const nameTakenByOther = (name: string, exceptId?: string) =>
    sql<{
      id: string;
    }>`SELECT space_id AS "id" FROM fork_spaces WHERE name_key = ${spaceNameKey(name)}`.pipe(
      Effect.map((rows) => rows.some((row) => row.id !== exceptId)),
    );

  // Uninterruptible so a cancelled request cannot commit without telling subscribers.
  const write = <A, E, R>(body: (defaultId: string) => Effect.Effect<A, E, R>, message: string) =>
    sql.withTransaction(Effect.flatMap(healDefault, body)).pipe(
      Effect.mapError((error) => (isSpaceError(error) ? error : fail("storage", message, error))),
      Effect.tap(() => notifyChanged),
      Effect.uninterruptible,
    );

  const create: SpaceService["Service"]["create"] = Effect.fn("SpaceService.create")(function* ({
    name,
  }) {
    const trimmed = name.trim();
    return yield* write(
      () =>
        Effect.gen(function* () {
          if (yield* nameTakenByOther(trimmed)) {
            return yield* fail("duplicate_name", `A workspace named "${trimmed}" already exists.`);
          }
          const max = yield* sql<{
            max: number | null;
          }>`SELECT MAX(sort_key) AS "max" FROM fork_spaces`;
          return yield* insertSpace(trimmed, (max[0]?.max ?? -1) + 1);
        }),
      "Could not create the workspace.",
    );
  });

  const rename: SpaceService["Service"]["rename"] = Effect.fn("SpaceService.rename")(function* ({
    spaceId,
    name,
  }) {
    const trimmed = name.trim();
    const now = yield* nowIso;
    yield* write(
      () =>
        Effect.gen(function* () {
          yield* requireSpace(spaceId);
          if (yield* nameTakenByOther(trimmed, spaceId)) {
            return yield* fail("duplicate_name", `A workspace named "${trimmed}" already exists.`);
          }
          yield* sql`UPDATE fork_spaces SET name = ${trimmed}, name_key = ${spaceNameKey(trimmed)},
            updated_at = ${now} WHERE space_id = ${spaceId}`;
        }),
      "Could not rename the workspace.",
    );
  });

  const reorder: SpaceService["Service"]["reorder"] = Effect.fn("SpaceService.reorder")(function* ({
    spaceIds,
  }) {
    const now = yield* nowIso;
    yield* write(
      () =>
        Effect.gen(function* () {
          const rows = yield* sql<{ id: string }>`SELECT space_id AS "id" FROM fork_spaces`;
          const known = new Set(rows.map((row) => row.id));
          if (
            spaceIds.length !== known.size ||
            new Set(spaceIds).size !== known.size ||
            !spaceIds.every((id) => known.has(id))
          ) {
            return yield* fail("invalid_order", "Reorder needs every workspace exactly once.");
          }
          for (const [index, id] of spaceIds.entries()) {
            yield* sql`UPDATE fork_spaces SET sort_key = ${index}, updated_at = ${now}
              WHERE space_id = ${id}`;
          }
        }),
      "Could not reorder the workspaces.",
    );
  });

  const remove: SpaceService["Service"]["delete"] = Effect.fn("SpaceService.delete")(function* ({
    spaceId,
    moveToSpaceId,
  }) {
    yield* write(
      (defaultId) =>
        Effect.gen(function* () {
          yield* requireSpace(spaceId);
          const count = yield* sql<{
            count: number;
          }>`SELECT COUNT(*) AS "count" FROM fork_spaces`;
          if ((count[0]?.count ?? 0) <= 1) {
            return yield* fail("last_space", "The last workspace cannot be deleted.");
          }
          if (moveToSpaceId === spaceId) {
            return yield* fail("invalid_target", "Choose a different workspace to move into.");
          }
          if (!(yield* spaceExists(moveToSpaceId))) {
            return yield* fail("not_found", `No workspace matches "${moveToSpaceId}".`);
          }
          if (spaceId === defaultId) {
            // The default's items have no rows, so handing the default over moves them.
            yield* setDefault(moveToSpaceId);
          } else if (moveToSpaceId === defaultId) {
            yield* sql`DELETE FROM fork_space_projects WHERE space_id = ${spaceId}`;
            yield* sql`DELETE FROM fork_space_threads WHERE space_id = ${spaceId}`;
          } else {
            yield* sql`UPDATE fork_space_projects SET space_id = ${moveToSpaceId} WHERE space_id = ${spaceId}`;
            yield* sql`UPDATE fork_space_threads SET space_id = ${moveToSpaceId} WHERE space_id = ${spaceId}`;
          }
          yield* sql`DELETE FROM fork_spaces WHERE space_id = ${spaceId}`;
        }),
      "Could not delete the workspace.",
    );
  });

  const assignProjects: SpaceService["Service"]["assignProjects"] = Effect.fn(
    "SpaceService.assignProjects",
  )(function* ({ spaceId, projectIds }) {
    yield* write(
      (defaultId) =>
        Effect.gen(function* () {
          yield* requireSpace(spaceId);
          for (const projectId of projectIds) {
            yield* spaceId === defaultId
              ? sql`DELETE FROM fork_space_projects WHERE project_id = ${projectId}`
              : sql`INSERT INTO fork_space_projects (project_id, space_id)
                  VALUES (${projectId}, ${spaceId})
                  ON CONFLICT (project_id) DO UPDATE SET space_id = excluded.space_id`;
          }
        }),
      "Could not move the projects.",
    );
  });

  const assignThreads: SpaceService["Service"]["assignThreads"] = Effect.fn(
    "SpaceService.assignThreads",
  )(function* ({ spaceId, threadIds }) {
    yield* write(
      (defaultId) =>
        Effect.gen(function* () {
          yield* requireSpace(spaceId);
          for (const threadId of threadIds) {
            yield* spaceId === defaultId
              ? sql`DELETE FROM fork_space_threads WHERE thread_id = ${threadId}`
              : sql`INSERT INTO fork_space_threads (thread_id, space_id)
                  VALUES (${threadId}, ${spaceId})
                  ON CONFLICT (thread_id) DO UPDATE SET space_id = excluded.space_id`;
          }
        }),
      "Could not move the chats.",
    );
  });

  const resolve: SpaceService["Service"]["resolve"] = Effect.fn("SpaceService.resolve")(
    function* (idOrName) {
      const match = findSpace(yield* snapshot(), idOrName);
      if (match === undefined) {
        return yield* fail("not_found", `No workspace matches "${idOrName}".`);
      }
      return match;
    },
  );

  const forgetProjects: SpaceService["Service"]["forgetProjects"] = Effect.fn(
    "SpaceService.forgetProjects",
  )(function* (ids) {
    if (ids.length === 0) return;
    // Most deleted projects were never assigned; skipping them spares every client a snapshot.
    const assigned = yield* storage(
      sql`SELECT 1 FROM fork_space_projects WHERE ${sql.in("project_id", ids)} LIMIT 1`.pipe(
        NodeSqliteClient.readOnly,
      ),
      "Could not read the projects' workspaces.",
    );
    if (assigned.length === 0) return;
    yield* write(
      () =>
        Effect.forEach(ids, (id) => sql`DELETE FROM fork_space_projects WHERE project_id = ${id}`, {
          discard: true,
        }),
      "Could not forget the projects' workspaces.",
    );
  });

  const forgetThreads: SpaceService["Service"]["forgetThreads"] = Effect.fn(
    "SpaceService.forgetThreads",
  )(function* (ids) {
    if (ids.length === 0) return;
    // Most deleted chats were never assigned; skipping them spares every client a snapshot.
    const assigned = yield* storage(
      sql`SELECT 1 FROM fork_space_threads WHERE ${sql.in("thread_id", ids)} LIMIT 1`.pipe(
        NodeSqliteClient.readOnly,
      ),
      "Could not read the chats' workspaces.",
    );
    if (assigned.length === 0) return;
    yield* write(
      () =>
        Effect.forEach(ids, (id) => sql`DELETE FROM fork_space_threads WHERE thread_id = ${id}`, {
          discard: true,
        }),
      "Could not forget the chats' workspaces.",
    );
  });

  return SpaceService.of({
    snapshot,
    subscribeSnapshot,
    create,
    rename,
    reorder,
    delete: remove,
    assignProjects,
    assignThreads,
    resolve,
    forgetProjects,
    forgetThreads,
  });
});

// Fork-owned tables created here, not by a numbered migration or orchestration events, so an
// upstream build can ignore them entirely.
export class SpaceService extends Context.Service<
  SpaceService,
  {
    readonly snapshot: () => Effect.Effect<SpaceSnapshot, SpaceError>;
    readonly subscribeSnapshot: () => Stream.Stream<SpaceSnapshot, SpaceError>;
    readonly create: (input: SpaceCreateInput) => Effect.Effect<Space, SpaceError>;
    readonly rename: (input: SpaceRenameInput) => Effect.Effect<void, SpaceError>;
    /** Changes order only: membership follows the stored default, not the first space. */
    readonly reorder: (input: SpaceReorderInput) => Effect.Effect<void, SpaceError>;
    /**
     * Moves the space's projects and scratch chats to `moveToSpaceId`, then removes it. Deleting
     * the default makes `moveToSpaceId` the default.
     */
    readonly delete: (input: SpaceDeleteInput) => Effect.Effect<void, SpaceError>;
    /** Assigning to the default removes the row, as the default needs none. */
    readonly assignProjects: (input: SpaceAssignProjectsInput) => Effect.Effect<void, SpaceError>;
    readonly assignThreads: (input: SpaceAssignThreadsInput) => Effect.Effect<void, SpaceError>;
    /** Matches an exact id, or a name ignoring case and surrounding whitespace. */
    readonly resolve: (idOrName: string) => Effect.Effect<Space, SpaceError>;
    readonly forgetProjects: (ids: ReadonlyArray<ProjectId>) => Effect.Effect<void, SpaceError>;
    readonly forgetThreads: (ids: ReadonlyArray<ThreadId>) => Effect.Effect<void, SpaceError>;
  }
>()("t3/spaces/SpaceService") {
  static readonly layer = Layer.effect(SpaceService, make);
}
