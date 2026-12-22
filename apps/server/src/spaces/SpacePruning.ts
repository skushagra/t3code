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

    // Rows are keyed by root chat, and forks keep a deleted root, so a row goes only once no live
    // chat has its root. The expression matches the projection's root index.
    const deadRoots = (deletedThreadId?: ThreadId) =>
      sql<{ readonly id: ThreadId }>`
        SELECT a.thread_id AS "id" FROM fork_space_threads a
        JOIN orchestration_v2_projection_threads r ON r.thread_id = a.thread_id
        WHERE r.deleted_at IS NOT NULL
        ${
          deletedThreadId === undefined
            ? sql``
            : sql`AND a.thread_id = (
                SELECT CASE WHEN json_valid(d.payload_json)
                  THEN json_extract(d.payload_json, '$.lineage.rootThreadId') END
                FROM orchestration_v2_projection_threads d WHERE d.thread_id = ${deletedThreadId}
              )`
        }
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_threads t
          WHERE CASE WHEN json_valid(t.payload_json)
            THEN json_extract(t.payload_json, '$.lineage.rootThreadId') END = a.thread_id
            AND t.deleted_at IS NULL
        )
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.flatMap((rows) => spaces.forgetThreads(rows.map((row) => row.id))),
      );

    // Projections keep deleted rows with deleted_at set, so this also catches deletions made while
    // the server was down. These are the only reads of upstream tables.
    const forgetSoftDeleted = Effect.gen(function* () {
      const projects = yield* sql<{ readonly id: ProjectId }>`
        SELECT a.project_id AS "id" FROM fork_space_projects a
        JOIN projection_projects p ON p.project_id = a.project_id
        WHERE p.deleted_at IS NOT NULL
      `.pipe(NodeSqliteClient.readOnly);
      yield* spaces.forgetProjects(projects.map((row) => row.id));
      yield* deadRoots();
    });

    const followDeletions = (afterSequence: number) =>
      Effect.all(
        [
          Stream.runForEach(engine.streamReactorEvents("lifecycle", afterSequence), (event) =>
            event.type === "thread.deleted" ? deadRoots(event.threadId) : Effect.void,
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
