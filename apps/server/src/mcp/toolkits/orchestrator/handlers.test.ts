import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, EventId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as SpaceService from "../../../spaces/SpaceService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";

const scratchProjectId = ProjectId.make("project:scratch");
const rootId = ThreadId.make("thread:notes");
const forkId = ThreadId.make("thread:notes-fork");
const projectChatId = ThreadId.make("thread:app");

const seedThread = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  projectId: ProjectId,
  rootThreadId = threadId,
) => {
  const shell = liveThreadShell(threadId, { activeRunId: null });
  return projections.apply({
    id: EventId.make(`thread:${threadId}`),
    type: "thread.created",
    threadId,
    occurredAt: shell.createdAt,
    payload: idleThreadProjection({
      ...shell,
      projectId,
      lineage: { ...shell.lineage, rootThreadId },
    }).thread,
  });
};

const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({ prefix: "t3-thread-update-space-" });
const layerSeeded = Layer.effectDiscard(
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* seedThread(projections, rootId, scratchProjectId);
    yield* seedThread(projections, forkId, scratchProjectId, rootId);
    yield* seedThread(projections, projectChatId, ProjectId.make("project:app"));
  }),
).pipe(Layer.provideMerge(layerBase));
const layerFolders = Layer.effect(
  ManagedProjectFolders.ManagedProjectFolders,
  Effect.map(ManagedProjectFolders.ManagedProjectFolders, (real) =>
    ManagedProjectFolders.ManagedProjectFolders.of({
      ...real,
      isScratchProject: (id) => Effect.succeed(id === scratchProjectId),
    }),
  ),
).pipe(Layer.provide(layerSeeded));
const layer = McpHttpServer.layerOrchestratorToolkit.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(
    Layer.mergeAll(
      layerSeeded,
      layerFolders,
      DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "thread-update", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "thread-update", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const update = (args: Record<string, unknown>) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name: "t3_thread_update", arguments: args })),
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env-local"),
      requestNamespace: "client:claude-code",
      thread: undefined,
      client: { sessionId: "claude-code", label: "Claude Code", access: "full-access" },
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 0,
    }),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

it.layer(layer)("t3_thread_update space", (it) => {
  it.effect("moves a scratch chat's whole lineage and refuses a project's chat", () =>
    Effect.gen(function* () {
      const spaces = yield* SpaceService.SpaceService;
      const work = yield* spaces.create({ name: "Work" });

      const moved = yield* update({ threadId: forkId, space: "work" });
      assert.deepEqual(moved.structuredContent, {
        threadId: forkId,
        space: { id: work.id, name: "Work" },
      });
      assert.deepEqual((yield* spaces.snapshot()).threads, [
        { threadId: rootId, spaceId: work.id },
      ]);

      // Refused before the rename, so nothing about the chat changes.
      const refused = yield* update({
        threadId: projectChatId,
        action: "rename",
        title: "Renamed",
        space: "Work",
      });
      assert.equal(refused.isError, true);
      assert.include(JSON.stringify(refused.content), "move the project instead");
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      assert.equal((yield* projections.getThreadShell(projectChatId))?.title, projectChatId);
    }),
  );
});
