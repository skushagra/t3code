import { OrchestratorMcpFailure, PositiveInt } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ScratchpadService from "../../../scratchpads/ScratchpadService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ScratchpadService.ScratchpadService,
  ],
};

const ScratchpadReadTool = Tool.make("t3_scratchpad_read", {
  ...shared,
  description:
    "Read the user's scratchpad for this chat: their notes beside the conversation. Works only when they have shared it with you. Returns its text and a revision for t3_scratchpad_write.",
  parameters: Schema.Struct({
    startLine: Schema.optional(PositiveInt),
    endLine: Schema.optional(PositiveInt),
  }),
  success: Schema.Struct({
    content: Schema.String,
    revision: Schema.String,
    language: Schema.String,
    totalLines: Schema.Int,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ScratchpadWriteTool = Tool.make("t3_scratchpad_write", {
  ...shared,
  description:
    'Change the user\'s scratchpad for this chat. Works only when shared. mode "append" adds text at the end; mode "replace" swaps all text and needs expectedRevision from your latest t3_scratchpad_read. The previous text stays restorable by the user.',
  parameters: Schema.Struct({
    mode: Schema.Literals(["replace", "append"]),
    content: Schema.String,
    expectedRevision: Schema.optional(Schema.String),
  }),
  success: Schema.Struct({ revision: Schema.String }),
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ScratchpadToolkit = Toolkit.make(ScratchpadReadTool, ScratchpadWriteTool);
