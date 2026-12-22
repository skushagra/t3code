import { expect, it } from "@effect/vitest";
import { EnvironmentId, EventId, ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as SpaceService from "../../../spaces/SpaceService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as SpaceHandlers from "./handlers.ts";
import { SpaceToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment");

const harness = (access: "full-access" | "read-only", scratchProjectId?: string) => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-space-tools-",
    name: "mcp-space-handlers",
  });
  const layerScratch = Layer.effect(
    ManagedProjectFolders.ManagedProjectFolders,
    Effect.map(ManagedProjectFolders.ManagedProjectFolders, (real) =>
      ManagedProjectFolders.ManagedProjectFolders.of({
        ...real,
        isScratchProject: (id) => Effect.succeed(id === scratchProjectId),
      }),
    ),
  ).pipe(Layer.provide(layerBase));
  const layerDependencies = Layer.mergeAll(
    layerBase,
    layerScratch,
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId,
      requestNamespace: "client:session-1",
      thread: undefined,
      client: { sessionId: "session-1", label: "Claude Code", access },
      issuedAt: 0,
      capabilities: new Set(["orchestration" as const]),
    }),
  );
  return Effect.gen(function* () {
    const built = yield* Layer.build(
      McpToolAccess.HandlersLayer.layer(SpaceHandlers.layer).pipe(
        Layer.provideMerge(layerDependencies),
      ),
    );
    const toolkit = yield* SpaceToolkit.pipe(Effect.provideContext(built));
    const call = <Name extends keyof typeof SpaceToolkit.tools>(
      name: Name,
      params: Parameters<typeof toolkit.handle<Name>>[1],
    ) =>
      toolkit.handle(name, params).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((results) => results.at(-1)?.result),
        Effect.provideContext(built),
      );
    const spaces = yield* SpaceService.SpaceService.pipe(Effect.provideContext(built));
    const projectStore = yield* ProjectStore.ProjectStoreV2.pipe(Effect.provideContext(built));
    let sequence = 0;
    const seedProject = (id: string) =>
      projectStore.apply({
        sequence: (sequence += 1),
        eventId: EventId.make(`seed:${id}`),
        aggregateKind: "project",
        aggregateId: ProjectId.make(id),
        occurredAt: "2026-01-01T00:00:00.000Z",
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId: ProjectId.make(id),
          title: id,
          workspaceRoot: `/projects/${id}`,
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      });
    return { call, spaces, seedProject };
  });
};

it.effect("t3_space_list lists workspaces with their project ids", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { call, spaces, seedProject } = yield* harness("full-access", "scratch");
      yield* seedProject("assigned");
      yield* seedProject("unassigned");
      yield* seedProject("scratch");
      const work = yield* spaces.create({ name: "Work" });
      const personal = (yield* spaces.snapshot()).spaces[0]!;
      yield* spaces.assignProjects({ spaceId: work.id, projectIds: [ProjectId.make("assigned")] });
      expect(yield* call("t3_space_list", {})).toEqual({
        spaces: [
          { id: personal.id, name: "Personal", projectIds: ["unassigned"] },
          { id: work.id, name: "Work", projectIds: ["assigned"] },
        ],
      });
    }),
  ),
);

const order = (spaces: SpaceService.SpaceService["Service"]) =>
  spaces.snapshot().pipe(Effect.map(({ spaces: all }) => all.map((space) => space.name)));

it.effect("t3_space_save creates, renames and moves, clamping a position past the end", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { call, spaces } = yield* harness("full-access");
      const work = yield* call("t3_space_save", { name: "Work" });
      expect(work).toMatchObject({ name: "Work", sortKey: 1 });
      const home = (yield* spaces.snapshot()).spaces[0]!;
      yield* call("t3_space_save", { name: "Play" });
      expect(yield* order(spaces)).toEqual(["Personal", "Work", "Play"]);

      const moved = yield* call("t3_space_save", { spaceId: home.id, position: 99 });
      expect(moved).toMatchObject({ id: home.id, name: "Personal", sortKey: 2 });
      expect(yield* order(spaces)).toEqual(["Work", "Play", "Personal"]);

      const first = yield* call("t3_space_save", { spaceId: home.id, name: "Home", position: 0 });
      expect(first).toMatchObject({ id: home.id, name: "Home", sortKey: 0 });
      expect(yield* order(spaces)).toEqual(["Home", "Work", "Play"]);
    }),
  ),
);

it.effect(
  "t3_space_save refuses a missing name, an empty change, and a duplicate or long name",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { call, spaces } = yield* harness("full-access");
        const home = (yield* spaces.snapshot()).spaces[0]!;
        for (const params of [{}, { position: 1 }, { spaceId: home.id }, { name: "personal" }]) {
          const refused = yield* call("t3_space_save", params);
          expect(refused, JSON.stringify(params)).toMatchObject({ code: "invalid_request" });
        }
        const unknown = yield* call("t3_space_save", { spaceId: "space:none", position: 0 });
        expect(unknown).toMatchObject({
          code: "invalid_request",
          message: "No workspace has id space:none.",
        });
        expect(yield* order(spaces)).toEqual(["Personal"]);
      }),
    ),
);

it("t3_space_save declines a name outside 1 to 64 characters before the service sees it", () => {
  const decode = Schema.decodeUnknownResult(SpaceToolkit.tools.t3_space_save.parametersSchema);
  for (const name of ["", "   ", "x".repeat(65)]) {
    expect(Result.isFailure(decode({ name })), JSON.stringify(name)).toBe(true);
  }
  expect(Result.isSuccess(decode({ name: " Work " }))).toBe(true);
});

it.effect("t3_space_delete moves projects to an id or name and refuses the last workspace", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { call, spaces } = yield* harness("full-access");
      const personal = (yield* spaces.snapshot()).spaces[0]!;
      const last = yield* call("t3_space_delete", { spaceId: personal.id, moveTo: personal.id });
      expect(last).toMatchObject({ code: "invalid_request" });
      const lastMissingTarget = yield* call("t3_space_delete", {
        spaceId: personal.id,
        moveTo: "Work",
      });
      expect(lastMissingTarget).toMatchObject({
        message: "The last workspace cannot be deleted.",
      });
      const unknownSpace = yield* call("t3_space_delete", {
        spaceId: "space:none",
        moveTo: "Work",
      });
      expect(unknownSpace).toMatchObject({ message: "No workspace has id space:none." });

      const work = yield* spaces.create({ name: "Work" });
      yield* spaces.assignProjects({ spaceId: work.id, projectIds: [ProjectId.make("p")] });
      const missing = yield* call("t3_space_delete", { spaceId: work.id, moveTo: "Nowhere" });
      expect(missing).toMatchObject({
        code: "invalid_request",
        message: 'No workspace matches "Nowhere".',
      });
      const long = yield* call("t3_space_delete", { spaceId: work.id, moveTo: "x".repeat(65) });
      expect(long).toMatchObject({ code: "invalid_request" });
      const self = yield* call("t3_space_delete", { spaceId: work.id, moveTo: "WORK" });
      expect(self).toMatchObject({ code: "invalid_request" });

      const deleted = yield* call("t3_space_delete", { spaceId: work.id, moveTo: " personal " });
      expect(deleted).toEqual({ deleted: work.id, movedTo: personal.id });
      // Personal is the default, which holds its projects without rows.
      expect((yield* spaces.snapshot()).projects).toEqual([]);
    }),
  ),
);

it.effect("a read-only client can list workspaces but not create one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { call, spaces } = yield* harness("read-only");
      expect(yield* call("t3_space_list", {})).toMatchObject({
        spaces: [{ name: "Personal", projectIds: [] }],
      });
      for (const params of [{ name: "Work" }, { spaceId: "space:x", position: 0 }]) {
        expect(yield* call("t3_space_save", params)).toMatchObject({ code: "capability_denied" });
      }
      const personal = (yield* spaces.snapshot()).spaces[0]!;
      expect(
        yield* call("t3_space_delete", { spaceId: personal.id, moveTo: personal.id }),
      ).toMatchObject({ code: "capability_denied" });
      expect(yield* order(spaces)).toEqual(["Personal"]);
    }),
  ),
);
