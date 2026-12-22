import type { EnvironmentCatalogState } from "@t3tools/client-runtime/state/connections";
import { EnvironmentId, ProjectId, SpaceId, type SpaceSnapshot } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { createSpaceAtoms } from "./spaces";

const LOCAL = EnvironmentId.make("local");
const REMOTE = EnvironmentId.make("remote");
const PROJECT = ProjectId.make("project");
const PERSONAL = SpaceId.make("personal");
const WORK = SpaceId.make("work");

function snapshot(projects: ReadonlyArray<readonly [ProjectId, SpaceId]>): SpaceSnapshot {
  const space = (id: SpaceId, name: string, sortKey: number) => ({
    id,
    name,
    sortKey,
    createdAt: "2026-12-22T00:00:00.000Z",
    updatedAt: "2026-12-22T00:00:00.000Z",
  });
  return {
    spaces: [space(WORK, "Work", 1), space(PERSONAL, "Personal", 0)],
    projects: projects.map(([projectId, spaceId]) => ({ projectId, spaceId })),
    threads: [],
  };
}

function setup() {
  const spacesLive = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<AsyncResult.AsyncResult<SpaceSnapshot, string>>(AsyncResult.initial()).pipe(
      Atom.keepAlive,
    ),
  );
  const spaces = createSpaceAtoms({
    catalogValueAtom: Atom.make({
      isReady: true,
      entries: new Map([[LOCAL, { enabled: true }]]),
    } as unknown as EnvironmentCatalogState),
    spacesAtom: spacesLive,
    primaryEnvironmentIdAtom: Atom.make<EnvironmentId | null>(LOCAL),
    projectsAtom: Atom.make([]),
    threadShellsAtom: Atom.make([]),
  });
  const registry = AtomRegistry.make();
  registry.set(spacesLive(LOCAL), AsyncResult.success(snapshot([])));
  return { spaces, registry };
}

describe("createSpaceAtoms", () => {
  it("a recorded pending mark gives way to later moves, and a failed environment stays unfiltered", () => {
    const spacesLive = Atom.family((_environmentId: EnvironmentId) =>
      Atom.make<AsyncResult.AsyncResult<SpaceSnapshot, string>>(AsyncResult.initial()).pipe(
        Atom.keepAlive,
      ),
    );
    const spaces = createSpaceAtoms({
      catalogValueAtom: Atom.make({
        isReady: true,
        entries: new Map([
          [LOCAL, { enabled: true }],
          [REMOTE, { enabled: true }],
        ]),
      } as unknown as EnvironmentCatalogState),
      spacesAtom: spacesLive,
      primaryEnvironmentIdAtom: Atom.make<EnvironmentId | null>(LOCAL),
      projectsAtom: Atom.make([]),
      threadShellsAtom: Atom.make([]),
    });
    const registry = AtomRegistry.make();
    registry.set(spacesLive(LOCAL), AsyncResult.success(snapshot([])));
    registry.set(spacesLive(REMOTE), AsyncResult.fail("unknown method"));
    const visibility = () => registry.get(spaces.spaceStateAtom("null")).visibility;

    spaces.markPendingSpaceAssignment(registry, "project", `${LOCAL}:${PROJECT}`, "work");
    expect(visibility().projectSpaceKey(LOCAL, PROJECT)).toBe("work");

    registry.set(spacesLive(LOCAL), AsyncResult.success(snapshot([[PROJECT, WORK]])));
    expect(registry.get(spaces.pendingSpaceAssignmentsAtom).projects.size).toBe(0);

    // Another client or an agent moves it back.
    registry.set(spacesLive(LOCAL), AsyncResult.success(snapshot([[PROJECT, PERSONAL]])));
    expect(visibility().projectSpaceKey(LOCAL, PROJECT)).toBe("personal");

    expect([...registry.get(spaces.spaceSnapshotsAtom).keys()]).toEqual([LOCAL]);
    expect(visibility().isProjectVisible(REMOTE, PROJECT)).toBe(true);
  });

  it("clearing a mark leaves a newer mark for the same item alone", () => {
    const { spaces, registry } = setup();
    spaces.markPendingSpaceAssignment(registry, "project", `${LOCAL}:${PROJECT}`, "personal");
    spaces.clearPendingSpaceAssignment(registry, "project", `${LOCAL}:${PROJECT}`, "work");
    expect(registry.get(spaces.pendingSpaceAssignmentsAtom).projects.size).toBe(1);
    spaces.clearPendingSpaceAssignment(registry, "project", `${LOCAL}:${PROJECT}`, "personal");
    expect(registry.get(spaces.pendingSpaceAssignmentsAtom).projects.size).toBe(0);
  });

  it("a stored current space that no longer exists resolves to the first space by sort key", () => {
    const { spaces, registry } = setup();
    const gone = { environmentId: LOCAL, spaceId: SpaceId.make("deleted") };
    expect(registry.get(spaces.spaceStateAtom(JSON.stringify(gone))).current?.key).toBe("personal");
  });

  it("spaces are unsettled only while the stored space's environment is still loading", () => {
    const { spaces, registry } = setup();
    const stored = (environmentId: EnvironmentId) =>
      JSON.stringify({ environmentId, spaceId: WORK });
    const settled = (key: string) => registry.get(spaces.spaceStateAtom(key)).spacesSettled;
    expect(settled(stored(LOCAL))).toBe(true);
    expect(settled(JSON.stringify(null))).toBe(true);
    // REMOTE has no snapshot yet: its spacesLive atom is still initial.
    expect(settled(stored(REMOTE))).toBe(false);
  });
});
