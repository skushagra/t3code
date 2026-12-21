import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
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

it.effect("starts with one Personal space and no assignments", () =>
  Effect.gen(function* () {
    const spaces = yield* SpaceService;
    const snapshot = yield* spaces.snapshot();
    assert.deepStrictEqual(
      snapshot.spaces.map((s) => [s.name, s.sortKey]),
      [["Personal", 0]],
    );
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
    const snapshot = yield* spaces.rename({ spaceId: work.id, name: "WORK" });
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
    const personal = (yield* spaces.snapshot()).spaces[0]!;
    yield* spaces.assignProjects({ spaceId: work.id, projectIds: [projectId] });
    yield* spaces.assignThreads({ spaceId: work.id, threadIds: [threadId] });

    const same = yield* spaces
      .delete({ spaceId: work.id, moveToSpaceId: work.id })
      .pipe(Effect.flip);
    assert.strictEqual(same.reason, "invalid_target");

    const snapshot = yield* spaces.delete({ spaceId: work.id, moveToSpaceId: personal.id });
    assert.deepStrictEqual(snapshot.projects, [{ projectId, spaceId: personal.id }]);
    assert.deepStrictEqual(snapshot.threads, [{ threadId, spaceId: personal.id }]);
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

it.effect("reorder requires every space exactly once", () =>
  Effect.gen(function* () {
    const spaces = yield* SpaceService;
    const work = yield* spaces.create({ name: "Work" });
    const personal = (yield* spaces.snapshot()).spaces[0]!;
    const snapshot = yield* spaces.reorder({ spaceIds: [work.id, personal.id] });
    assert.deepStrictEqual(
      snapshot.spaces.map((s) => [s.id, s.sortKey]),
      [
        [work.id, 0],
        [personal.id, 1],
      ],
    );
    const partial = yield* spaces.reorder({ spaceIds: [work.id] }).pipe(Effect.flip);
    assert.strictEqual(partial.reason, "invalid_order");
    const repeated = yield* spaces.reorder({ spaceIds: [work.id, work.id] }).pipe(Effect.flip);
    assert.strictEqual(repeated.reason, "invalid_order");
  }).pipe(provide),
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
