import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  SpaceId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

// Fork-owned grouping of projects and scratch chats. Stored outside orchestration events so
// upstream builds can ignore it.

export const SPACE_NAME_MAX_LENGTH = 64;
export const SpaceName = TrimmedNonEmptyString.check(Schema.isMaxLength(SPACE_NAME_MAX_LENGTH));
export type SpaceName = typeof SpaceName.Type;

/** Names are unique ignoring case and surrounding whitespace; this is the form compared. */
export function spaceNameKey(name: string): string {
  return name.trim().toLowerCase();
}

export const Space = Schema.Struct({
  id: SpaceId,
  name: SpaceName,
  sortKey: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type Space = typeof Space.Type;

export const SpaceProjectAssignment = Schema.Struct({ projectId: ProjectId, spaceId: SpaceId });
export type SpaceProjectAssignment = typeof SpaceProjectAssignment.Type;

export const SpaceThreadAssignment = Schema.Struct({ threadId: ThreadId, spaceId: SpaceId });
export type SpaceThreadAssignment = typeof SpaceThreadAssignment.Type;

/**
 * A project or scratch chat without a row belongs to `defaultSpaceId`. The server keeps no rows for
 * the default, so reordering never moves anything.
 */
export const SpaceSnapshot = Schema.Struct({
  spaces: ForwardCompatibleArray(Space),
  defaultSpaceId: SpaceId,
  projects: ForwardCompatibleArray(SpaceProjectAssignment),
  threads: ForwardCompatibleArray(SpaceThreadAssignment),
});
export type SpaceSnapshot = typeof SpaceSnapshot.Type;

export const SpaceSubscribeInput = Schema.Struct({});
export type SpaceSubscribeInput = typeof SpaceSubscribeInput.Type;

export const SpaceCreateInput = Schema.Struct({ name: SpaceName });
export type SpaceCreateInput = typeof SpaceCreateInput.Type;

export const SpaceRenameInput = Schema.Struct({ spaceId: SpaceId, name: SpaceName });
export type SpaceRenameInput = typeof SpaceRenameInput.Type;

export const SpaceReorderInput = Schema.Struct({ spaceIds: Schema.Array(SpaceId) });
export type SpaceReorderInput = typeof SpaceReorderInput.Type;

export const SpaceDeleteInput = Schema.Struct({ spaceId: SpaceId, moveToSpaceId: SpaceId });
export type SpaceDeleteInput = typeof SpaceDeleteInput.Type;

export const SpaceAssignProjectsInput = Schema.Struct({
  spaceId: SpaceId,
  projectIds: Schema.Array(ProjectId),
});
export type SpaceAssignProjectsInput = typeof SpaceAssignProjectsInput.Type;

export const SpaceAssignThreadsInput = Schema.Struct({
  spaceId: SpaceId,
  threadIds: Schema.Array(ThreadId),
});
export type SpaceAssignThreadsInput = typeof SpaceAssignThreadsInput.Type;

export class SpaceError extends Schema.TaggedError<SpaceError>()("SpaceError", {
  message: Schema.String,
  reason: Schema.Literals([
    "not_found",
    "duplicate_name",
    "last_space",
    "invalid_target",
    "invalid_order",
    "storage",
  ]),
  cause: Schema.optional(Schema.Defect()),
}) {}
