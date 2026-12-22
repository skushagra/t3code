import type { EnvironmentCatalogState } from "@t3tools/client-runtime/state/connections";
import {
  EnvironmentId,
  ProjectId,
  SpaceId,
  ThreadId,
  type SpaceSnapshot,
} from "@t3tools/contracts";
import { Effect } from "effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { createSpaceMoves } from "./spaceMoves";
import { createSpaceAtoms } from "./spaces";

const LOCAL = EnvironmentId.make("local");
const REMOTE = EnvironmentId.make("remote");
const PROJECT = ProjectId.make("project");
const THREAD = ThreadId.make("thread");
const PERSONAL = SpaceId.make("personal");
const WORK = SpaceId.make("work");
const WORK_REF = { environmentId: LOCAL, spaceId: WORK };

function snapshot(names: ReadonlyArray<readonly [SpaceId, string]>): SpaceSnapshot {
  return {
    spaces: names.map(([id, name], sortKey) => ({
      id,
      name,
      sortKey,
      createdAt: "2026-12-22T00:00:00.000Z",
      updatedAt: "2026-12-22T00:00:00.000Z",
    })),
    defaultSpaceId: names[0]![0],
    projects: [],
    threads: [],
  };
}

function setup(assign: () => Effect.Effect<unknown, unknown>) {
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
  registry.set(
    spacesLive(LOCAL),
    AsyncResult.success(
      snapshot([
        [PERSONAL, "Personal"],
        [WORK, "Work"],
      ]),
    ),
  );
  registry.set(spacesLive(REMOTE), AsyncResult.success(snapshot([[PERSONAL, "Personal"]])));
  const state = () => registry.get(spaces.spaceStateAtom(JSON.stringify(WORK_REF)));
  const created: string[] = [];
  const moves = createSpaceMoves({
    commands: {
      createSpace: {
        label: "create",
        run: (_registry, input) =>
          Effect.sync(() => {
            created.push(input.input.name);
            return { id: SpaceId.make("created") };
          }),
      },
      assignSpaceProjects: { label: "assign projects", run: assign },
      assignSpaceThreads: { label: "assign threads", run: assign },
    },
    snapshotsAtom: spaces.spaceSnapshotsAtom,
    markPending: spaces.markPendingSpaceAssignment,
    clearPending: spaces.clearPendingSpaceAssignment,
    currentSpace: () => state().current,
  });
  return { registry, spaces, moves, state, created };
}

const pendingSize = (t: ReturnType<typeof setup>) => {
  const pending = t.registry.get(t.spaces.pendingSpaceAssignmentsAtom);
  return pending.projects.size + pending.threads.size;
};

describe("new items join the current workspace", () => {
  it("a new project stays visible in the current workspace while its assignment is in flight", () => {
    const t = setup(() => Effect.never);
    void t.moves.assignNewProjectToCurrentSpace(t.registry, {
      environmentId: LOCAL,
      projectId: PROJECT,
    });
    expect(t.state().visibility.isProjectVisible(LOCAL, PROJECT)).toBe(true);
  });

  it("a failed assignment clears the pending mark", async () => {
    const t = setup(() => Effect.fail("boom"));
    const done = t.moves.assignNewProjectToCurrentSpace(t.registry, {
      environmentId: LOCAL,
      projectId: PROJECT,
    });
    expect(pendingSize(t)).toBe(1);
    await done;
    expect(pendingSize(t)).toBe(0);
    expect(t.state().visibility.isProjectVisible(LOCAL, PROJECT)).toBe(false);
  });

  it("a new project creates the current workspace in an environment that lacks it", async () => {
    const t = setup(() => Effect.void);
    const done = t.moves.assignNewProjectToCurrentSpace(t.registry, {
      environmentId: REMOTE,
      projectId: PROJECT,
    });
    expect(pendingSize(t)).toBe(1);
    await done;
    expect(t.created).toEqual(["Work"]);
    // A success is left for the snapshot prune; clearing it would flash the default workspace.
    expect(pendingSize(t)).toBe(1);
  });

  it("a scratch chat is marked before its send and unmarked on cancel", () => {
    const t = setup(() => Effect.never);
    const assignment = t.moves.assignNewScratchThreadToCurrentSpace(t.registry, {
      environmentId: LOCAL,
      threadId: THREAD,
    });
    expect(pendingSize(t)).toBe(1);
    assignment.cancel();
    expect(pendingSize(t)).toBe(0);
  });

  it("a scratch chat's failed assignment clears its mark after commit", async () => {
    const t = setup(() => Effect.fail("boom"));
    const assignment = t.moves.assignNewScratchThreadToCurrentSpace(t.registry, {
      environmentId: LOCAL,
      threadId: THREAD,
    });
    await assignment.commit();
    expect(pendingSize(t)).toBe(0);
  });
});
