import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

// Fork-owned per-chat text pad. Stored outside orchestration events so upstream builds can
// ignore it.

/** Counted in UTF-8 bytes, so the server enforces it rather than the schemas. */
export const SCRATCHPAD_MAX_BYTES = 1048576;
export const SCRATCHPAD_DEFAULT_LANGUAGE = "markdown";

export const ScratchpadLanguage = TrimmedNonEmptyString.check(Schema.isMaxLength(64));
export type ScratchpadLanguage = typeof ScratchpadLanguage.Type;

/** SHA-256 hex of the pad text; an empty or missing pad has the revision of "". */
export const ScratchpadRevision = Schema.String;
export type ScratchpadRevision = typeof ScratchpadRevision.Type;

export const ScratchpadState = Schema.Struct({
  threadId: ThreadId,
  content: Schema.String,
  revision: ScratchpadRevision,
  language: ScratchpadLanguage,
  agentAccess: Schema.Boolean,
  savePath: Schema.NullOr(Schema.String),
  hasPrevious: Schema.Boolean,
});
export type ScratchpadState = typeof ScratchpadState.Type;

export const ScratchpadThreadInput = Schema.Struct({ threadId: ThreadId });
export type ScratchpadThreadInput = typeof ScratchpadThreadInput.Type;

export const ScratchpadWriteInput = Schema.Struct({
  threadId: ThreadId,
  content: Schema.String,
  baseRevision: ScratchpadRevision,
});
export type ScratchpadWriteInput = typeof ScratchpadWriteInput.Type;

export const ScratchpadWriteResult = Schema.Struct({
  revision: ScratchpadRevision,
  replacedNewer: Schema.Boolean,
});
export type ScratchpadWriteResult = typeof ScratchpadWriteResult.Type;

export const ScratchpadSettingsInput = Schema.Struct({
  threadId: ThreadId,
  language: Schema.optional(ScratchpadLanguage),
  agentAccess: Schema.optional(Schema.Boolean),
});
export type ScratchpadSettingsInput = typeof ScratchpadSettingsInput.Type;

export const ScratchpadSaveAsInput = Schema.Struct({
  threadId: ThreadId,
  path: TrimmedNonEmptyString,
  overwrite: Schema.Boolean,
  /** Exports editor text too large to have been stored; absent exports the stored text. */
  content: Schema.optional(Schema.String),
});
export type ScratchpadSaveAsInput = typeof ScratchpadSaveAsInput.Type;

/** `path` is the resolved absolute path. */
export const ScratchpadSaveAsResult = Schema.Struct({ path: Schema.String });
export type ScratchpadSaveAsResult = typeof ScratchpadSaveAsResult.Type;

export class ScratchpadError extends Schema.TaggedError<ScratchpadError>()("ScratchpadError", {
  message: Schema.String,
  reason: Schema.Literals([
    "too_large",
    "not_shared",
    "conflict",
    "exists",
    "invalid_path",
    "no_previous",
    "io",
  ]),
  cause: Schema.optional(Schema.Defect()),
}) {}
