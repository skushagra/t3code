import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  runAtomCommand,
  type AtomCommand,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  planProjectSpaceMove,
  type SpaceRef,
  type SpaceSnapshots,
  type SpaceThreadInput,
  type SwitcherSpace,
} from "@t3tools/client-runtime/state/spaces";
import {
  spaceNameKey,
  type EnvironmentId,
  type ProjectId,
  type ScopedProjectRef,
  type ScopedThreadRef,
  type SpaceId,
  type ThreadId,
} from "@t3tools/contracts";
import { getMessages, msg } from "gt-react";
import type { Atom, AtomRegistry } from "effect/reactivity";

import { toastManager } from "../components/ui/toast";
import { serverEnvironment } from "./server";
import {
  clearPendingSpaceAssignment,
  markPendingSpaceAssignment,
  readSpaceState,
  spaceSnapshotsAtom,
} from "./spaces";

type PendingKind = "project" | "thread";

interface SpaceMoveDeps {
  readonly commands: {
    readonly createSpace: AtomCommand<
      { readonly environmentId: EnvironmentId; readonly input: { readonly name: string } },
      { readonly id: SpaceId },
      unknown
    >;
    readonly assignSpaceProjects: AtomCommand<
      {
        readonly environmentId: EnvironmentId;
        readonly input: { readonly spaceId: SpaceId; readonly projectIds: readonly ProjectId[] };
      },
      unknown,
      unknown
    >;
    readonly assignSpaceThreads: AtomCommand<
      {
        readonly environmentId: EnvironmentId;
        readonly input: { readonly spaceId: SpaceId; readonly threadIds: readonly ThreadId[] };
      },
      unknown,
      unknown
    >;
  };
  readonly snapshotsAtom: Atom.Atom<SpaceSnapshots>;
  readonly markPending: (
    registry: AtomRegistry.AtomRegistry,
    kind: PendingKind,
    key: string,
    nameKey: string,
  ) => void;
  readonly clearPending: (
    registry: AtomRegistry.AtomRegistry,
    kind: PendingKind,
    key: string,
    expectedNameKey: string,
  ) => void;
  readonly currentSpace: (registry: AtomRegistry.AtomRegistry) => SwitcherSpace | null;
}

async function reportFirstFailure(
  results: readonly AtomCommandResult<unknown, unknown>[],
  kind: "move" | "add" = "move",
) {
  const failed = results.find(
    (result) => result._tag === "Failure" && !isAtomCommandInterrupted(result),
  );
  if (failed?._tag !== "Failure") return;
  const m = await getMessages();
  toastManager.add({
    type: "error",
    title:
      kind === "add" ? m(msg("Could not add to workspace")) : m(msg("Could not move to workspace")),
    description: atomCommandFailureMessage(failed, m),
  });
}

export function createSpaceMoves(deps: SpaceMoveDeps) {
  const { commands } = deps;

  /**
   * Moves every checkout of a project into the workspace named `targetName`, creating that
   * workspace first in any environment that lacks it.
   */
  async function moveProjectGroupToSpace(
    registry: AtomRegistry.AtomRegistry,
    members: readonly ScopedProjectRef[],
    targetName: string,
    failureKind: "move" | "add" = "move",
  ): Promise<void> {
    const { assignments, missingEnvironmentIds } = planProjectSpaceMove({
      members,
      targetName,
      snapshots: registry.get(deps.snapshotsAtom),
    });
    // Marked before any RPC so the project leaves the old workspace at once; a success is pruned
    // once the snapshot records it.
    const nameKey = spaceNameKey(targetName);
    const markKey = (member: ScopedProjectRef) => `${member.environmentId}:${member.projectId}`;
    for (const member of members) {
      deps.markPending(registry, "project", markKey(member), nameKey);
    }
    const clearEnvironmentMarks = (environmentId: ScopedProjectRef["environmentId"]) => {
      for (const member of members) {
        if (member.environmentId === environmentId) {
          deps.clearPending(registry, "project", markKey(member), nameKey);
        }
      }
    };
    const created = await Promise.all(
      missingEnvironmentIds.map((environmentId) =>
        runAtomCommand(
          registry,
          commands.createSpace,
          { environmentId, input: { name: targetName } },
          { label: "space create" },
        ),
      ),
    );
    const toAssign = [...assignments];
    created.forEach((result, index) => {
      const environmentId = missingEnvironmentIds[index]!;
      if (result._tag !== "Success") {
        clearEnvironmentMarks(environmentId);
        return;
      }
      toAssign.push({
        environmentId,
        spaceId: result.value.id,
        projectIds: members
          .filter((member) => member.environmentId === environmentId)
          .map((member) => member.projectId),
      });
    });
    const assigned = await Promise.all(
      toAssign.map(({ environmentId, spaceId, projectIds }) =>
        runAtomCommand(
          registry,
          commands.assignSpaceProjects,
          { environmentId, input: { spaceId, projectIds } },
          { label: "space assign projects" },
        ),
      ),
    );
    assigned.forEach((result, index) => {
      if (result._tag === "Failure") clearEnvironmentMarks(toAssign[index]!.environmentId);
    });
    await reportFirstFailure([...created, ...assigned], failureKind);
  }

  /** A scratch chat's workspace belongs to its whole lineage, so the root thread is assigned. */
  async function moveScratchThreadToSpace(
    registry: AtomRegistry.AtomRegistry,
    thread: SpaceThreadInput,
    target: SpaceRef,
  ): Promise<void> {
    const rootThreadId = thread.lineage.rootThreadId ?? thread.id;
    const markKey = `${target.environmentId}:${rootThreadId}`;
    const targetName = registry
      .get(deps.snapshotsAtom)
      .get(target.environmentId)
      ?.spaces.find((space) => space.id === target.spaceId)?.name;
    const nameKey = targetName === undefined ? null : spaceNameKey(targetName);
    if (nameKey !== null) deps.markPending(registry, "thread", markKey, nameKey);
    const result = await runAtomCommand(
      registry,
      commands.assignSpaceThreads,
      {
        environmentId: target.environmentId,
        input: { spaceId: target.spaceId, threadIds: [rootThreadId] },
      },
      { label: "space assign threads" },
    );
    if (result._tag === "Failure" && nameKey !== null) {
      deps.clearPending(registry, "thread", markKey, nameKey);
    }
    await reportFirstFailure([result]);
  }

  /** A project made in an environment with no spaces loaded stays unfiltered, so it is skipped. */
  function assignNewProjectToCurrentSpace(
    registry: AtomRegistry.AtomRegistry,
    ref: ScopedProjectRef,
  ): Promise<void> {
    const current = deps.currentSpace(registry);
    if (current === null || !registry.get(deps.snapshotsAtom).has(ref.environmentId)) {
      return Promise.resolve();
    }
    return moveProjectGroupToSpace(registry, [ref], current.name, "add");
  }

  /**
   * Marks the chat before its send, so it never shows up unassigned and resolves to the default
   * workspace. `commit` runs once the turn started; `cancel` when the send failed.
   */
  function assignNewScratchThreadToCurrentSpace(
    registry: AtomRegistry.AtomRegistry,
    threadRef: ScopedThreadRef,
  ): { commit(): Promise<void>; cancel(): void } {
    const current = deps.currentSpace(registry);
    const { environmentId, threadId } = threadRef;
    if (current === null || !registry.get(deps.snapshotsAtom).has(environmentId)) {
      return { commit: () => Promise.resolve(), cancel: () => {} };
    }
    const markKey = `${environmentId}:${threadId}`;
    deps.markPending(registry, "thread", markKey, current.key);
    const clear = () => deps.clearPending(registry, "thread", markKey, current.key);
    return {
      cancel: clear,
      commit: async () => {
        const existing = registry
          .get(deps.snapshotsAtom)
          .get(environmentId)
          ?.spaces.find((space) => spaceNameKey(space.name) === current.key);
        let spaceId = existing?.id;
        if (spaceId === undefined) {
          const created = await runAtomCommand(
            registry,
            commands.createSpace,
            { environmentId, input: { name: current.name } },
            { label: "space create" },
          );
          if (created._tag !== "Success") {
            clear();
            await reportFirstFailure([created], "add");
            return;
          }
          spaceId = created.value.id;
        }
        const assigned = await runAtomCommand(
          registry,
          commands.assignSpaceThreads,
          { environmentId, input: { spaceId, threadIds: [threadId] } },
          { label: "space assign threads" },
        );
        if (assigned._tag === "Failure") clear();
        await reportFirstFailure([assigned], "add");
      },
    };
  }

  return {
    moveProjectGroupToSpace,
    moveScratchThreadToSpace,
    assignNewProjectToCurrentSpace,
    assignNewScratchThreadToCurrentSpace,
  };
}

export const {
  moveProjectGroupToSpace,
  moveScratchThreadToSpace,
  assignNewProjectToCurrentSpace,
  assignNewScratchThreadToCurrentSpace,
} = createSpaceMoves({
  commands: serverEnvironment,
  snapshotsAtom: spaceSnapshotsAtom,
  markPending: markPendingSpaceAssignment,
  clearPending: clearPendingSpaceAssignment,
  currentSpace: (registry) => readSpaceState(registry).current,
});
