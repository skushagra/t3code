import type { ProjectId, Space, SpaceId, SpaceSnapshot, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";

export const nameKey = (name: string) => name.trim().toLowerCase();

/** The one default rule: no assignment, or one pointing at a deleted workspace, is the first. */
const spaceById = (snapshot: SpaceSnapshot, id: SpaceId | undefined) =>
  snapshot.spaces.find((space) => space.id === id) ?? snapshot.spaces[0];

export const spaceOfProject = (snapshot: SpaceSnapshot, projectId: ProjectId) =>
  spaceById(snapshot, snapshot.projects.find((entry) => entry.projectId === projectId)?.spaceId);

/** Scratch chats are placed per root thread: a chat's descendants stay with it. */
export const spaceOfScratchThread = (
  snapshot: SpaceSnapshot,
  thread: { readonly id: ThreadId; readonly lineage: { readonly rootThreadId?: ThreadId | null } },
) => {
  const rootThreadId = thread.lineage.rootThreadId ?? thread.id;
  return spaceById(
    snapshot,
    snapshot.threads.find((entry) => entry.threadId === rootThreadId)?.spaceId,
  );
};

/** A workspace by id, or by exact name ignoring case and surrounding whitespace. */
export const findSpace = (snapshot: SpaceSnapshot, reference: string): Space | undefined =>
  snapshot.spaces.find((space) => space.id === reference) ??
  snapshot.spaces.find((space) => nameKey(space.name) === nameKey(reference));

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
  return (thread: (typeof threads)[number]) =>
    (scratchProjectId._tag === "Some" && scratchProjectId.value === thread.projectId
      ? spaceOfScratchThread(snapshot, thread)
      : spaceOfProject(snapshot, thread.projectId)
    )?.id === target.id;
});
