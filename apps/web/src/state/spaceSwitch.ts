import {
  isShownChatHiddenIn,
  type ShownChat,
  type SpaceRef,
} from "@t3tools/client-runtime/state/spaces";
import type { AnyRouter } from "@tanstack/react-router";
import type { AtomRegistry } from "effect/reactivity";

import { useComposerDraftStore } from "../composerDraftStore";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { useUiStateStore } from "../uiStateStore";
import { readThreadShell } from "./entities";
import { readSpaceState } from "./spaces";

function readShownChat(router: AnyRouter): ShownChat | null {
  const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  if (target?.kind === "server") {
    const thread = readThreadShell(target.threadRef);
    return thread === null ? null : { kind: "thread", thread };
  }
  if (target?.kind === "draft") {
    const draft = useComposerDraftStore.getState().getDraftSession(target.draftId);
    return draft === null
      ? null
      : { kind: "project", environmentId: draft.environmentId, projectId: draft.projectId };
  }
  return null;
}

/**
 * Every workspace switch goes through here. A chat left open from the previous workspace would
 * sit in the main pane and later pull the user back, so it is replaced by the home route.
 */
export function switchSpace(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
  ref: SpaceRef,
  fromKey: string | null,
  toKey: string,
): void {
  useUiStateStore.getState().switchSpace(ref, fromKey, toKey);
  if (isShownChatHiddenIn(readSpaceState(registry).visibility, toKey, readShownChat(router))) {
    void router.navigate({ to: "/", replace: true });
  }
}

/** No-op when `key` is unknown or already current. */
export function switchToSpaceKey(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
  key: string,
): void {
  const { switcherSpaces, current } = readSpaceState(registry);
  const target = switcherSpaces.find((space) => space.key === key);
  // Refs list the primary environment first.
  const ref = target?.refs[0];
  if (!target || !ref || target.key === current?.key) return;
  switchSpace(registry, router, ref, current?.key ?? null, target.key);
}
