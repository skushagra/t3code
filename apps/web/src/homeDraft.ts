import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { SpaceVisibility } from "@t3tools/client-runtime/state/spaces";
import type { EnvironmentId } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";

import { hasPendingKeys } from "./components/chat/pendingKeys";
import { sortScopedProjectsForSidebar } from "./components/Sidebar.logic";
import { composerDraftHasUserContent, useComposerDraftStore } from "./composerDraftStore";
import { getClientSettings } from "./hooks/useSettings";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { readProjects, readThreadShell, readVisibleThreadShells } from "./state/entities";
import { readEnvironment, readPrimaryEnvironmentId } from "./state/environments";
import { environmentSummaries } from "./state/presentation";
import { readSpaceState } from "./state/spaces";
import { resolveThreadRouteTarget } from "./threadRoutes";

/** The project whose draft the home page opens. */
export function pickHomeProject(input: {
  projects: ReadonlyArray<EnvironmentProject>;
  threads: ReadonlyArray<EnvironmentThreadShell>;
  connectedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  primary: {
    readonly environmentId: EnvironmentId;
    readonly connection: { readonly phase: string };
  } | null;
  visibility?: SpaceVisibility;
  /** False while the stored workspace is still loading; picking now could choose another one. */
  spacesSettled?: boolean;
}): EnvironmentProject | null {
  if (input.spacesSettled === false) return null;
  // Strict: an empty workspace has no home project, rather than borrowing another one's.
  const { visibility } = input;
  const projects = visibility?.active
    ? input.projects.filter((project) =>
        visibility.isProjectVisible(project.environmentId, project.id),
      )
    : input.projects;
  const recentProjects = sortScopedProjectsForSidebar(
    projects.filter((project) => project.archivedAt == null),
    input.threads,
    "updated_at",
  );
  const phase = input.primary?.connection.phase ?? "available";
  const starting = phase === "available" || phase === "connecting";
  // Keep the primary's cached projects usable while it connects. If every
  // machine is offline, preserve the existing recency order.
  const availableProject = recentProjects.find(
    (project) =>
      input.connectedEnvironmentIds.includes(project.environmentId) ||
      (starting && project.environmentId === input.primary?.environmentId),
  );
  return availableProject ?? recentProjects[0] ?? null;
}

/** Whether the open page is the empty draft that the home page would open. */
export function isHomeDraftOpen(router: AnyRouter): boolean {
  const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  if (target?.kind !== "draft") return false;
  const primaryId = readPrimaryEnvironmentId();
  const { visibility, spacesSettled } = readSpaceState(appAtomRegistry);
  const project = pickHomeProject({
    projects: readProjects(),
    threads: readVisibleThreadShells(),
    connectedEnvironmentIds: appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom),
    primary: primaryId === null ? null : readEnvironment(primaryId),
    visibility,
    spacesSettled,
  });
  if (project === null) return false;
  const { getComposerDraft, getDraftSessionByLogicalProjectKey } = useComposerDraftStore.getState();
  const draft = getDraftSessionByLogicalProjectKey(
    deriveLogicalProjectKeyFromSettings(
      project,
      selectProjectGroupingSettings(getClientSettings()),
    ),
  );
  return (
    draft?.draftId === target.draftId &&
    // Grouped checkouts share a draft, and home moves it to the project it picked.
    draft.environmentId === project.environmentId &&
    draft.projectId === project.id &&
    draft.promotedTo == null &&
    readThreadShell(scopeThreadRef(draft.environmentId, draft.threadId)) === null &&
    !hasPendingKeys(target.draftId) &&
    !composerDraftHasUserContent(getComposerDraft(target.draftId))
  );
}
