import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  ProjectId,
  ThreadId,
  type ApplicationStoredEvent,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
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
}) =>
  Effect.provide(
    SpacePruning.layer.pipe(
      Layer.provide(
        Layer.merge(
          Layer.succeed(Orchestrator.OrchestratorV2, {
            streamReactorEvents: () => fromQueue(input.threadEvents),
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

it.effect("a deleted thread's workspace assignment is dropped", () =>
  Effect.gen(function* () {
    const spaces = yield* SpaceService;
    const threadId = ThreadId.make("t1");
    yield* spaces.assignThreads({ spaceId: yield* workSpaceId, threadIds: [threadId] });
    const threadEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    yield* Queue.offer(threadEvents, {
      type: "thread.deleted",
      threadId,
    } as unknown as OrchestrationV2DomainEvent);
    const pruned = yield* spaces.subscribeSnapshot().pipe(
      Stream.filter((snapshot) => snapshot.threads.length === 0),
      Stream.runHead,
      withPruning({ threadEvents }),
    );
    assert.deepStrictEqual(Option.getOrThrow(pruned).threads, []);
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
    const at = "2026-01-01T00:00:00.000Z";
    const addProjectAndThread = Effect.fn("test.addProjectAndThread")(function* (
      id: string,
      deleted: boolean,
    ) {
      const deletedAt = deleted ? at : null;
      yield* sql`INSERT INTO projection_projects ${sql.insert({
        project_id: `project-${id}`,
        title: id,
        workspace_root: `/${id}`,
        scripts_json: "[]",
        created_at: at,
        updated_at: at,
        deleted_at: deletedAt,
      })}`;
      yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
        thread_id: `thread-${id}`,
        project_id: `project-${id}`,
        title: id,
        default_provider: "codex",
        runtime_mode: "full-access",
        interaction_mode: "default",
        created_at: at,
        updated_at: at,
        deleted_at: deletedAt,
        payload_json: "{}",
      })}`;
    });
    yield* addProjectAndThread("gone", true);
    yield* addProjectAndThread("kept", false);
    yield* spaces.assignProjects({
      spaceId,
      projectIds: ["gone", "kept", "unknown"].map((id) => ProjectId.make(`project-${id}`)),
    });
    yield* spaces.assignThreads({
      spaceId,
      threadIds: ["gone", "kept", "unknown"].map((id) => ThreadId.make(`thread-${id}`)),
    });

    const pruned = Option.getOrThrow(
      yield* spaces.subscribeSnapshot().pipe(
        Stream.filter((snapshot) => snapshot.projects.length < 3 && snapshot.threads.length < 3),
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
      ["thread-kept", "thread-unknown"],
    );
  }).pipe(provideStores),
);
