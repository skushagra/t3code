import {
  NonNegativeInt,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  ProjectId,
  Space,
  SpaceId,
  SpaceName,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as SpaceService from "../../../spaces/SpaceService.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProjectService.ProjectService,
    ManagedProjectFolders.ManagedProjectFolders,
    SpaceService.SpaceService,
  ],
};

const SpaceListTool = Tool.make("t3_space_list", {
  ...shared,
  description:
    "List workspaces (named groups of projects, e.g. Personal, Work) with their project ids.",
  parameters: Schema.Struct({ environmentId: OrchestratorMcpEnvironmentTarget }),
  success: Schema.Struct({
    spaces: Schema.Array(
      Schema.Struct({ id: SpaceId, name: SpaceName, projectIds: Schema.Array(ProjectId) }),
    ),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const SpaceSaveTool = Tool.make("t3_space_save", {
  ...shared,
  description:
    "Create a workspace, or rename or reorder one. Workspaces group projects; not a folder or worktree.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    spaceId: Schema.optional(SpaceId),
    name: Schema.optional(SpaceName),
    position: Schema.optional(
      NonNegativeInt.annotate({ description: "0-based place in the workspace order." }),
    ),
  }),
  success: Space,
}).annotate(Tool.Destructive, false);

const SpaceDeleteTool = Tool.make("t3_space_delete", {
  ...shared,
  description: "Delete a workspace. Its projects and chats move to moveTo.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    spaceId: SpaceId,
    moveTo: Schema.String.annotate({ description: "Workspace id or exact name." }),
  }),
  success: Schema.Struct({ deleted: SpaceId, movedTo: SpaceId }),
}).annotate(Tool.Destructive, true);

export const SpaceToolkit = Toolkit.make(SpaceListTool, SpaceSaveTool, SpaceDeleteTool);
