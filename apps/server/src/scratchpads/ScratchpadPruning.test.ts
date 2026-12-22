import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ScratchpadError, ThreadId, type OrchestrationV2DomainEvent } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ScratchpadPruning from "./ScratchpadPruning.ts";
import { ScratchpadService } from "./ScratchpadService.ts";

const provideStores = Effect.provide(
  ScratchpadService.layer.pipe(
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provideMerge(
      ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-scratchpad-prune-test-" }),
    ),
    Layer.provideMerge(NodeServices.layer),
  ),
);

// Upstream deletions arrive on a stub stream; the pad store and SQLite are real.
const withPruning = (input: {
  readonly threadEvents?: Queue.Queue<OrchestrationV2DomainEvent>;
  /** Done once the startup prune finished and live deletions are followed. */
  readonly following: Deferred.Deferred<void>;
}) =>
  Effect.provide(
    ScratchpadPruning.layer.pipe(
      Layer.provide(
        Layer.merge(
          Layer.succeed(Orchestrator.OrchestratorV2, {
            streamReactorEvents: () =>
              Stream.unwrap(
                Effect.as(
                  Deferred.succeed(input.following, undefined),
                  input.threadEvents === undefined
                    ? Stream.never
                    : Stream.fromQueue(input.threadEvents),
                ),
              ),
          } as unknown as Orchestrator.OrchestratorV2["Service"]),
          Layer.succeed(OrchestrationEventStore.OrchestrationEventStore, {
            latestApplicationSequence: Effect.succeed(0),
          } as unknown as OrchestrationEventStore.OrchestrationEventStore["Service"]),
        ),
      ),
    ),
  );

const at = "2026-01-01T00:00:00.000Z";

const addThread = Effect.fn("test.addThread")(function* (
  id: string,
  options: { readonly deleted: boolean; readonly rootThreadId?: string },
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
    thread_id: id,
    project_id: "project-scratch",
    title: id,
    default_provider: "codex",
    runtime_mode: "full-access",
    interaction_mode: "default",
    created_at: at,
    updated_at: at,
    deleted_at: options.deleted ? at : null,
    payload_json: JSON.stringify({ lineage: { rootThreadId: options.rootThreadId ?? id } }),
  })}`;
});

const writePad = Effect.fn("test.writePad")(function* (threadId: ThreadId) {
  const pads = yield* ScratchpadService;
  yield* pads.writeAsUser({ threadId, content: threadId, baseRevision: "" });
});

it.effect("startup prune deletes pads of deleted and unknown threads and keeps live ones", () =>
  Effect.gen(function* () {
    const pads = yield* ScratchpadService;
    yield* addThread("live", { deleted: false });
    yield* addThread("deleted", { deleted: true });
    // A live fork does not keep its deleted root's pad.
    yield* addThread("fork", { deleted: false, rootThreadId: "deleted" });
    for (const id of ["live", "deleted", "fork", "unknown"]) yield* writePad(ThreadId.make(id));
    const following = yield* Deferred.make<void>();

    yield* Effect.gen(function* () {
      yield* Deferred.await(following);
      assert.deepStrictEqual((yield* pads.listThreadIds()).toSorted(), [
        ThreadId.make("fork"),
        ThreadId.make("live"),
      ]);
    }).pipe(withPruning({ following }));
  }).pipe(provideStores),
);

it.effect("a thread.deleted event deletes only that thread's pad, not its parent's", () =>
  Effect.gen(function* () {
    const pads = yield* ScratchpadService;
    const parent = ThreadId.make("parent");
    const child = ThreadId.make("child");
    yield* addThread(parent, { deleted: false });
    yield* addThread(child, { deleted: false, rootThreadId: parent });
    yield* writePad(parent);
    yield* writePad(child);
    const threadEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const following = yield* Deferred.make<void>();

    yield* Effect.gen(function* () {
      yield* Deferred.await(following);
      yield* Queue.offer(threadEvents, {
        type: "thread.deleted",
        threadId: child,
      } as unknown as OrchestrationV2DomainEvent);
      yield* pads.subscribe(child).pipe(
        Stream.filter((state) => state.content === ""),
        Stream.runHead,
      );
      assert.deepStrictEqual(yield* pads.listThreadIds(), [parent]);
      assert.strictEqual((yield* pads.read(parent)).content, parent);
    }).pipe(withPruning({ threadEvents, following }));
  }).pipe(provideStores),
);

it.effect("a failed delete does not stop later pads from being pruned", () =>
  Effect.gen(function* () {
    const pads = yield* ScratchpadService;
    const stuck = ThreadId.make("stuck");
    const gone = ThreadId.make("gone");
    const later = ThreadId.make("later");
    yield* addThread(later, { deleted: false });
    // "stuck" is written first, so the startup prune reaches it before "gone".
    for (const id of [stuck, gone, later]) yield* writePad(id);
    const threadEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const following = yield* Deferred.make<void>();

    yield* Effect.gen(function* () {
      yield* Deferred.await(following);
      for (const threadId of [stuck, later]) {
        yield* Queue.offer(threadEvents, {
          type: "thread.deleted",
          threadId,
        } as unknown as OrchestrationV2DomainEvent);
      }
      yield* pads.subscribe(later).pipe(
        Stream.filter((state) => state.content === ""),
        Stream.runHead,
      );
      assert.deepStrictEqual(yield* pads.listThreadIds(), [stuck]);
    }).pipe(
      withPruning({ threadEvents, following }),
      Effect.provideService(ScratchpadService, {
        ...pads,
        deleteForThreads: (threadIds) =>
          threadIds.includes(stuck)
            ? Effect.fail(new ScratchpadError({ reason: "io", message: "stuck" }))
            : pads.deleteForThreads(threadIds),
      }),
    );
  }).pipe(provideStores),
);
