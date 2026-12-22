import {
  EnvironmentId,
  ProjectId,
  SpaceId,
  ThreadId,
  type Space,
  type SpaceSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildSpaceVisibility,
  countBlockedBySpace,
  cycleSpaceKey,
  filterGroupsToSpace,
  isShownChatHiddenIn,
  listSwitcherSpaces,
  planProjectSpaceMove,
  planSpaceDelete,
  resolveCurrentSpace,
  scratchChatMoveTargets,
  withoutRecordedAssignments,
  type PendingSpaceAssignments,
  type SpaceSnapshots,
  type SpaceThreadInput,
} from "./spaces.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");

function space(id: string, name: string, sortKey: number): Space {
  return {
    id: SpaceId.make(id),
    name,
    sortKey,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  } as Space;
}

function snapshot(
  spaces: Space[],
  projects: Array<[string, string]> = [],
  threads: Array<[string, string]> = [],
  defaultSpaceId = spaces[0]!.id,
): SpaceSnapshot {
  return {
    spaces,
    defaultSpaceId,
    projects: projects.map(([p, s]) => ({
      projectId: ProjectId.make(p),
      spaceId: SpaceId.make(s),
    })),
    threads: threads.map(([t, s]) => ({ threadId: ThreadId.make(t), spaceId: SpaceId.make(s) })),
  };
}

function thread(id: string, projectId: string, root?: string): SpaceThreadInput {
  return {
    environmentId: envA,
    id: ThreadId.make(id),
    projectId: ProjectId.make(projectId),
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make(root ?? id),
    },
  } as SpaceThreadInput;
}

const personal = space("space:personal", "Personal", 0);
const work = space("space:work", "Work", 1);

function currentOf(snapshots: SpaceSnapshots, name: string) {
  const found = listSwitcherSpaces(snapshots, envA).find((s) => s.key === name);
  if (!found) throw new Error("missing");
  return found;
}

describe("space visibility", () => {
  it("an unassigned project stays in the default workspace when another is ordered first", () => {
    const reordered = { ...work, sortKey: 0 };
    const snapshots: SpaceSnapshots = new Map([
      [envA, snapshot([reordered, { ...personal, sortKey: 1 }], [], [], personal.id)],
    ]);
    const p1 = ProjectId.make("p1");
    const inPersonal = buildSpaceVisibility({
      snapshots,
      current: currentOf(snapshots, "personal"),
      scratchProjectKeys: new Set(),
    });
    expect(inPersonal.isProjectVisible(envA, p1)).toBe(true);
    const inWork = buildSpaceVisibility({
      snapshots,
      current: currentOf(snapshots, "work"),
      scratchProjectKeys: new Set(),
    });
    expect(inWork.isProjectVisible(envA, p1)).toBe(false);
  });

  it("a scratch chat's subagent follows its root chat's space", () => {
    const snapshots: SpaceSnapshots = new Map([
      [envA, snapshot([personal, work], [], [["root", "space:work"]])],
    ]);
    const v = buildSpaceVisibility({
      snapshots,
      current: currentOf(snapshots, "work"),
      scratchProjectKeys: new Set([`${envA}:scratch`]),
    });
    expect(v.isThreadVisible(thread("child", "scratch", "root"))).toBe(true);
    expect(v.isThreadVisible(thread("other", "scratch"))).toBe(false);
    const spaces = listSwitcherSpaces(snapshots, envA);
    expect(scratchChatMoveTargets(spaces, v, thread("child", "scratch", "root"))).toEqual([
      spaces[0],
    ]);
    expect(scratchChatMoveTargets(spaces, v, thread("t", "p"))).toEqual([]);
  });

  it("only a space that is the default or has a chat placed in it holds chats without a project", () => {
    const snapshots: SpaceSnapshots = new Map([[envA, snapshot([personal, work])]]);
    const holds = (name: string, pending?: PendingSpaceAssignments) =>
      buildSpaceVisibility({
        snapshots,
        current: currentOf(snapshots, name),
        scratchProjectKeys: new Set([`${envA}:scratch`]),
        ...(pending === undefined ? {} : { pending }),
      }).holdsScratchChats(envA);
    expect(holds("personal")).toBe(true);
    expect(holds("work")).toBe(false);
    expect(holds("work", { projects: new Map(), threads: new Map([[`${envA}:t1`, "work"]]) })).toBe(
      true,
    );
  });

  it("an environment without a snapshot shows everything", () => {
    const snapshots: SpaceSnapshots = new Map([[envA, snapshot([personal, work])]]);
    const v = buildSpaceVisibility({
      snapshots,
      current: currentOf(snapshots, "work"),
      scratchProjectKeys: new Set(),
    });
    expect(v.isProjectVisible(envB, ProjectId.make("p"))).toBe(true);
    expect(v.projectSpaceKey(envB, ProjectId.make("p"))).toBeNull();
  });

  it("a pending assignment keeps a new project visible before the server records it", () => {
    const snapshots: SpaceSnapshots = new Map([[envA, snapshot([personal, work])]]);
    const p2 = ProjectId.make("p2");
    const v = buildSpaceVisibility({
      snapshots,
      current: currentOf(snapshots, "work"),
      scratchProjectKeys: new Set(),
      pending: { projects: new Map([[`${envA}:${p2}`, "work"]]), threads: new Map() },
    });
    expect(v.isProjectVisible(envA, p2)).toBe(true);
  });

  it("shows everything when no space is selected", () => {
    const v = buildSpaceVisibility({
      snapshots: new Map(),
      current: null,
      scratchProjectKeys: new Set(),
    });
    expect(v.active).toBe(false);
    expect(v.isThreadVisible(thread("t", "p"))).toBe(true);
  });
});

describe("switcher spaces", () => {
  it("spaces in two environments with the same name merge into one switcher entry", () => {
    const snapshots: SpaceSnapshots = new Map([
      [envA, snapshot([personal, work])],
      [envB, snapshot([space("space:b-work", "work", 0)])],
    ]);
    const spaces = listSwitcherSpaces(snapshots, envA);
    expect(spaces.map((s) => s.key)).toEqual(["personal", "work"]);
    expect(spaces[1]?.refs.length).toBe(2);
  });

  it("a stored current space that was deleted falls back to the first space", () => {
    const snapshots: SpaceSnapshots = new Map([[envA, snapshot([personal, work])]]);
    const spaces = listSwitcherSpaces(snapshots, envA);
    expect(
      resolveCurrentSpace(spaces, { environmentId: envA, spaceId: SpaceId.make("space:gone") })
        ?.key,
    ).toBe("personal");
    expect(resolveCurrentSpace([], null)).toBeNull();
  });
});

describe("countBlockedBySpace", () => {
  it("counts listed chats blocked on an approval or question per space, including subagent approvals", () => {
    const snapshots: SpaceSnapshots = new Map([
      [envA, snapshot([personal, work], [["p1", "space:work"]])],
    ]);
    const v = buildSpaceVisibility({
      snapshots,
      current: currentOf(snapshots, "personal"),
      scratchProjectKeys: new Set(),
    });
    const t1 = { ...thread("t1", "p1"), hasPendingApprovals: true };
    const t2 = { ...thread("t2", "p1"), pendingSubagentRequest: "approval" as const };
    const t3 = { ...thread("t3", "p1"), runtime: { status: "completed" } };
    // The subagent's own row and an archived chat are not in any list.
    const child = thread("t2-child", "p1", "t2");
    const subagent = {
      ...child,
      lineage: { ...child.lineage, relationshipToParent: "subagent" },
      hasPendingApprovals: true,
    };
    const archived = { ...thread("t4", "p1"), hasPendingApprovals: true, archivedAt: "2026-01-02" };
    const counts = countBlockedBySpace([t1, t2, t3, subagent, archived] as never, v);
    expect(counts).toEqual(new Map([["work", 2]]));
  });
});

describe("planProjectSpaceMove", () => {
  it("moving a project group assigns each member in its own environment's same-named space", () => {
    const snapshots: SpaceSnapshots = new Map([
      [envA, snapshot([personal, work])],
      [envB, snapshot([space("space:b-personal", "Personal", 0)])],
    ]);
    const pA = ProjectId.make("pA");
    const pB = ProjectId.make("pB");
    expect(
      planProjectSpaceMove({
        members: [
          { environmentId: envA, projectId: pA },
          { environmentId: envB, projectId: pB },
        ],
        targetName: " WORK ",
        snapshots,
      }),
    ).toEqual({
      assignments: [{ environmentId: envA, spaceId: "space:work", projectIds: [pA] }],
      missingEnvironmentIds: [envB],
    });
  });
});

describe("planSpaceDelete", () => {
  it("deleting a workspace moves into the same-named target per environment and skips the others", () => {
    const snapshots: SpaceSnapshots = new Map([
      [envA, snapshot([personal, work])],
      [envB, snapshot([space("space:b-work", "Work", 0)])],
    ]);
    expect(planSpaceDelete(currentOf(snapshots, "work"), currentOf(snapshots, "personal"))).toEqual(
      {
        deletes: [{ environmentId: envA, spaceId: "space:work", moveToSpaceId: "space:personal" }],
        missingEnvironmentIds: [envB],
      },
    );
  });
});

describe("withoutRecordedAssignments", () => {
  const pendingOf = (projects: Array<[string, string]>, threads: Array<[string, string]> = []) => ({
    projects: new Map(projects),
    threads: new Map(threads),
  });

  it("keeps a mark until the snapshot records it, then drops it", () => {
    const pending = pendingOf([[`${envA}:p1`, "work"]]);
    const unrecorded: SpaceSnapshots = new Map([[envA, snapshot([personal, work])]]);
    expect(withoutRecordedAssignments(pending, unrecorded)).toBe(pending);
    const recorded: SpaceSnapshots = new Map([
      [envA, snapshot([personal, work], [["p1", "space:work"]], [])],
    ]);
    expect(withoutRecordedAssignments(pending, recorded).projects.size).toBe(0);
  });

  it("a move into the default is recorded once the item's row is gone", () => {
    const pending = pendingOf([[`${envA}:p1`, "personal"]]);
    const moving: SpaceSnapshots = new Map([
      [envA, snapshot([personal, work], [["p1", "space:work"]], [])],
    ]);
    expect(withoutRecordedAssignments(pending, moving)).toBe(pending);
    const moved: SpaceSnapshots = new Map([[envA, snapshot([personal, work])]]);
    expect(withoutRecordedAssignments(pending, moved).projects.size).toBe(0);
  });

  it("drops a mark whose name no longer names a space in its environment", () => {
    const pending = pendingOf([[`${envA}:p1`, "gone"]], [[`${envA}:t1`, "gone"]]);
    const snapshots: SpaceSnapshots = new Map([[envA, snapshot([personal, work])]]);
    const next = withoutRecordedAssignments(pending, snapshots);
    expect(next.projects.size).toBe(0);
    expect(next.threads.size).toBe(0);
  });

  it("keeps a mark of a space still being created when asked to", () => {
    const pending = pendingOf([[`${envA}:p1`, "gone"]]);
    const snapshots: SpaceSnapshots = new Map([[envA, snapshot([personal, work])]]);
    expect(withoutRecordedAssignments(pending, snapshots, { dropUnnamed: false })).toBe(pending);
  });

  it("keeps marks of environments without a snapshot", () => {
    const pending = pendingOf([[`${envB}:p1`, "gone"]]);
    const snapshots: SpaceSnapshots = new Map([[envA, snapshot([personal])]]);
    expect(withoutRecordedAssignments(pending, snapshots)).toBe(pending);
  });
});

describe("filterGroupsToSpace", () => {
  const visibility = buildSpaceVisibility({
    snapshots: new Map([
      [
        envA,
        snapshot(
          [personal, work],
          [
            ["p-personal", personal.id],
            ["p-work", work.id],
          ],
        ),
      ],
    ]),
    current: currentOf(new Map([[envA, snapshot([personal, work])]]), "personal"),
    scratchProjectKeys: new Set(),
  });
  const ref = (projectId: string) => ({
    environmentId: envA,
    projectId: ProjectId.make(projectId),
  });

  it("keeps a group with any visible member, keeps scratch, drops a fully hidden group", () => {
    const mixed = { memberProjectRefs: [ref("p-work"), ref("p-personal")] };
    const hidden = { memberProjectRefs: [ref("p-work")] };
    const scratch = { isScratch: true, memberProjectRefs: [] };
    expect(filterGroupsToSpace([mixed, hidden, scratch], visibility)).toEqual([mixed, scratch]);
  });
});

describe("cycleSpaceKey", () => {
  const keys = ["a", "b", "c"];
  it("wraps in both directions", () => {
    expect(cycleSpaceKey(keys, "c", 1)).toBe("a");
    expect(cycleSpaceKey(keys, "a", -1)).toBe("c");
    expect(cycleSpaceKey(keys, "a", 1)).toBe("b");
  });
  it("enters the list when the current space is unknown", () => {
    expect(cycleSpaceKey(keys, null, 1)).toBe("a");
    expect(cycleSpaceKey(keys, "gone", -1)).toBe("c");
  });
  it("has nowhere to go with one or no space", () => {
    expect(cycleSpaceKey(["a"], "a", 1)).toBeNull();
    expect(cycleSpaceKey([], null, 1)).toBeNull();
  });
});

describe("isShownChatHiddenIn", () => {
  const snapshots: SpaceSnapshots = new Map([
    [envA, snapshot([personal, work], [["p-work", "space:work"]], [])],
  ]);
  const visibility = buildSpaceVisibility({
    snapshots,
    current: currentOf(snapshots, "personal"),
    scratchProjectKeys: new Set([`${envA}:scratch`]),
  });
  const chat = (projectId: string) => ({
    kind: "thread" as const,
    thread: thread("t1", projectId),
  });

  it("is hidden only when the chat belongs to another space", () => {
    expect(isShownChatHiddenIn(visibility, "work", chat("p-personal"))).toBe(true);
    expect(isShownChatHiddenIn(visibility, "work", chat("p-work"))).toBe(false);
    expect(isShownChatHiddenIn(visibility, "work", null)).toBe(false);
  });

  it("judges a draft by its project, and a space not yet listed hides every chat", () => {
    const draft = (projectId: string) => ({
      kind: "draft" as const,
      environmentId: envA,
      projectId: ProjectId.make(projectId),
    });
    expect(isShownChatHiddenIn(visibility, "work", draft("p-personal"))).toBe(true);
    expect(isShownChatHiddenIn(visibility, "work", draft("p-work"))).toBe(false);
    expect(isShownChatHiddenIn(visibility, "brand-new", chat("p-work"))).toBe(true);
    // A draft without a project goes to whichever space is current when it is sent.
    expect(isShownChatHiddenIn(visibility, "work", draft("scratch"))).toBe(false);
    expect(isShownChatHiddenIn(visibility, "work", chat("scratch"))).toBe(true);
  });
});
