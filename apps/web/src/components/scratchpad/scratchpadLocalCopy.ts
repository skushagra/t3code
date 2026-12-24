import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import {
  getLocalStorageItem,
  removeLocalStorageItem,
  setLocalStorageItem,
} from "~/hooks/useLocalStorage";

/** Edits the server has not confirmed yet, and the revision they were made on. */
const ScratchpadLocalCopy = Schema.Struct({ text: Schema.String, baseRevision: Schema.String });
export type ScratchpadLocalCopy = typeof ScratchpadLocalCopy.Type;

interface ScratchpadCopyTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

const copyKey = ({ environmentId, threadId }: ScratchpadCopyTarget) =>
  `t3:scratchpad:${environmentId}:${threadId}`;

// Storage can be full or blocked. The copy is a fallback, so a failure must not stop the editor.
export function readScratchpadLocalCopy(target: ScratchpadCopyTarget): ScratchpadLocalCopy | null {
  try {
    return getLocalStorageItem(copyKey(target), ScratchpadLocalCopy);
  } catch (error) {
    console.warn("[scratchpad] Could not read the local copy.", error);
    return null;
  }
}

export function writeScratchpadLocalCopy(
  target: ScratchpadCopyTarget,
  copy: ScratchpadLocalCopy,
): void {
  try {
    setLocalStorageItem(copyKey(target), copy, ScratchpadLocalCopy);
  } catch (error) {
    console.warn("[scratchpad] Could not keep a local copy.", error);
  }
}

export function clearScratchpadLocalCopy(target: ScratchpadCopyTarget): void {
  try {
    removeLocalStorageItem(copyKey(target));
  } catch (error) {
    console.warn("[scratchpad] Could not remove the local copy.", error);
  }
}
