import { ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { forkParked } from "../serverActivation.ts";
import { ScratchpadService } from "./ScratchpadService.ts";

const encodeThreadIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(ThreadId)));

// Pads are keyed by upstream thread ids, so an upstream deletion drops the pad here.
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const pads = yield* ScratchpadService;
    const engine = yield* Orchestrator.OrchestratorV2;
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;

    // One at a time and logged, so a pad that cannot be deleted blocks no other.
    const prunePad = (threadId: ThreadId) =>
      pads
        .deleteForThreads([threadId])
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not prune a scratchpad", { threadId, cause }),
          ),
        );

    // Catches deletions made while the server was down.
    const pruneDead = Effect.gen(function* () {
      const threadIds = yield* pads.listThreadIds();
      // One JSON parameter, so any number of pads stays under SQLite's variable limit.
      const dead = yield* sql<{ readonly id: ThreadId }>`
        SELECT value AS "id" FROM json_each(${encodeThreadIds(threadIds)})
        WHERE NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_threads t
          WHERE t.thread_id = value AND t.deleted_at IS NULL
        )
      `.pipe(NodeSqliteClient.readOnly);
      yield* Effect.forEach(dead, (row) => prunePad(row.id), { discard: true });
    });

    yield* forkParked(
      Effect.gen(function* () {
        // Read before pruning so a deletion committed in between is replayed, not missed.
        const afterSequence = yield* events.latestApplicationSequence;
        yield* pruneDead.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Scratchpad startup prune failed", { cause }),
          ),
        );
        yield* Stream.runForEach(engine.streamReactorEvents("lifecycle", afterSequence), (event) =>
          event.type === "thread.deleted" ? prunePad(event.threadId) : Effect.void,
        );
      }).pipe(
        // A leftover pad belongs to no visible chat; the next start prunes it.
        Effect.catchCause((cause) => Effect.logWarning("Scratchpad pruning stopped", { cause })),
      ),
    );
  }),
);
