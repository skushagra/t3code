import type {
  EnvironmentId,
  ProjectId,
  ScopedProjectRef,
  SpaceId,
  SpaceSnapshot,
} from "@t3tools/contracts";

import type { EnvironmentThreadShell } from "./models.ts";
import { resolveThreadRequest } from "./threadStatus.ts";

export interface SpaceRef {
  readonly environmentId: EnvironmentId;
  readonly spaceId: SpaceId;
}

export type SpaceSnapshots = ReadonlyMap<EnvironmentId, SpaceSnapshot>;

export function spaceNameKey(name: string): string {
  return name.trim().toLowerCase();
}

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
  for (const [environmentId, snapshot] of snapshots) {
    const nameKeyById = new Map(
      snapshot.spaces.map((space) => [space.id, spaceNameKey(space.name)]),
    );
    const nameKeys = new Set(nameKeyById.values());
    const prefix = `${environmentId}:`;
    const dropUnnamed = options.dropUnnamed ?? true;
    const prune = <T extends { readonly spaceId: SpaceId }>(
      entries: Map<string, string>,
      rows: readonly T[],
      id: (row: T) => string,
    ) => {
      const recorded = new Map(rows.map((row) => [id(row), nameKeyById.get(row.spaceId)]));
      for (const [key, nameKey] of entries) {
        if (!key.startsWith(prefix)) continue;
        if (
          (dropUnnamed && !nameKeys.has(nameKey)) ||
          recorded.get(key.slice(prefix.length)) === nameKey
        ) {
          entries.delete(key);
        }
      }
    };
    prune(projects, snapshot.projects, (row) => row.projectId);
    prune(threads, snapshot.threads, (row) => row.threadId);
  }
  return projects.size === pending.projects.size && threads.size === pending.threads.size
    ? pending
    : { projects, threads };
}

export interface SpaceVisibility {
  readonly active: boolean;
  /** Name key of the owning space, or null when the environment has no spaces (visible). */
  projectSpaceKey(environmentId: EnvironmentId, projectId: ProjectId): string | null;
  threadSpaceKey(thread: SpaceThreadInput): string | null;
  isProjectVisible(environmentId: EnvironmentId, projectId: ProjectId): boolean;
  isThreadVisible(thread: SpaceThreadInput): boolean;
}

interface EnvironmentLookup {
  readonly defaultKey: string;
  readonly projects: ReadonlyMap<string, string>;
  readonly threads: ReadonlyMap<string, string>;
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
    const first = spacesBySortKey(snapshot)[0];
    if (!first) continue;
    const nameKeyById = new Map(snapshot.spaces.map((s) => [s.id, spaceNameKey(s.name)]));
    const entries = <T extends { readonly spaceId: SpaceId }>(
      rows: readonly T[],
      id: (row: T) => string,
    ) =>
      rows.flatMap((row): Array<[string, string]> => {
        const nameKey = nameKeyById.get(row.spaceId);
        return nameKey === undefined ? [] : [[id(row), nameKey]];
      });
    lookups.set(environmentId, {
      defaultKey: spaceNameKey(first.name),
      projects: new Map(entries(snapshot.projects, (row) => row.projectId)),
      threads: new Map(entries(snapshot.threads, (row) => row.threadId)),
    });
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

  const threadSpaceKey = (thread: SpaceThreadInput) => {
    const lookup = lookups.get(thread.environmentId);
    if (!lookup) return null;
    if (!scratchProjectKeys.has(`${thread.environmentId}:${thread.projectId}`)) {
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

  return {
    active: current !== null,
    projectSpaceKey,
    threadSpaceKey,
    isProjectVisible: (environmentId, projectId) =>
      matches(projectSpaceKey(environmentId, projectId)),
    isThreadVisible: (thread) => matches(threadSpaceKey(thread)),
  };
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
 * snapshot has not listed yet hides everything.
 */
export function isShownChatHiddenIn(
  visibility: SpaceVisibility,
  toKey: string,
  chat: ShownChat | null,
): boolean {
  if (chat === null) return false;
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
  threads: readonly (SpaceThreadInput & Parameters<typeof resolveThreadRequest>[0])[],
  visibility: SpaceVisibility,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const thread of threads) {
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
