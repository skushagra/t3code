import {
  spaceNameKey,
  type ProjectId,
  type Space,
  type SpaceId,
  type SpaceSnapshot,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";

/**
 * The one membership rule: a project or scratch chat is in its row's workspace, or in the
 * default one when it has no row (or a row for a deleted workspace). Scratch chats are placed
 * per root thread, so a chat's descendants stay with it.
 */
export const spaceMembership = (snapshot: SpaceSnapshot) => {
  const byId = new Map(snapshot.spaces.map((space) => [space.id, space]));
  const projects = new Map(snapshot.projects.map((row) => [row.projectId, row.spaceId]));
  const threads = new Map(snapshot.threads.map((row) => [row.threadId, row.spaceId]));
  const fallback = byId.get(snapshot.defaultSpaceId);
  const spaceOf = (id: SpaceId | undefined) => (id === undefined ? undefined : byId.get(id));
  return {
    ofProject: (projectId: ProjectId): Space | undefined =>
      spaceOf(projects.get(projectId)) ?? fallback,
    ofScratchThread: (thread: {
      readonly id: ThreadId;
      readonly lineage: { readonly rootThreadId?: ThreadId | null };
    }): Space | undefined =>
      spaceOf(threads.get(thread.lineage.rootThreadId ?? thread.id)) ?? fallback,
  };
};

/** A workspace by id, or by exact name ignoring case and surrounding whitespace. */
export const findSpace = (snapshot: SpaceSnapshot, reference: string): Space | undefined =>
  snapshot.spaces.find((space) => space.id === reference) ??
  snapshot.spaces.find((space) => spaceNameKey(space.name) === spaceNameKey(reference));

/** Whether each chat is in `target`, by its project, or by its own placement when it is scratch. */
export const threadsInSpace = Effect.fn("spaceMembership.threadsInSpace")(function* (
  snapshot: SpaceSnapshot,
  target: Space,
  threads: ReadonlyArray<{
    readonly id: ThreadId;
    readonly projectId: ProjectId;
    readonly lineage: { readonly rootThreadId?: ThreadId | null };
  }>,
) {
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  // At most one project is the scratch project, so the search stops when it is found.
  const scratchProjectId = yield* Effect.findFirst(
    [...new Set(threads.map((thread) => thread.projectId))],
    (projectId) => folders.isScratchProject(projectId),
  );
  const membership = spaceMembership(snapshot);
  return (thread: (typeof threads)[number]) =>
    (scratchProjectId._tag === "Some" && scratchProjectId.value === thread.projectId
      ? membership.ofScratchThread(thread)
      : membership.ofProject(thread.projectId)
    )?.id === target.id;
});
