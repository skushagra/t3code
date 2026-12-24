import { SCRATCHPAD_MAX_BYTES, ThreadId, type ScratchpadState } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  confirmSave,
  editLocal,
  exceedsScratchpadCap,
  reconcileRemote,
  scratchpadByteLength,
  suggestScratchpadSavePath,
} from "./scratchpad.ts";

const remote = (content: string, revision: string): ScratchpadState => ({
  threadId: ThreadId.make("thread-1"),
  content,
  revision,
  language: "markdown",
  agentAccess: true,
  savePath: null,
  hasPrevious: false,
});

describe("scratchpad", () => {
  it("reconcileRemote ignores remote content while dirty and adopts it when clean", () => {
    const clean = reconcileRemote(null, remote("a", "r1"), "env:1");
    expect(clean).toEqual({ threadKey: "env:1", text: "a", baseRevision: "r1", dirty: false });
    expect(reconcileRemote(clean, remote("agent", "r2"), "env:1")).toEqual({
      ...clean,
      text: "agent",
      baseRevision: "r2",
    });

    const dirty = editLocal(clean, "mine");
    expect(reconcileRemote(dirty, remote("agent", "r2"), "env:1")).toEqual({
      threadKey: "env:1",
      text: "mine",
      baseRevision: "r1",
      dirty: true,
    });
  });

  it("reconcileRemote adopts the remote when the threadKey changed, even if dirty", () => {
    const dirty = editLocal(reconcileRemote(null, remote("a", "r1"), "env:1"), "mine");
    expect(reconcileRemote(dirty, remote("other", "r9"), "env:2")).toEqual({
      threadKey: "env:2",
      text: "other",
      baseRevision: "r9",
      dirty: false,
    });
  });

  it("confirmSave stays dirty when the user typed after the save was sent", () => {
    const sent = editLocal(reconcileRemote(null, remote("", "r0"), "env:1"), "ab");
    const result = { revision: "r1", replacedNewer: false };
    expect(confirmSave(sent, "ab", result)).toEqual({
      ...sent,
      baseRevision: "r1",
      dirty: false,
    });
    expect(confirmSave(editLocal(sent, "abc"), "ab", result)).toEqual({
      ...sent,
      text: "abc",
      baseRevision: "r1",
      dirty: true,
    });
  });

  it("exceedsScratchpadCap counts UTF-8 bytes: 524289 two-byte characters exceed the cap", () => {
    expect(scratchpadByteLength("é€😀")).toBe(9);
    expect(exceedsScratchpadCap("é".repeat(524288))).toBe(false);
    expect(exceedsScratchpadCap("é".repeat(524289))).toBe(true);
    expect(exceedsScratchpadCap("a".repeat(SCRATCHPAD_MAX_BYTES))).toBe(false);
  });

  it("suggestScratchpadSavePath prefers lastPath, then project root, then ~, with a sanitized stem", () => {
    const input = { lastPath: null, projectRoot: "/repo", title: " a/b: c? ", extension: "md" };
    expect(suggestScratchpadSavePath({ ...input, lastPath: "/x/notes.txt" })).toBe("/x/notes.txt");
    expect(suggestScratchpadSavePath(input)).toBe("/repo/a-b- c-.md");
    expect(suggestScratchpadSavePath({ ...input, projectRoot: null, title: "  " })).toBe(
      "~/scratchpad.md",
    );
    expect(suggestScratchpadSavePath({ ...input, title: "x".repeat(100) })).toBe(
      `/repo/${"x".repeat(80)}.md`,
    );
    expect(suggestScratchpadSavePath({ ...input, title: 'a\\b*"<>|\u0007z' })).toBe(
      "/repo/a-b------z.md",
    );
  });
});
