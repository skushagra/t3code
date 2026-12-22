import {
  OrchestratorMcpFailure,
  SpaceName,
  type ProjectId,
  type SpaceError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Project from "../../../project/ProjectService.ts";
import * as SpaceService from "../../../spaces/SpaceService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller, unavailable } from "../../threadAccess.ts";
import { SpaceToolkit } from "./tools.ts";

export const spaceFailure = (error: SpaceError) =>
  new OrchestratorMcpFailure({
    code: error.reason === "storage" ? "orchestration_error" : "invalid_request",
    message: error.message,
  });

const decodeSpaceName = Schema.decodeUnknownOption(SpaceName);

/** A workspace id or exact name. The service does not length-check what it matches against. */
export const resolveSpace = Effect.fn("McpSpace.resolveSpace")(function* (
  value: string,
  field: string,
) {
  const reference = decodeSpaceName(value);
  if (Option.isNone(reference)) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `\`${field}\` must be a workspace id or name of 1 to 64 characters.`,
    });
  }
  const spaces = yield* SpaceService.SpaceService;
  return yield* spaces
    .resolve(reference.value)
    .pipe(Effect.catchTags({ SpaceError: (error) => Effect.fail(spaceFailure(error)) }));
});

export const layer = McpToolAccess.toLayer(SpaceToolkit, {
  t3_space_list: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      yield* readCaller();
      const spaces = yield* SpaceService.SpaceService;
      const projects = yield* Project.ProjectService;
      const { spaces: all, projects: assignments } = yield* spaces.snapshot();
      const shells = yield* projects.listShells().pipe(Effect.mapError(unavailable));
      const assigned = new Map(assignments.map((entry) => [entry.projectId, entry.spaceId]));
      // A project with no assignment, or one pointing at a deleted workspace, is in the first.
      const spaceOf = (projectId: ProjectId) => {
        const id = assigned.get(projectId);
        return all.some((space) => space.id === id) ? id : all[0]?.id;
      };
      return {
        spaces: all.map(({ id, name }) => ({
          id,
          name,
          projectIds: shells.filter((shell) => spaceOf(shell.id) === id).map((shell) => shell.id),
        })),
      };
    }).pipe(Effect.catchTags({ SpaceError: (error) => Effect.fail(spaceFailure(error)) })),
  ),
  t3_space_save: McpToolAccess.writesEnvironment(({ spaceId, name, position }) =>
    Effect.gen(function* () {
      const spaces = yield* SpaceService.SpaceService;
      let id = spaceId;
      if (id === undefined) {
        if (name === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Give `name` to create a workspace, or `spaceId` to rename or move one.",
          });
        }
        id = (yield* spaces.create({ name })).id;
      } else if (name === undefined && position === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Give `name` to rename the workspace, `position` to move it, or both.",
        });
      } else if (name !== undefined) {
        yield* spaces.rename({ spaceId: id, name });
      }
      if (position !== undefined) {
        const { spaces: current } = yield* spaces.snapshot();
        const order = current.map((space) => space.id).filter((existing) => existing !== id);
        // Past the end clamps to last.
        order.splice(Math.min(position, order.length), 0, id);
        yield* spaces.reorder({ spaceIds: order });
      }
      const { spaces: saved } = yield* spaces.snapshot();
      return saved.find((space) => space.id === id);
    }).pipe(
      Effect.catchTags({ SpaceError: (error) => Effect.fail(spaceFailure(error)) }),
      Effect.filterOrFail(
        (saved) => saved !== undefined,
        () =>
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The workspace was not found.",
          }),
      ),
    ),
  ),
  t3_space_delete: McpToolAccess.writesEnvironment(({ spaceId, moveTo }) =>
    Effect.gen(function* () {
      const spaces = yield* SpaceService.SpaceService;
      const target = yield* resolveSpace(moveTo, "moveTo");
      yield* spaces.delete({ spaceId, moveToSpaceId: target.id });
      return { deleted: spaceId, movedTo: target.id };
    }).pipe(Effect.catchTags({ SpaceError: (error) => Effect.fail(spaceFailure(error)) })),
  ),
});
