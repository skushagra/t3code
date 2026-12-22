import {
  SCRATCHPAD_MAX_BYTES,
  type ScratchpadState,
  type ScratchpadWriteResult,
} from "@t3tools/contracts";

export interface ScratchpadLocal {
  readonly threadKey: string;
  readonly text: string;
  readonly baseRevision: string;
  readonly dirty: boolean;
}

export function scratchpadByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function exceedsScratchpadCap(text: string): boolean {
  return scratchpadByteLength(text) > SCRATCHPAD_MAX_BYTES;
}

/** Unsaved text outlives remote updates, but never carries over to another chat. */
export function reconcileRemote(
  local: ScratchpadLocal | null,
  remote: ScratchpadState,
  threadKey: string,
): ScratchpadLocal {
  if (local?.threadKey === threadKey && local.dirty) return local;
  return { threadKey, text: remote.content, baseRevision: remote.revision, dirty: false };
}

export function editLocal(local: ScratchpadLocal, text: string): ScratchpadLocal {
  return { ...local, text, dirty: local.dirty || text !== local.text };
}

export function confirmSave(
  local: ScratchpadLocal,
  sentText: string,
  result: ScratchpadWriteResult,
): ScratchpadLocal {
  return { ...local, baseRevision: result.revision, dirty: local.text !== sentText };
}

export function scratchpadFileStem(title: string): string {
  const stem = title.replace(/[/\\:*?"<>|\p{Cc}]/gu, "-").trim();
  // By code point, so the cap never splits a surrogate pair.
  return Array.from(stem).slice(0, 80).join("") || "scratchpad";
}

export function suggestScratchpadSavePath(input: {
  readonly lastPath: string | null;
  readonly projectRoot: string | null;
  readonly title: string;
  readonly extension: string;
}): string {
  return (
    input.lastPath ??
    `${input.projectRoot ?? "~"}/${scratchpadFileStem(input.title)}.${input.extension}`
  );
}
