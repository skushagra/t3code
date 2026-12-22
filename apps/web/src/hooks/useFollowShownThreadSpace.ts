import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useEffect } from "react";

import { useQuietThreadShellSelector } from "../state/entities";
import { useSpaceState } from "../state/spaces";
import { useUiStateStore } from "../uiStateStore";
import { useShownThreadRouteTarget } from "./useShownThreadRouteTarget";
import { useStableCallback } from "./useStableCallback";

/** Showing a chat from another space, or moving the shown chat to one, switches to that space. */
export function useFollowShownThreadSpace(): void {
  const { shownTarget } = useShownThreadRouteTarget();
  const threadRef = shownTarget?.kind === "server" ? shownTarget.threadRef : null;
  const { switcherSpaces, current, visibility } = useSpaceState();
  const shownSpaceKey = useQuietThreadShellSelector(threadRef, (shell) =>
    shell === null || !visibility.active ? null : visibility.threadSpaceKey(shell),
  );
  const shownThreadKey = threadRef === null ? null : scopedThreadKey(threadRef);
  const follow = useStableCallback((spaceKey: string) => {
    if (spaceKey === current?.key) return;
    const target = switcherSpaces.find((space) => space.key === spaceKey);
    const ref =
      target?.refs.find((candidate) => candidate.environmentId === threadRef?.environmentId) ??
      target?.refs[0];
    if (!target || !ref) return;
    // StrictMode runs the effect twice on one stale render; a second switch would overwrite the
    // sidebar filter the first one saved.
    const live = useUiStateStore.getState().currentSpace;
    if (
      live &&
      target.refs.some((r) => r.environmentId === live.environmentId && r.spaceId === live.spaceId)
    ) {
      return;
    }
    useUiStateStore.getState().switchSpace(ref, current?.key ?? null, target.key);
  });
  // Re-runs for another chat or a new space, not for a switch: one made while a chat is open sticks.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the route is an external system the space must follow
  useEffect(() => {
    if (shownThreadKey !== null && shownSpaceKey !== null) follow(shownSpaceKey);
  }, [follow, shownThreadKey, shownSpaceKey]);
}
