import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  runAtomCommand,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  planProjectSpaceMove,
  type SpaceRef,
  type SpaceThreadInput,
} from "@t3tools/client-runtime/state/spaces";
import type { ScopedProjectRef } from "@t3tools/contracts";
import { getMessages, msg } from "gt-react";
import type { AtomRegistry } from "effect/reactivity";

import { toastManager } from "../components/ui/toast";
import { serverEnvironment } from "./server";
import { spaceSnapshotsAtom } from "./spaces";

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
    if (result._tag !== "Success") return;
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
  await reportFirstFailure([...created, ...assigned]);
}

/** A scratch chat's workspace belongs to its whole lineage, so the root thread is assigned. */
export async function moveScratchThreadToSpace(
  registry: AtomRegistry.AtomRegistry,
  thread: SpaceThreadInput,
  target: SpaceRef,
): Promise<void> {
  const result = await runAtomCommand(
    registry,
    serverEnvironment.assignSpaceThreads,
    {
      environmentId: target.environmentId,
      input: { spaceId: target.spaceId, threadIds: [thread.lineage.rootThreadId ?? thread.id] },
    },
    { label: "space assign threads" },
  );
  await reportFirstFailure([result]);
}
