import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as Sqlite from "../persistence/Sqlite.ts";
import { SpaceService } from "./SpaceService.ts";

const provide = Effect.provide(
  SpaceService.layer.pipe(
    Layer.provideMerge(Layer.merge(Sqlite.layerMemory, NodeCrypto.layerSecureRandom)),
  ),
);

const projectId = ProjectId.make("p1");
const threadId = ThreadId.make("t1");

it.effect("starts with one Personal space, the default, and no assignments", () =>
  Effect.gen(function* () {
    const spaces = yield* SpaceService;
    const snapshot = yield* spaces.snapshot();
    assert.deepStrictEqual(
      snapshot.spaces.map((s) => [s.name, s.sortKey]),
      [["Personal", 0]],
    );
    assert.strictEqual(snapshot.defaultSpaceId, snapshot.spaces[0]!.id);
    assert.deepStrictEqual([snapshot.projects, snapshot.threads], [[], []]);
  }).pipe(provide),
);

it.effect("refuses a duplicate name ignoring case and surrounding spaces", () =>
  Effect.gen(function* () {
    const spaces = yield* SpaceService;
    yield* spaces.create({ name: "Work" });
    const error = yield* spaces.create({ name: "  work " }).pipe(Effect.flip);
    assert.strictEqual(error.reason, "duplicate_name");
  }).pipe(provide),
);

it.effect("renaming a space to a new casing of its own name is allowed", () =>
  Effect.gen(function* () {
    const spaces = yield* SpaceService;
    const work = yield* spaces.create({ name: "Work" });
    yield* spaces.rename({ spaceId: work.id, name: "WORK" });
    const snapshot = yield* spaces.snapshot();
    assert.strictEqual(snapshot.spaces.find((s) => s.id === work.id)?.name, "WORK");
    const personal = snapshot.spaces[0]!;
    const clash = yield* spaces.rename({ spaceId: personal.id, name: " work" }).pipe(Effect.flip);
    assert.strictEqual(clash.reason, "duplicate_name");
  }).pipe(provide),
);

it.effect("delete moves projects and scratch chats to the target and refuses the last space", () =>
  Effect.gen(function* () {
    const spaces = yield* SpaceService;
    const work = yield* spaces.create({ name: "Work" });
    const clients = yield* spaces.create({ name: "Clients" });
    const personal = (yield* spaces.snapshot()).spaces[0]!;
    yield* spaces.assignProjects({ spaceId: work.id, projectIds: [projectId] });
    yield* spaces.assignThreads({ spaceId: work.id, threadIds: [threadId] });

    const same = yield* spaces
      .delete({ spaceId: work.id, moveToSpaceId: work.id })
      .pipe(Effect.flip);
    assert.strictEqual(same.reason, "invalid_target");

    yield* spaces.delete({ spaceId: work.id, moveToSpaceId: clients.id });
    let snapshot = yield* spaces.snapshot();
    assert.deepStrictEqual(snapshot.projects, [{ projectId, spaceId: clients.id }]);
    assert.deepStrictEqual(snapshot.threads, [{ threadId, spaceId: clients.id }]);

    // Into the default, the rows go: the default needs none.
    yield* spaces.delete({ spaceId: clients.id, moveToSpaceId: personal.id });
    snapshot = yield* spaces.snapshot();
    assert.deepStrictEqual([snapshot.projects, snapshot.threads], [[], []]);
    assert.deepStrictEqual(
      snapshot.spaces.map((s) => s.id),
      [personal.id],
    );

    const last = yield* spaces
      .delete({ spaceId: personal.id, moveToSpaceId: personal.id })
      .pipe(Effect.flip);
    assert.strictEqual(last.reason, "last_space");
  }).pipe(provide),
);

it.effect("reordering keeps unassigned items in the default workspace", () =>
  Effect.gen(function* () {
    const spaces = yield* SpaceService;
    const work = yield* spaces.create({ name: "Work" });
    const personal = (yield* spaces.snapshot()).spaces[0]!;
    yield* spaces.reorder({ spaceIds: [work.id, personal.id] });
    const snapshot = yield* spaces.snapshot();
    assert.deepStrictEqual(
      snapshot.spaces.map((s) => [s.id, s.sortKey]),
      [
        [work.id, 0],
        [personal.id, 1],
      ],
    );
    assert.strictEqual(snapshot.defaultSpaceId, personal.id);
    const partial = yield* spaces.reorder({ spaceIds: [work.id] }).pipe(Effect.flip);
    assert.strictEqual(partial.reason, "invalid_order");
    const repeated = yield* spaces.reorder({ spaceIds: [work.id, work.id] }).pipe(Effect.flip);
    assert.strictEqual(repeated.reason, "invalid_order");
  }).pipe(provide),
);

it.effect("deleting the default hands it, and its unassigned items, to a non-adjacent target", () =>
  Effect.gen(function* () {
    const spaces = yield* SpaceService;
    const personal = (yield* spaces.snapshot()).spaces[0]!;
    yield* spaces.create({ name: "Work" });
    const clients = yield* spaces.create({ name: "Clients" });
    yield* spaces.assignProjects({ spaceId: clients.id, projectIds: [projectId] });
    yield* spaces.delete({ spaceId: personal.id, moveToSpaceId: clients.id });
    const snapshot = yield* spaces.snapshot();
    assert.strictEqual(snapshot.defaultSpaceId, clients.id);
    // Clients' own row went too: the default holds its items without rows.
    assert.deepStrictEqual(snapshot.projects, []);
  }).pipe(provide),
);

it.effect("assigning to the default leaves no row", () =>
  Effect.gen(function* () {
    const spaces = yield* SpaceService;
    const work = yield* spaces.create({ name: "Work" });
    const personal = (yield* spaces.snapshot()).spaces[0]!;
    yield* spaces.assignProjects({ spaceId: work.id, projectIds: [projectId] });
    yield* spaces.assignThreads({ spaceId: work.id, threadIds: [threadId] });
    yield* spaces.assignProjects({ spaceId: personal.id, projectIds: [projectId] });
    yield* spaces.assignThreads({ spaceId: personal.id, threadIds: [threadId] });
    const snapshot = yield* spaces.snapshot();
    assert.deepStrictEqual([snapshot.projects, snapshot.threads], [[], []]);
  }).pipe(provide),
);

it.effect("a missing or stale stored default heals to the first workspace by sort key", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // A database from before the default was stored, with Work ordered first.
    yield* sql`CREATE TABLE fork_spaces (space_id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE, sort_key INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`;
    for (const [id, name, sortKey] of [
      ["space:work", "Work", 0],
      ["space:personal", "Personal", 1],
    ] as const) {
      yield* sql`INSERT INTO fork_spaces VALUES (${id}, ${name}, ${name.toLowerCase()}, ${sortKey},
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`;
    }
    const defaultOnStart = Effect.flatMap(SpaceService, (spaces) => spaces.snapshot()).pipe(
      Effect.map((snapshot) => snapshot.defaultSpaceId),
      Effect.provide(SpaceService.layer),
    );
    assert.strictEqual(yield* defaultOnStart, "space:work");

    yield* sql`UPDATE fork_space_meta SET value = 'space:gone'`;
    yield* sql`UPDATE fork_spaces SET sort_key = 2 WHERE space_id = 'space:work'`;
    assert.strictEqual(yield* defaultOnStart, "space:personal");
    const stored = yield* sql<{ value: string }>`SELECT value FROM fork_space_meta`;
    assert.deepStrictEqual(stored, [{ value: "space:personal" }]);
  }).pipe(Effect.provide(Layer.merge(Sqlite.layerMemory, NodeCrypto.layerSecureRandom))),
);

it.effect("resolves a space by id or by name ignoring case and whitespace", () =>
  Effect.gen(function* () {
    const spaces = yield* SpaceService;
    const work = yield* spaces.create({ name: "Work" });
    assert.strictEqual((yield* spaces.resolve(work.id)).id, work.id);
    assert.strictEqual((yield* spaces.resolve("  WORK ")).id, work.id);
    const missing = yield* spaces.resolve("nope").pipe(Effect.flip);
    assert.strictEqual(missing.reason, "not_found");
  }).pipe(provide),
);

it.effect("forgetting projects and threads drops their assignments", () =>
  Effect.gen(function* () {
    const spaces = yield* SpaceService;
    const work = yield* spaces.create({ name: "Work" });
    yield* spaces.assignProjects({ spaceId: work.id, projectIds: [projectId] });
    yield* spaces.assignThreads({ spaceId: work.id, threadIds: [threadId] });
    yield* spaces.forgetProjects([projectId]);
    yield* spaces.forgetThreads([threadId]);
    const snapshot = yield* spaces.snapshot();
    assert.deepStrictEqual([snapshot.projects, snapshot.threads], [[], []]);
  }).pipe(provide),
);

it.effect("assigning to an unknown space fails not_found", () =>
  Effect.gen(function* () {
    const spaces = yield* SpaceService;
    const personal = (yield* spaces.snapshot()).spaces[0]!;
    const error = yield* spaces
      .assignProjects({ spaceId: `${personal.id}x` as typeof personal.id, projectIds: [projectId] })
      .pipe(Effect.flip);
    assert.strictEqual(error.reason, "not_found");
  }).pipe(provide),
);

it.effect("subscribers get a fresh snapshot after each change", () =>
  Effect.gen(function* () {
    const spaces = yield* SpaceService;
    const subscribed = yield* Deferred.make<void>();
    const seen = yield* spaces.subscribeSnapshot().pipe(
      Stream.tap(() => Deferred.succeed(subscribed, undefined)),
      Stream.takeUntil((snapshot) => snapshot.spaces.length === 2),
      Stream.runCollect,
      Effect.forkChild,
    );
    yield* Deferred.await(subscribed);
    yield* spaces.create({ name: "Work" });
    const snapshots = yield* Fiber.join(seen);
    assert.strictEqual(snapshots.at(-1)?.spaces.length, 2);
  }).pipe(provide),
);
