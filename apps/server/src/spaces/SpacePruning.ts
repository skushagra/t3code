import type {
  ApplicationProjectDeletedEvent,
  ApplicationStoredEvent,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { forkParked } from "../serverActivation.ts";
import { SpaceService } from "./SpaceService.ts";

const isProjectDeleted = (
  stored: ApplicationStoredEvent,
): stored is ApplicationProjectDeletedEvent =>
  "aggregateKind" in stored && stored.type === "project.deleted";

// Space assignments are keyed by upstream project and thread ids, so an upstream deletion drops
// its assignment here.
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const spaces = yield* SpaceService;
    const engine = yield* Orchestrator.OrchestratorV2;
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;

    // Projections keep deleted rows with deleted_at set, so this also catches deletions made while
    // the server was down. These two joins are the only reads of upstream tables.
    const forgetSoftDeleted = Effect.gen(function* () {
      const projects = yield* sql<{ readonly id: ProjectId }>`
        SELECT a.project_id AS "id" FROM fork_space_projects a
        JOIN projection_projects p ON p.project_id = a.project_id
        WHERE p.deleted_at IS NOT NULL
      `.pipe(NodeSqliteClient.readOnly);
      const threads = yield* sql<{ readonly id: ThreadId }>`
        SELECT a.thread_id AS "id" FROM fork_space_threads a
        JOIN orchestration_v2_projection_threads t ON t.thread_id = a.thread_id
        WHERE t.deleted_at IS NOT NULL
      `.pipe(NodeSqliteClient.readOnly);
      yield* spaces.forgetProjects(projects.map((row) => row.id));
      yield* spaces.forgetThreads(threads.map((row) => row.id));
    });

    const followDeletions = (afterSequence: number) =>
      Effect.all(
        [
          Stream.runForEach(engine.streamReactorEvents("lifecycle", afterSequence), (event) =>
            event.type === "thread.deleted" ? spaces.forgetThreads([event.threadId]) : Effect.void,
          ),
          Stream.runForEach(
            events.streamProjectedApplicationEvents({
              afterSequence,
              filter: isProjectDeleted,
              project: (stored) => stored,
            }),
            (stored) =>
              isProjectDeleted(stored) ? spaces.forgetProjects([stored.aggregateId]) : Effect.void,
          ),
        ],
        { concurrency: "unbounded", discard: true },
      );

    yield* forkParked(
      Effect.gen(function* () {
        // Read before pruning so a deletion committed in between is replayed, not missed.
        const afterSequence = yield* events.latestApplicationSequence;
        yield* forgetSoftDeleted;
        yield* followDeletions(afterSequence);
      }).pipe(
        // A stale assignment only names an id clients no longer show; the next start prunes it.
        Effect.catchCause((cause) => Effect.logWarning("Workspace pruning stopped", { cause })),
      ),
    );
  }),
);
