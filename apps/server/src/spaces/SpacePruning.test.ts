import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  ProjectId,
  ThreadId,
  type ApplicationStoredEvent,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as SpacePruning from "./SpacePruning.ts";
import { SpaceService } from "./SpaceService.ts";

const provideStores = Effect.provide(
  SpaceService.layer.pipe(
    Layer.provideMerge(Layer.merge(Sqlite.layerMemory, NodeCrypto.layerSecureRandom)),
  ),
);

const fromQueue = <A>(queue: Queue.Queue<A> | undefined) =>
  queue === undefined ? Stream.never : Stream.fromQueue(queue);

// Upstream deletions arrive on stub streams; the space store and SQLite are real.
const withPruning = (input: {
  readonly threadEvents?: Queue.Queue<OrchestrationV2DomainEvent>;
  readonly applicationEvents?: Queue.Queue<ApplicationStoredEvent>;
  /** Done once the startup prune finished and live deletions are followed. */
  readonly following?: Deferred.Deferred<void>;
}) =>
  Effect.provide(
    SpacePruning.layer.pipe(
      Layer.provide(
        Layer.merge(
          Layer.succeed(Orchestrator.OrchestratorV2, {
            streamReactorEvents: () =>
              Stream.unwrap(
                Effect.as(
                  input.following === undefined
                    ? Effect.void
                    : Deferred.succeed(input.following, undefined),
                  fromQueue(input.threadEvents),
                ),
              ),
          } as unknown as Orchestrator.OrchestratorV2["Service"]),
          Layer.succeed(OrchestrationEventStore.OrchestrationEventStore, {
            latestApplicationSequence: Effect.succeed(0),
            streamProjectedApplicationEvents: (request: {
              readonly filter?: (event: ApplicationStoredEvent) => boolean;
              readonly project: (event: ApplicationStoredEvent) => unknown;
            }) =>
              fromQueue(input.applicationEvents).pipe(
                Stream.filter(request.filter ?? (() => true)),
                Stream.map(request.project),
              ),
          } as unknown as OrchestrationEventStore.OrchestrationEventStore["Service"]),
        ),
      ),
    ),
  );

// The default workspace keeps no rows, so assignments go to another one.
const workSpaceId = Effect.flatMap(SpaceService, (spaces) =>
  Effect.map(spaces.create({ name: "Work" }), (space) => space.id),
);

const at = "2026-01-01T00:00:00.000Z";

const addThread = Effect.fn("test.addThread")(function* (
  id: string,
  options: {
    readonly deleted: boolean;
    readonly rootThreadId?: string;
    readonly projectId?: string;
  },
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
    thread_id: id,
    project_id: options.projectId ?? "project-scratch",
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

it.effect("a deleted thread's workspace assignment is dropped once no fork of it is left", () =>
  Effect.gen(function* () {
    const spaces = yield* SpaceService;
    const sql = yield* SqlClient.SqlClient;
    const spaceId = yield* workSpaceId;
    const root = ThreadId.make("root");
    const fork = ThreadId.make("fork");
    const marker = ThreadId.make("marker");
    yield* addThread(root, { deleted: false });
    yield* addThread(fork, { deleted: false, rootThreadId: root });
    yield* addThread(marker, { deleted: false });
    yield* spaces.assignThreads({ spaceId, threadIds: [root, marker] });
    const threadEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const following = yield* Deferred.make<void>();
    const deleteThread = (threadId: ThreadId) =>
      Effect.andThen(
        sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${at}
          WHERE thread_id = ${threadId}`,
        Queue.offer(threadEvents, {
          type: "thread.deleted",
          threadId,
        } as unknown as OrchestrationV2DomainEvent),
      );
    const rowsWhen = (done: (threadIds: ReadonlyArray<ThreadId>) => boolean) =>
      spaces.subscribeSnapshot().pipe(
        Stream.map((snapshot) => snapshot.threads.map((row) => row.threadId)),
        Stream.filter(done),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );

    yield* Effect.gen(function* () {
      yield* Deferred.await(following);
      // Events run in order, so once the marker is gone the root's deletion was handled.
      yield* deleteThread(root);
      yield* deleteThread(marker);
      assert.deepStrictEqual(yield* rowsWhen((ids) => !ids.includes(marker)), [root]);
      yield* deleteThread(fork);
      assert.deepStrictEqual(yield* rowsWhen((ids) => ids.length === 0), []);
    }).pipe(withPruning({ threadEvents, following }));
  }).pipe(provideStores),
);

it.effect("a deleted project's workspace assignment is dropped", () =>
  Effect.gen(function* () {
    const spaces = yield* SpaceService;
    const projectId = ProjectId.make("p1");
    yield* spaces.assignProjects({ spaceId: yield* workSpaceId, projectIds: [projectId] });
    const applicationEvents = yield* Queue.unbounded<ApplicationStoredEvent>();
    yield* Queue.offer(applicationEvents, {
      sequence: 1,
      aggregateKind: "project",
      aggregateId: projectId,
      type: "project.deleted",
      payload: { projectId, deletedAt: "2026-01-01T00:00:00.000Z" },
    } as unknown as ApplicationStoredEvent);
    const pruned = yield* spaces.subscribeSnapshot().pipe(
      Stream.filter((snapshot) => snapshot.projects.length === 0),
      Stream.runHead,
      withPruning({ applicationEvents }),
    );
    assert.deepStrictEqual(Option.getOrThrow(pruned).projects, []);
  }).pipe(provideStores),
);

it.effect("assignments of projects and threads deleted while the server was down are dropped", () =>
  Effect.gen(function* () {
    const spaces = yield* SpaceService;
    const sql = yield* SqlClient.SqlClient;
    const spaceId = yield* workSpaceId;
    const addProjectAndThread = Effect.fn("test.addProjectAndThread")(function* (
      id: string,
      deleted: boolean,
    ) {
      yield* sql`INSERT INTO projection_projects ${sql.insert({
        project_id: `project-${id}`,
        title: id,
        workspace_root: `/${id}`,
        scripts_json: "[]",
        created_at: at,
        updated_at: at,
        deleted_at: deleted ? at : null,
      })}`;
      yield* addThread(`thread-${id}`, { deleted, projectId: `project-${id}` });
    });
    yield* addProjectAndThread("gone", true);
    yield* addProjectAndThread("kept", false);
    // A deleted root whose fork lives on keeps the fork's workspace.
    yield* addProjectAndThread("forked", true);
    yield* addThread("thread-fork", { deleted: false, rootThreadId: "thread-forked" });
    yield* spaces.assignProjects({
      spaceId,
      projectIds: ["gone", "kept", "unknown"].map((id) => ProjectId.make(`project-${id}`)),
    });
    yield* spaces.assignThreads({
      spaceId,
      threadIds: ["gone", "kept", "forked", "unknown"].map((id) => ThreadId.make(`thread-${id}`)),
    });

    const pruned = Option.getOrThrow(
      yield* spaces.subscribeSnapshot().pipe(
        Stream.filter((snapshot) => snapshot.projects.length < 3 && snapshot.threads.length < 4),
        Stream.runHead,
        withPruning({}),
      ),
    );
    assert.deepStrictEqual(
      pruned.projects.map((assignment) => assignment.projectId),
      ["project-kept", "project-unknown"],
    );
    assert.deepStrictEqual(
      pruned.threads.map((assignment) => assignment.threadId),
      ["thread-forked", "thread-kept", "thread-unknown"],
    );
  }).pipe(provideStores),
);
