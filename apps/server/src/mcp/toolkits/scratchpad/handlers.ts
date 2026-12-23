import { OrchestratorMcpFailure, type ScratchpadError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ScratchpadService from "../../../scratchpads/ScratchpadService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ScratchpadToolkit } from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const notShared = () =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message:
      "The user hasn't shared this chat's scratchpad. Ask them to turn on \"Share with agent\" in the Scratchpad panel.",
  });

const toFailure = (error: ScratchpadError) => {
  switch (error.reason) {
    case "not_shared":
      return notShared();
    case "conflict":
      return invalid("The scratchpad changed since you read it. Read it again, then retry.");
    case "too_large":
      return invalid("That would make the scratchpad larger than 1 MB.");
    default:
      return new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });
  }
};

const READ_MAX_LINES = 2000;
const READ_MAX_CHARACTERS = 100_000;

/** A read without line bounds stops within both limits, so a large pad cannot flood the agent. */
const leadingPart = (content: string, lines: ReadonlyArray<string>) => {
  let count = 0;
  let length = 0;
  for (const line of lines) {
    const next = length + (count === 0 ? 0 : 1) + line.length;
    if (count === READ_MAX_LINES || next > READ_MAX_CHARACTERS) break;
    length = next;
    count += 1;
  }
  if (count === lines.length) return content;
  const [text, shown] =
    count === 0
      ? [content.slice(0, READ_MAX_CHARACTERS), "the start of line 1"]
      : [lines.slice(0, count).join("\n"), `lines 1-${count}`];
  return `${text}\n\n[Showing ${shown} of ${lines.length}. Pass startLine and endLine to read the rest.]`;
};

const callerThreadId = (operation: string) =>
  McpInvocationContext.McpInvocationContext.pipe(
    Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, operation)),
    Effect.map((scope) => scope.thread.threadId),
  );

const handlers = {
  t3_scratchpad_read: McpToolAccess.readsAsCaller(({ startLine, endLine }) =>
    Effect.gen(function* () {
      const threadId = yield* callerThreadId("t3_scratchpad_read");
      const pads = yield* ScratchpadService.ScratchpadService;
      const state = yield* pads.read(threadId).pipe(Effect.mapError(toFailure));
      if (!state.agentAccess) return yield* notShared();
      const lines = state.content.split("\n");
      return {
        content:
          startLine === undefined && endLine === undefined
            ? leadingPart(state.content, lines)
            : lines.slice((startLine ?? 1) - 1, endLine).join("\n"),
        revision: state.revision,
        language: state.language,
        totalLines: lines.length,
      };
    }),
  ),
  t3_scratchpad_write: McpToolAccess.actsAsCaller(({ mode, content, expectedRevision }) =>
    Effect.gen(function* () {
      const threadId = yield* callerThreadId("t3_scratchpad_write");
      const pads = yield* ScratchpadService.ScratchpadService;
      let write;
      if (mode === "append") {
        write = pads.appendAsAgent({ threadId, text: content });
      } else {
        if (expectedRevision === undefined) {
          return yield* invalid(
            "Read the scratchpad first and pass its revision as expectedRevision.",
          );
        }
        write = pads.writeAsAgent({ threadId, content, expectedRevision });
      }
      const { revision } = yield* write.pipe(Effect.mapError(toFailure));
      return { revision };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof ScratchpadToolkit.tools>;

export const layer = McpToolAccess.toLayer(ScratchpadToolkit, handlers);
