import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import { ScratchpadService } from "../../../scratchpads/ScratchpadService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ScratchpadHandlers from "./handlers.ts";
import { ScratchpadToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread:scratchpad");
const providerInstanceId = ProviderInstanceId.make("claudeAgent");
const NOT_SHARED =
  "The user hasn't shared this chat's scratchpad. Ask them to turn on \"Share with agent\" in the Scratchpad panel.";

const harness = (caller: "thread" | "outside" = "thread") => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-scratchpad-tools-",
    name: "mcp-scratchpad-handlers",
  });
  // Acting tools need a live calling thread; only the fields that check reads are filled in.
  const layerThreads = Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.map(ThreadManagement.ThreadManagementService, (real) =>
      ThreadManagement.ThreadManagementService.of({
        ...real,
        getThreadShell: () =>
          Effect.succeed({
            id: threadId,
            providerInstanceId,
            activeRunId: RunId.make("run:scratchpad"),
            pendingBackgroundTasks: [],
            runtimeMode: "full-access",
            interactionMode: "default",
            archivedAt: null,
            deletedAt: null,
          } as unknown as OrchestrationV2ThreadShell),
      }),
    ),
  ).pipe(Layer.provide(layerBase));
  const layerDependencies = Layer.mergeAll(
    ScratchpadService.layer.pipe(Layer.provideMerge(layerBase)),
    layerThreads,
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment"),
      requestNamespace: "provider:scratchpad",
      thread:
        caller === "thread"
          ? { threadId, providerSessionId: "provider:scratchpad", providerInstanceId }
          : undefined,
      client: undefined,
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 0,
    }),
  );
  return Effect.gen(function* () {
    const built = yield* Layer.build(
      McpToolAccess.HandlersLayer.layer(ScratchpadHandlers.layer).pipe(
        Layer.provideMerge(layerDependencies),
      ),
    );
    const toolkit = yield* ScratchpadToolkit.pipe(Effect.provideContext(built));
    const call = <Name extends keyof typeof ScratchpadToolkit.tools>(
      name: Name,
      params: Parameters<typeof toolkit.handle<Name>>[1],
    ) =>
      toolkit.handle(name, params).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((results) => results.at(-1)?.result),
        Effect.provideContext(built),
      );
    const pads = yield* ScratchpadService.pipe(Effect.provideContext(built));
    const share = pads.setSettings({ threadId, agentAccess: true });
    return { call, pads, share };
  });
};

it.effect("read and write fail with the not_shared message while agent access is off", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { call, pads } = yield* harness();
      const refused = { code: "capability_denied", message: NOT_SHARED };
      expect(yield* call("t3_scratchpad_read", {})).toMatchObject(refused);
      for (const params of [
        { mode: "append", content: "x" },
        { mode: "replace", content: "x", expectedRevision: "r" },
      ] as const) {
        expect(yield* call("t3_scratchpad_write", params)).toMatchObject(refused);
      }
      expect((yield* pads.read(threadId)).content).toBe("");
    }),
  ),
);

it.effect(
  "read returns content, revision, language and totalLines; line bounds slice 1-based inclusive",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { call, pads, share } = yield* harness();
        yield* share;
        yield* pads.writeAsUser({ threadId, content: "a\nb\nc\nd", baseRevision: "" });
        const { revision } = yield* pads.read(threadId);
        const whole = { content: "a\nb\nc\nd", revision, language: "markdown", totalLines: 4 };
        expect(yield* call("t3_scratchpad_read", {})).toEqual(whole);
        for (const [params, content] of [
          [{ startLine: 2, endLine: 3 }, "b\nc"],
          [{ startLine: 3 }, "c\nd"],
          [{ endLine: 1 }, "a"],
          [{ startLine: 9 }, ""],
        ] as const) {
          expect(yield* call("t3_scratchpad_read", params)).toEqual({ ...whole, content });
        }
      }),
    ),
);

it.effect(
  "read without line bounds returns at most 2000 lines and 100,000 characters, and says how to read the rest",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { call, pads, share } = yield* harness();
        yield* share;
        const read = (content: string) =>
          Effect.gen(function* () {
            yield* pads.writeAsUser({ threadId, content, baseRevision: "" });
            return yield* call("t3_scratchpad_read", {});
          });
        const rest = "Pass startLine and endLine to read the rest.";
        const many = Array.from({ length: 2500 }, (_, index) => `line ${index + 1}`);
        expect(yield* read(many.join("\n"))).toMatchObject({
          content: `${many.slice(0, 2000).join("\n")}\n\n[Showing lines 1-2000 of 2500. ${rest}]`,
          totalLines: 2500,
        });
        // 20 of these lines and their newlines come to 99,999 characters.
        const wide = Array.from({ length: 30 }, () => "x".repeat(4999));
        expect(yield* read(wide.join("\n"))).toMatchObject({
          content: `${wide.slice(0, 20).join("\n")}\n\n[Showing lines 1-20 of 30. ${rest}]`,
          totalLines: 30,
        });
        const long = "y".repeat(150_000);
        expect(yield* read(long)).toMatchObject({
          content: `${"y".repeat(100_000)}\n\n[Showing the start of line 1 of 1. ${rest}]`,
        });
        expect(yield* call("t3_scratchpad_read", { startLine: 1 })).toMatchObject({
          content: long,
        });
      }),
    ),
);

it.effect("replace without expectedRevision fails with the read-first message", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { call, share } = yield* harness();
      yield* share;
      expect(yield* call("t3_scratchpad_write", { mode: "replace", content: "x" })).toMatchObject({
        code: "invalid_request",
        message: "Read the scratchpad first and pass its revision as expectedRevision.",
      });
    }),
  ),
);

it.effect("replace with a stale revision fails with the conflict message", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { call, pads, share } = yield* harness();
      yield* share;
      yield* pads.writeAsUser({ threadId, content: "kept", baseRevision: "" });
      expect(
        yield* call("t3_scratchpad_write", {
          mode: "replace",
          content: "x",
          expectedRevision: "stale",
        }),
      ).toMatchObject({
        code: "invalid_request",
        message: "The scratchpad changed since you read it. Read it again, then retry.",
      });
      expect((yield* pads.read(threadId)).content).toBe("kept");
    }),
  ),
);

it.effect("append succeeds without a revision and returns the new revision", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { call, pads, share } = yield* harness();
      yield* share;
      const result = yield* call("t3_scratchpad_write", { mode: "append", content: "note" });
      const state = yield* pads.read(threadId);
      expect(state.content).toBe("note");
      expect(result).toEqual({ revision: state.revision });
      expect(
        yield* call("t3_scratchpad_write", { mode: "append", content: "x".repeat(1048576) }),
      ).toMatchObject({
        code: "invalid_request",
        message: "That would make the scratchpad larger than 1 MB.",
      });
    }),
  ),
);

it.effect("a caller without a thread cannot use either tool", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { call } = yield* harness("outside");
      const refused = { code: "thread_credential_required" };
      expect(yield* call("t3_scratchpad_read", {})).toMatchObject(refused);
      expect(yield* call("t3_scratchpad_write", { mode: "append", content: "x" })).toMatchObject(
        refused,
      );
    }),
  ),
);
