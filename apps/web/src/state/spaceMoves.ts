import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  runAtomCommand,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  planProjectSpaceMove,
  spaceNameKey,
  type SpaceRef,
  type SpaceThreadInput,
} from "@t3tools/client-runtime/state/spaces";
import type { ScopedProjectRef } from "@t3tools/contracts";
import { getMessages, msg } from "gt-react";
import type { AtomRegistry } from "effect/reactivity";

import { toastManager } from "../components/ui/toast";
import { serverEnvironment } from "./server";
import {
  clearPendingSpaceAssignment,
  markPendingSpaceAssignment,
  spaceSnapshotsAtom,
} from "./spaces";

async function reportFirstFailure(results: readonly AtomCommandResult<unknown, unknown>[]) {
  const failed = results.find(
    (result) => result._tag === "Failure" && !isAtomCommandInterrupted(result),
  );
  if (failed?._tag !== "Failure") return;
  const m = await getMessages();
  toastManager.add({
    type: "error",
    title: m(msg("Could not move to workspace")),
    description: atomCommandFailureMessage(failed, m),
  });
}

/**
 * Moves every checkout of a project into the workspace named `targetName`, creating that
 * workspace first in any environment that lacks it.
 */
export async function moveProjectGroupToSpace(
  registry: AtomRegistry.AtomRegistry,
  members: readonly ScopedProjectRef[],
  targetName: string,
): Promise<void> {
  const { assignments, missingEnvironmentIds } = planProjectSpaceMove({
    members,
    targetName,
    snapshots: registry.get(spaceSnapshotsAtom),
  });
  // Marked before any RPC so the project leaves the old workspace at once; a success is pruned
  // once the snapshot records it.
  const nameKey = spaceNameKey(targetName);
  const markKey = (member: ScopedProjectRef) => `${member.environmentId}:${member.projectId}`;
  for (const member of members) {
    markPendingSpaceAssignment(registry, "project", markKey(member), nameKey);
  }
  const clearEnvironmentMarks = (environmentId: ScopedProjectRef["environmentId"]) => {
    for (const member of members) {
      if (member.environmentId === environmentId) {
        clearPendingSpaceAssignment(registry, "project", markKey(member));
      }
    }
  };
  const created = await Promise.all(
    missingEnvironmentIds.map((environmentId) =>
      runAtomCommand(
        registry,
        serverEnvironment.createSpace,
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
        serverEnvironment.assignSpaceProjects,
        { environmentId, input: { spaceId, projectIds } },
        { label: "space assign projects" },
      ),
    ),
  );
  assigned.forEach((result, index) => {
    if (result._tag === "Failure") clearEnvironmentMarks(toAssign[index]!.environmentId);
  });
  await reportFirstFailure([...created, ...assigned]);
}

/** A scratch chat's workspace belongs to its whole lineage, so the root thread is assigned. */
export async function moveScratchThreadToSpace(
  registry: AtomRegistry.AtomRegistry,
  thread: SpaceThreadInput,
  target: SpaceRef,
): Promise<void> {
  const rootThreadId = thread.lineage.rootThreadId ?? thread.id;
  const markKey = `${target.environmentId}:${rootThreadId}`;
  const targetName = registry
    .get(spaceSnapshotsAtom)
    .get(target.environmentId)
    ?.spaces.find((space) => space.id === target.spaceId)?.name;
  if (targetName !== undefined) {
    markPendingSpaceAssignment(registry, "thread", markKey, spaceNameKey(targetName));
  }
  const result = await runAtomCommand(
    registry,
    serverEnvironment.assignSpaceThreads,
    {
      environmentId: target.environmentId,
      input: { spaceId: target.spaceId, threadIds: [rootThreadId] },
    },
    { label: "space assign threads" },
  );
  if (result._tag === "Failure") clearPendingSpaceAssignment(registry, "thread", markKey);
  await reportFirstFailure([result]);
}
