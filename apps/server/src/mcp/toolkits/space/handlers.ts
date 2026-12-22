import {
  OrchestratorMcpFailure,
  SpaceId,
  SpaceName,
  type ProjectId,
  type ThreadId,
  type SpaceError,
  type SpaceSnapshot,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Project from "../../../project/ProjectService.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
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
const validSpaceReference = Effect.fn("McpSpace.validSpaceReference")(function* (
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
  return reference.value;
});

export const resolveSpace = Effect.fn("McpSpace.resolveSpace")(function* (
  value: string,
  field: string,
) {
  const reference = yield* validSpaceReference(value, field);
  const spaces = yield* SpaceService.SpaceService;
  return yield* spaces
    .resolve(reference)
    .pipe(Effect.catchTags({ SpaceError: (error) => Effect.fail(spaceFailure(error)) }));
});

/** A project with no assignment, or one pointing at a deleted workspace, is in the first. */
export const spaceOfProject = (snapshot: SpaceSnapshot, projectId: ProjectId) => {
  const assigned = snapshot.projects.find((entry) => entry.projectId === projectId)?.spaceId;
  return snapshot.spaces.find((space) => space.id === assigned) ?? snapshot.spaces[0];
};

/**
 * The workspace `reference` names, and whether a chat is in it. A scratch chat goes by its root thread's
 * assignment, any other by its project's; either with no valid assignment is in the first.
 */
export const threadsInSpace = Effect.fn("McpSpace.threadsInSpace")(function* (
  reference: string,
  threads: ReadonlyArray<{
    readonly id: ThreadId;
    readonly projectId: ProjectId;
    readonly lineage: { readonly rootThreadId?: ThreadId | null | undefined };
  }>,
) {
  const target = yield* resolveSpace(reference, "space");
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const snapshot = yield* (yield* SpaceService.SpaceService)
    .snapshot()
    .pipe(Effect.mapError(spaceFailure));
  const scratchProjects = new Set(
    yield* Effect.filter([...new Set(threads.map((thread) => thread.projectId))], (projectId) =>
      folders.isScratchProject(projectId),
    ),
  );
  const assigned = new Map(snapshot.threads.map((entry) => [entry.threadId, entry.spaceId]));
  const includes = (thread: (typeof threads)[number]) => {
    if (!scratchProjects.has(thread.projectId))
      return spaceOfProject(snapshot, thread.projectId)?.id === target.id;
    const spaceId = assigned.get(thread.lineage.rootThreadId ?? thread.id);
    return (
      (snapshot.spaces.find((space) => space.id === spaceId) ?? snapshot.spaces[0])?.id ===
      target.id
    );
  };
  return { space: target, includes };
});

export const layer = McpToolAccess.toLayer(SpaceToolkit, {
  t3_space_list: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      yield* readCaller();
      const spaces = yield* SpaceService.SpaceService;
      const projects = yield* Project.ProjectService;
      const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
      const snapshot = yield* spaces.snapshot();
      const shells = yield* projects.listShells().pipe(Effect.mapError(unavailable));
      // The scratch project is a row, but chats are placed per thread, so it has no workspace.
      const listed = yield* Effect.filter(shells, (shell) =>
        folders.isScratchProject(shell.id).pipe(Effect.map((scratch) => !scratch)),
      );
      return {
        spaces: snapshot.spaces.map(({ id, name }) => ({
          id,
          name,
          projectIds: listed
            .filter((shell) => spaceOfProject(snapshot, shell.id)?.id === id)
            .map((shell) => shell.id),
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
        if (!current.some((space) => space.id === id)) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `No workspace has id ${id}.`,
          });
        }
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
      const reference = yield* validSpaceReference(moveTo, "moveTo");
      // A miss goes to the service as given, so it reports in its own order of checks.
      const moveToSpaceId = yield* spaces.resolve(reference).pipe(
        Effect.map((space) => space.id),
        Effect.catchTags({
          SpaceError: (error) =>
            error.reason === "not_found"
              ? Effect.succeed(SpaceId.make(reference))
              : Effect.fail(error),
        }),
      );
      yield* spaces.delete({ spaceId, moveToSpaceId });
      return { deleted: spaceId, movedTo: moveToSpaceId };
    }).pipe(Effect.catchTags({ SpaceError: (error) => Effect.fail(spaceFailure(error)) })),
  ),
});
