import { T, useGT } from "gt-react";
import { ChevronDownIcon, PlusIcon, Settings2Icon } from "lucide-react";

import { useOperableSpaceEnvironmentIds, useSpaceState } from "../../state/spaces";
import { useUiStateStore } from "../../uiStateStore";
import { textDirection } from "~/textDirection";
import { openSpaceManageDialog } from "../spaces/spaceManageDialogStore";
import { Button } from "../ui/button";
import {
  Menu,
  MenuItem,
  MenuItemDetail,
  MenuItemLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";

/** The trigger at its widest name, which sets the sidebar's minimum width. */
export function SidebarSpaceSwitcherProbe({ names }: { names: readonly string[] }) {
  return (
    <Button size="sm" tabIndex={-1} variant="ghost">
      {/* One shared cell is as wide as the widest name; the cap bounds the sidebar minimum. */}
      <span className="grid max-w-40">
        {names.map((name) => (
          <span key={name} className="col-start-1 row-start-1 truncate">
            {name}
          </span>
        ))}
      </span>
      <ChevronDownIcon />
    </Button>
  );
}

export function SidebarSpaceSwitcher({ onBackdrop }: { onBackdrop: boolean }) {
  const gt = useGT();
  const { switcherSpaces, current, blockedByKey } = useSpaceState();
  const canOperate = useOperableSpaceEnvironmentIds().size > 0;
  if (current === null) return null;
  const blockedElsewhere = switcherSpaces.some(
    (space) => space.key !== current.key && (blockedByKey.get(space.key) ?? 0) > 0,
  );
  const switchTo = (key: unknown) => {
    const target = switcherSpaces.find((space) => space.key === key);
    // Refs list the primary environment first.
    const ref = target?.refs[0];
    if (!target || !ref || target.key === current.key) return;
    useUiStateStore.getState().switchSpace(ref, current.key, target.key);
  };

  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            className="min-w-0 shrink md:ml-[var(--workspace-titlebar-content-left)] [-webkit-app-region:no-drag]"
            size="sm"
            variant={onBackdrop ? "media-action" : "ghost"}
          />
        }
      >
        <span className="truncate" dir={textDirection(current.name)}>
          {current.name}
        </span>
        <ChevronDownIcon />
        {blockedElsewhere ? (
          <>
            <span
              aria-hidden
              className="absolute top-1 right-1 size-1.5 rounded-full bg-warning ring-2 ring-sidebar"
            />
            <span className="sr-only">
              <T>A chat in another workspace needs you</T>
            </span>
          </>
        ) : null}
      </MenuTrigger>
      <MenuPopup align="start" aria-label={gt`Workspaces`}>
        <MenuRadioGroup value={current.key} onValueChange={switchTo}>
          {switcherSpaces.map((space) => {
            const blocked = space.key === current.key ? 0 : (blockedByKey.get(space.key) ?? 0);
            return (
              <MenuRadioItem key={space.key} value={space.key} closeOnClick>
                <span className="flex min-w-0 items-center gap-3">
                  <MenuItemLabel className="flex-1" dir={textDirection(space.name)}>
                    {space.name}
                  </MenuItemLabel>
                  {space.key === current.key ? (
                    <span className="flex size-3.5 shrink-0">
                      <MenuRadioItemIndicator />
                    </span>
                  ) : blocked > 0 ? (
                    <MenuItemDetail>{blocked}</MenuItemDetail>
                  ) : null}
                </span>
              </MenuRadioItem>
            );
          })}
        </MenuRadioGroup>
        {canOperate ? (
          <>
            <MenuSeparator />
            <MenuItem onClick={() => openSpaceManageDialog("create")}>
              <PlusIcon />
              <T>New workspace…</T>
            </MenuItem>
            <MenuItem onClick={() => openSpaceManageDialog("manage")}>
              <Settings2Icon />
              <T>Manage workspaces…</T>
            </MenuItem>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}
