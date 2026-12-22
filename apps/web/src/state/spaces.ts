import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentCatalogState,
  enabledEnvironmentIds,
} from "@t3tools/client-runtime/state/connections";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  buildSpaceVisibility,
  countBlockedBySpace,
  listSwitcherSpaces,
  resolveCurrentSpace,
  spaceEnvironmentIds,
  type PendingSpaceAssignments,
  type SpaceRef,
  type SpaceSnapshots,
  type SpaceVisibility,
  type SwitcherSpace,
  withoutRecordedAssignments,
} from "@t3tools/client-runtime/state/spaces";
import type { EnvironmentId, SpaceSnapshot } from "@t3tools/contracts";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { useUiStateStore } from "../uiStateStore";
import { environmentAtomList, environmentIdsKey } from "./environmentAtomList";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { environmentProjects } from "./projects";
import { serverEnvironment } from "./server";
import { environmentThreadShells } from "./threads";

interface SpaceState {
  readonly switcherSpaces: readonly SwitcherSpace[];
  readonly current: SwitcherSpace | null;
  readonly visibility: SpaceVisibility;
  readonly blockedByKey: ReadonlyMap<string, number>;
  /**
   * False while the stored current space's environment is still loading its spaces. A failed or
   * unsupported subscription, or an environment that is not enabled, counts as settled.
   */
  readonly spacesSettled: boolean;
}

type PendingKind = "project" | "thread";

const NO_PENDING: PendingSpaceAssignments = { projects: new Map(), threads: new Map() };
const NO_BLOCKED: ReadonlyMap<string, number> = new Map();

function sameSnapshots(previous: SpaceSnapshots, next: SpaceSnapshots): boolean {
  if (previous.size !== next.size) return false;
  for (const [environmentId, snapshot] of next) {
    if (previous.get(environmentId) !== snapshot) return false;
  }
  return true;
}

function sameKeySet(previous: ReadonlySet<string>, next: ReadonlySet<string>): boolean {
  return previous.size === next.size && [...next].every((key) => previous.has(key));
}

function sameCounts(previous: ReadonlyMap<string, number>, next: ReadonlyMap<string, number>) {
  if (previous.size !== next.size) return false;
  for (const [key, count] of next) {
    if (previous.get(key) !== count) return false;
  }
  return true;
}

export function createSpaceAtoms(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly spacesAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SpaceSnapshot, unknown>>;
  readonly primaryEnvironmentIdAtom: Atom.Atom<EnvironmentId | null>;
  readonly projectsAtom: Atom.Atom<ReadonlyArray<EnvironmentProject>>;
  readonly threadShellsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
}) {
  const pendingSpaceAssignmentsAtom = Atom.make(NO_PENDING).pipe(
    Atom.keepAlive,
    Atom.withLabel("web-pending-space-assignments"),
  );

  /** Environments whose subscription failed or has not loaded are left out, so they stay unfiltered. */
  const spaceSnapshotsAtom = Atom.make((get): SpaceSnapshots => {
    const snapshots = new Map<EnvironmentId, SpaceSnapshot>();
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const result = get(input.spacesAtom(environmentId));
      if (AsyncResult.isSuccess(result)) snapshots.set(environmentId, result.value);
    }
    return snapshots;
  }).pipe(
    Atom.withEquality(sameSnapshots),
    // `readSpaceState` and the pending watcher read it outside React; a stream reopened per read
    // would always look empty.
    Atom.keepAlive,
    Atom.withLabel("web-space-snapshots"),
  );

  // Projects change on every metadata push; only the scratch set feeds visibility.
  const scratchProjectKeysAtom = Atom.make((get): ReadonlySet<string> => {
    const keys = new Set<string>();
    for (const project of get(input.projectsAtom)) {
      if (project.isScratch) keys.add(`${project.environmentId}:${project.id}`);
    }
    return keys;
  }).pipe(Atom.withEquality(sameKeySet), Atom.withLabel("web-scratch-project-keys"));

  const spaceVisibilityAtom = Atom.family((storedKey: string) => {
    const stored = JSON.parse(storedKey) as SpaceRef | null;
    return Atom.make((get) => {
      const snapshots = get(spaceSnapshotsAtom);
      const switcherSpaces = listSwitcherSpaces(snapshots, get(input.primaryEnvironmentIdAtom));
      const current = resolveCurrentSpace(switcherSpaces, stored);
      const visibility = buildSpaceVisibility({
        snapshots,
        current,
        scratchProjectKeys: get(scratchProjectKeysAtom),
        pending: get(pendingSpaceAssignmentsAtom),
      });
      return { switcherSpaces, current, visibility };
    }).pipe(Atom.withLabel(`web-space-visibility:${storedKey}`));
  });

  // Its own atom, so a push to the spaces result that leaves the answer alone rebuilds nothing.
  const spacesSettledAtom = Atom.family((environmentId: EnvironmentId | null) =>
    Atom.make((get): boolean => {
      if (environmentId === null) return true;
      // A removed or disabled environment never reports, so it cannot block.
      for (const enabledId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
        if (enabledId === environmentId)
          return !AsyncResult.isInitial(get(input.spacesAtom(environmentId)));
      }
      return true;
    }).pipe(Atom.withLabel(`web-spaces-settled:${environmentId}`)),
  );

  const blockedBySpaceAtom = Atom.family((storedKey: string) =>
    Atom.make((get): ReadonlyMap<string, number> => {
      const { visibility } = get(spaceVisibilityAtom(storedKey));
      // Read shells only while spaces exist, so streaming ticks cost nothing otherwise.
      if (!visibility.active) return NO_BLOCKED;
      return countBlockedBySpace(get(input.threadShellsAtom), visibility);
    }).pipe(Atom.withEquality(sameCounts), Atom.withLabel(`web-space-blocked:${storedKey}`)),
  );

  /** Keyed by the JSON of the stored `currentSpace`. */
  const spaceStateAtom = Atom.family((storedKey: string) =>
    Atom.make((get): SpaceState => ({
      ...get(spaceVisibilityAtom(storedKey)),
      spacesSettled: get(
        spacesSettledAtom((JSON.parse(storedKey) as SpaceRef | null)?.environmentId ?? null),
      ),
      blockedByKey: get(blockedBySpaceAtom(storedKey)),
    })).pipe(Atom.withLabel(`web-space-state:${storedKey}`)),
  );

  const pendingWatchers = new WeakMap<AtomRegistry.AtomRegistry, () => void>();

  // Once the snapshot records a mark, the mark goes: kept, it would hide a later move made
  // elsewhere. A registry subscription does this so it never waits on a mounted reader.
  // `fresh` skips the "no such space" drop: a mark just set may name a space still being created.
  function prunePending(registry: AtomRegistry.AtomRegistry, fresh = false): void {
    const pending = registry.get(pendingSpaceAssignmentsAtom);
    const next = withoutRecordedAssignments(pending, registry.get(spaceSnapshotsAtom), {
      dropUnnamed: !fresh,
    });
    if (next !== pending) registry.set(pendingSpaceAssignmentsAtom, next);
    const unwatch = pendingWatchers.get(registry);
    if (next.projects.size === 0 && next.threads.size === 0) {
      unwatch?.();
      pendingWatchers.delete(registry);
    } else if (unwatch === undefined) {
      pendingWatchers.set(
        registry,
        registry.subscribe(spaceSnapshotsAtom, () => prunePending(registry)),
      );
    }
  }

  function setPending(
    registry: AtomRegistry.AtomRegistry,
    kind: PendingKind,
    key: string,
    nameKey: string | null,
  ): void {
    const pending = registry.get(pendingSpaceAssignmentsAtom);
    const field = kind === "project" ? "projects" : "threads";
    if ((pending[field].get(key) ?? null) === nameKey) return;
    const entries = new Map(pending[field]);
    if (nameKey === null) entries.delete(key);
    else entries.set(key, nameKey);
    registry.set(pendingSpaceAssignmentsAtom, { ...pending, [field]: entries });
    prunePending(registry, true);
  }

  return {
    pendingSpaceAssignmentsAtom,
    spaceSnapshotsAtom,
    spaceStateAtom,
    /**
     * Shows `key` (`${environmentId}:${id}`, a scratch chat's root thread id) in the space whose
     * name key is `nameKey` until the snapshot records it.
     */
    markPendingSpaceAssignment: (
      registry: AtomRegistry.AtomRegistry,
      kind: PendingKind,
      key: string,
      nameKey: string,
    ) => setPending(registry, kind, key, nameKey),
    /** For an assignment whose RPC failed; a newer mark for the same item is left alone. */
    clearPendingSpaceAssignment: (
      registry: AtomRegistry.AtomRegistry,
      kind: PendingKind,
      key: string,
      expectedNameKey: string,
    ) => {
      const pending = registry.get(pendingSpaceAssignmentsAtom);
      if (pending[kind === "project" ? "projects" : "threads"].get(key) !== expectedNameKey) return;
      setPending(registry, kind, key, null);
    },
  };
}

export const {
  pendingSpaceAssignmentsAtom,
  spaceSnapshotsAtom,
  spaceStateAtom,
  markPendingSpaceAssignment,
  clearPendingSpaceAssignment,
} = createSpaceAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  spacesAtom: (environmentId) => serverEnvironment.spacesLive({ environmentId, input: {} }),
  primaryEnvironmentIdAtom,
  projectsAtom: environmentProjects.projectsAtom,
  threadShellsAtom: environmentThreadShells.visibleThreadShellsAtom,
});

export function useSpaceState(): SpaceState {
  const currentSpace = useUiStateStore((state) => state.currentSpace);
  return useAtomValue(spaceStateAtom(JSON.stringify(currentSpace)));
}

export function readSpaceState(registry: AtomRegistry.AtomRegistry): SpaceState {
  return registry.get(spaceStateAtom(JSON.stringify(useUiStateStore.getState().currentSpace)));
}

// Every space mutation needs the same operate scope.
const spaceOperatePermissionsAtom = environmentAtomList(
  "web-space-operate-permissions",
  serverEnvironment.createSpace.permissionAtom,
);

/** Environments holding spaces where this client may create, rename, reorder and delete them. */
export function useOperableSpaceEnvironmentIds(): ReadonlySet<EnvironmentId> {
  const { switcherSpaces } = useSpaceState();
  const environmentIds = spaceEnvironmentIds(switcherSpaces);
  const permitted = useAtomValue(spaceOperatePermissionsAtom(environmentIdsKey(environmentIds)));
  return new Set(environmentIds.filter((_, index) => permitted[index] === true));
}

/** Resolves once the snapshots list `ref`, or after `timeoutMs`. */
export function waitForSpaceListed(
  registry: AtomRegistry.AtomRegistry,
  ref: SpaceRef,
  timeoutMs = 5_000,
): Promise<void> {
  const listed = () =>
    registry
      .get(spaceSnapshotsAtom)
      .get(ref.environmentId)
      ?.spaces.some((space) => space.id === ref.spaceId) === true;
  if (listed()) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      unsubscribe();
      clearTimeout(timer);
      resolve();
    };
    const unsubscribe = registry.subscribe(spaceSnapshotsAtom, () => {
      if (listed()) finish();
    });
    const timer = setTimeout(finish, timeoutMs);
  });
}
