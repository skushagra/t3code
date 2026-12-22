import {
  isListedThreadLineage,
  spaceNameKey,
  type EnvironmentId,
  type ProjectId,
  type ScopedProjectRef,
  type SpaceId,
  type SpaceSnapshot,
} from "@t3tools/contracts";

import type { EnvironmentThreadShell } from "./models.ts";
import { resolveThreadRequest } from "./threadStatus.ts";

export interface SpaceRef {
  readonly environmentId: EnvironmentId;
  readonly spaceId: SpaceId;
}

export type SpaceSnapshots = ReadonlyMap<EnvironmentId, SpaceSnapshot>;

export interface SwitcherSpace {
  readonly key: string;
  readonly name: string;
  readonly refs: readonly SpaceRef[];
}

function spacesBySortKey(snapshot: SpaceSnapshot) {
  return [...snapshot.spaces].sort((a, b) => a.sortKey - b.sortKey);
}

export function listSwitcherSpaces(
  snapshots: SpaceSnapshots,
  primaryEnvironmentId: EnvironmentId | null,
): readonly SwitcherSpace[] {
  const environmentIds = [...snapshots.keys()];
  if (primaryEnvironmentId !== null && snapshots.has(primaryEnvironmentId)) {
    environmentIds.sort(
      (a, b) => Number(b === primaryEnvironmentId) - Number(a === primaryEnvironmentId),
    );
  }
  const merged = new Map<string, { name: string; refs: SpaceRef[] }>();
  for (const environmentId of environmentIds) {
    const snapshot = snapshots.get(environmentId);
    if (!snapshot) continue;
    for (const space of spacesBySortKey(snapshot)) {
      const key = spaceNameKey(space.name);
      const entry = merged.get(key) ?? { name: space.name, refs: [] };
      entry.refs.push({ environmentId, spaceId: space.id });
      merged.set(key, entry);
    }
  }
  return [...merged].map(([key, { name, refs }]) => ({ key, name, refs }));
}

export function resolveCurrentSpace(
  spaces: readonly SwitcherSpace[],
  stored: SpaceRef | null,
): SwitcherSpace | null {
  if (stored) {
    const match = spaces.find((space) =>
      space.refs.some(
        (ref) => ref.environmentId === stored.environmentId && ref.spaceId === stored.spaceId,
      ),
    );
    if (match) return match;
  }
  return spaces[0] ?? null;
}

export type SpaceThreadInput = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "projectId" | "lineage"
>;

/** Keys are `${environmentId}:${id}`; values are space name keys. */
export interface PendingSpaceAssignments {
  readonly projects: ReadonlyMap<string, string>;
  readonly threads: ReadonlyMap<string, string>;
}

export interface SpaceVisibility {
  readonly active: boolean;
  /** Name key of the owning space, or null when the environment has no spaces (visible). */
  projectSpaceKey(environmentId: EnvironmentId, projectId: ProjectId): string | null;
  threadSpaceKey(thread: SpaceThreadInput): string | null;
  isProjectVisible(environmentId: EnvironmentId, projectId: ProjectId): boolean;
  isThreadVisible(thread: SpaceThreadInput): boolean;
  /** The built-in "No project" project, whose chats are placed one by one. */
  isScratchProject(environmentId: EnvironmentId, projectId: ProjectId): boolean;
  /** Whether any chat without a project in this environment can be in the current space. */
  holdsScratchChats(environmentId: EnvironmentId): boolean;
}

interface EnvironmentLookup {
  readonly defaultKey: string;
  /** Name keys by project id and by scratch root thread id; rows naming no space are left out. */
  readonly projects: ReadonlyMap<string, string>;
  readonly threads: ReadonlyMap<string, string>;
}

/** The one membership rule: an item's row, else the snapshot's default. Null without spaces. */
function environmentLookup(snapshot: SpaceSnapshot): EnvironmentLookup | null {
  const nameKeyById = new Map(snapshot.spaces.map((s) => [s.id, spaceNameKey(s.name)]));
  const defaultKey = nameKeyById.get(snapshot.defaultSpaceId);
  if (defaultKey === undefined) return null;
  const entries = <T extends { readonly spaceId: SpaceId }>(
    rows: readonly T[],
    id: (row: T) => string,
  ) =>
    rows.flatMap((row): Array<[string, string]> => {
      const nameKey = nameKeyById.get(row.spaceId);
      return nameKey === undefined ? [] : [[id(row), nameKey]];
    });
  return {
    defaultKey,
    projects: new Map(entries(snapshot.projects, (row) => row.projectId)),
    threads: new Map(entries(snapshot.threads, (row) => row.threadId)),
  };
}

/**
 * Drops marks the snapshots have caught up with, and marks whose name no longer names a space
 * in their environment (renamed or deleted, so they could never be recorded). Environments
 * without a snapshot keep their marks. `dropUnnamed: false` keeps the second kind, for a mark
 * just set on a space that is still being created.
 */
export function withoutRecordedAssignments(
  pending: PendingSpaceAssignments,
  snapshots: SpaceSnapshots,
  options: { readonly dropUnnamed?: boolean } = {},
): PendingSpaceAssignments {
  if (pending.projects.size === 0 && pending.threads.size === 0) return pending;
  const projects = new Map(pending.projects);
  const threads = new Map(pending.threads);
  const dropUnnamed = options.dropUnnamed ?? true;
  for (const [environmentId, snapshot] of snapshots) {
    const lookup = environmentLookup(snapshot);
    if (lookup === null) continue;
    const nameKeys = new Set(snapshot.spaces.map((space) => spaceNameKey(space.name)));
    const prefix = `${environmentId}:`;
    const prune = (entries: Map<string, string>, recorded: ReadonlyMap<string, string>) => {
      for (const [key, nameKey] of entries) {
        if (!key.startsWith(prefix)) continue;
        // The default holds its items without rows, so compare where the item is, not its row.
        const effective = recorded.get(key.slice(prefix.length)) ?? lookup.defaultKey;
        if ((dropUnnamed && !nameKeys.has(nameKey)) || effective === nameKey) {
          entries.delete(key);
        }
      }
    };
    prune(projects, lookup.projects);
    prune(threads, lookup.threads);
  }
  return projects.size === pending.projects.size && threads.size === pending.threads.size
    ? pending
    : { projects, threads };
}

export function buildSpaceVisibility(input: {
  snapshots: SpaceSnapshots;
  current: SwitcherSpace | null;
  scratchProjectKeys: ReadonlySet<string>;
  pending?: PendingSpaceAssignments;
}): SpaceVisibility {
  const { current, scratchProjectKeys, pending } = input;
  const lookups = new Map<EnvironmentId, EnvironmentLookup>();
  for (const [environmentId, snapshot] of input.snapshots) {
    const lookup = environmentLookup(snapshot);
    if (lookup !== null) lookups.set(environmentId, lookup);
  }

  const projectSpaceKey = (environmentId: EnvironmentId, projectId: ProjectId) => {
    const lookup = lookups.get(environmentId);
    if (!lookup) return null;
    return (
      pending?.projects.get(`${environmentId}:${projectId}`) ??
      lookup.projects.get(projectId) ??
      lookup.defaultKey
    );
  };

  const isScratchProject = (environmentId: EnvironmentId, projectId: ProjectId) =>
    scratchProjectKeys.has(`${environmentId}:${projectId}`);

  const threadSpaceKey = (thread: SpaceThreadInput) => {
    const lookup = lookups.get(thread.environmentId);
    if (!lookup) return null;
    if (!isScratchProject(thread.environmentId, thread.projectId)) {
      return projectSpaceKey(thread.environmentId, thread.projectId);
    }
    const rootId = thread.lineage.rootThreadId ?? thread.id;
    return (
      pending?.threads.get(`${thread.environmentId}:${rootId}`) ??
      lookup.threads.get(rootId) ??
      lookup.defaultKey
    );
  };

  const matches = (key: string | null) => current === null || key === null || key === current.key;

  const holdsScratchChats = (environmentId: EnvironmentId) => {
    const lookup = lookups.get(environmentId);
    if (!lookup || current === null || lookup.defaultKey === current.key) return true;
    const placed = (entries: ReadonlyMap<string, string>, prefix = "") =>
      [...entries].some(([key, nameKey]) => nameKey === current.key && key.startsWith(prefix));
    return (
      placed(lookup.threads) ||
      (pending !== undefined && placed(pending.threads, `${environmentId}:`))
    );
  };

  return {
    active: current !== null,
    projectSpaceKey,
    threadSpaceKey,
    isProjectVisible: (environmentId, projectId) =>
      matches(projectSpaceKey(environmentId, projectId)),
    isThreadVisible: (thread) => matches(threadSpaceKey(thread)),
    isScratchProject,
    holdsScratchChats,
  };
}

/** Where a scratch chat can move: every other space its environment holds. None for a project's chat. */
export function scratchChatMoveTargets(
  spaces: readonly SwitcherSpace[],
  visibility: SpaceVisibility,
  thread: SpaceThreadInput,
): readonly SwitcherSpace[] {
  if (!visibility.isScratchProject(thread.environmentId, thread.projectId)) return [];
  const currentKey = visibility.threadSpaceKey(thread);
  return spaces.filter(
    (space) =>
      space.key !== currentKey &&
      space.refs.some((ref) => ref.environmentId === thread.environmentId),
  );
}

/** The chat in the main pane: a server thread, or a draft (judged by its project). */
export type ShownChat =
  | { readonly kind: "thread"; readonly thread: SpaceThreadInput }
  | {
      readonly kind: "draft";
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
    };

/**
 * Whether switching to `toKey` leaves `chat` in another space. Compares keys, so a space the
 * snapshot has not listed yet hides everything. A draft without a project is placed only when
 * sent, in the space current then, so it is never hidden.
 */
export function isShownChatHiddenIn(
  visibility: SpaceVisibility,
  toKey: string,
  chat: ShownChat | null,
): boolean {
  if (chat === null) return false;
  if (chat.kind === "draft" && visibility.isScratchProject(chat.environmentId, chat.projectId)) {
    return false;
  }
  const key =
    chat.kind === "thread"
      ? visibility.threadSpaceKey(chat.thread)
      : visibility.projectSpaceKey(chat.environmentId, chat.projectId);
  return key !== null && key !== toKey;
}

/**
 * A group spans environments, so any visible member keeps it. Scratch groups carry no space of
 * their own; their threads are filtered individually.
 */
export function filterGroupsToSpace<
  T extends {
    readonly isScratch?: boolean;
    readonly memberProjectRefs: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
    }>;
  },
>(groups: ReadonlyArray<T>, visibility: SpaceVisibility): T[] {
  return groups.filter(
    (group) =>
      group.isScratch === true ||
      group.memberProjectRefs.some((ref) =>
        visibility.isProjectVisible(ref.environmentId, ref.projectId),
      ),
  );
}

/** The projects in the current workspace, or all of them when none is live there. */
export function preferVisibleProjects<
  T extends {
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
    readonly archivedAt?: string | null | undefined;
  },
>(projects: ReadonlyArray<T>, visibility: SpaceVisibility): ReadonlyArray<T> {
  const visible = projects.filter((project) =>
    visibility.isProjectVisible(project.environmentId, project.id),
  );
  return visible.some((project) => project.archivedAt == null) ? visible : projects;
}

export function isBlockedOnUser(thread: Parameters<typeof resolveThreadRequest>[0]): boolean {
  const request = resolveThreadRequest(thread);
  return request === "approval" || request === "input" || request === "action";
}

export function countBlockedBySpace(
  threads: readonly (SpaceThreadInput &
    Pick<EnvironmentThreadShell, "archivedAt"> &
    Parameters<typeof resolveThreadRequest>[0])[],
  visibility: SpaceVisibility,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const thread of threads) {
    // A subagent's request already counts on its listed parent.
    if (thread.archivedAt != null || !isListedThreadLineage(thread.lineage)) continue;
    if (!isBlockedOnUser(thread)) continue;
    const key = visibility.threadSpaceKey(thread);
    if (key === null) continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

export function planProjectSpaceMove(input: {
  members: readonly ScopedProjectRef[];
  targetName: string;
  snapshots: SpaceSnapshots;
}): {
  assignments: readonly {
    environmentId: EnvironmentId;
    spaceId: SpaceId;
    projectIds: readonly ProjectId[];
  }[];
  missingEnvironmentIds: readonly EnvironmentId[];
} {
  const targetKey = spaceNameKey(input.targetName);
  const byEnvironment = new Map<EnvironmentId, ProjectId[]>();
  for (const member of input.members) {
    const ids = byEnvironment.get(member.environmentId) ?? [];
    ids.push(member.projectId);
    byEnvironment.set(member.environmentId, ids);
  }
  const assignments: { environmentId: EnvironmentId; spaceId: SpaceId; projectIds: ProjectId[] }[] =
    [];
  const missingEnvironmentIds: EnvironmentId[] = [];
  for (const [environmentId, projectIds] of byEnvironment) {
    const target = input.snapshots
      .get(environmentId)
      ?.spaces.find((space) => spaceNameKey(space.name) === targetKey);
    if (target) assignments.push({ environmentId, spaceId: target.id, projectIds });
    else missingEnvironmentIds.push(environmentId);
  }
  return { assignments, missingEnvironmentIds };
}

/** Environments holding any of `spaces`, in switcher order, so the primary comes first. */
export function spaceEnvironmentIds(spaces: readonly SwitcherSpace[]): readonly EnvironmentId[] {
  return [...new Set(spaces.flatMap((space) => space.refs.map((ref) => ref.environmentId)))];
}

/** Each environment's full space order for `spaces.reorder`, taken from a switcher order. */
export function planSpaceReorder(
  order: readonly SwitcherSpace[],
): readonly { environmentId: EnvironmentId; spaceIds: readonly SpaceId[] }[] {
  const byEnvironment = new Map<EnvironmentId, SpaceId[]>();
  for (const space of order) {
    for (const ref of space.refs) {
      const ids = byEnvironment.get(ref.environmentId) ?? [];
      ids.push(ref.spaceId);
      byEnvironment.set(ref.environmentId, ids);
    }
  }
  return [...byEnvironment].map(([environmentId, spaceIds]) => ({ environmentId, spaceIds }));
}

/** Deletes `space` in each environment into that environment's ref of `target`. */
export function planSpaceDelete(
  space: SwitcherSpace,
  target: SwitcherSpace,
): {
  deletes: readonly { environmentId: EnvironmentId; spaceId: SpaceId; moveToSpaceId: SpaceId }[];
  missingEnvironmentIds: readonly EnvironmentId[];
} {
  const deletes: { environmentId: EnvironmentId; spaceId: SpaceId; moveToSpaceId: SpaceId }[] = [];
  const missingEnvironmentIds: EnvironmentId[] = [];
  for (const ref of space.refs) {
    const moveTo = target.refs.find((candidate) => candidate.environmentId === ref.environmentId);
    if (moveTo) {
      deletes.push({
        environmentId: ref.environmentId,
        spaceId: ref.spaceId,
        moveToSpaceId: moveTo.spaceId,
      });
    } else {
      missingEnvironmentIds.push(ref.environmentId);
    }
  }
  return { deletes, missingEnvironmentIds };
}

/** The key `step` places from `currentKey` in `keys`, wrapping around; null when there is no other space. */
export function cycleSpaceKey(
  keys: readonly string[],
  currentKey: string | null,
  step: 1 | -1,
): string | null {
  if (keys.length === 0) return null;
  const index = currentKey === null ? -1 : keys.indexOf(currentKey);
  const next =
    index === -1 ? (step === 1 ? 0 : keys.length - 1) : (index + step + keys.length) % keys.length;
  const key = keys[next] ?? null;
  return key === currentKey ? null : key;
}
