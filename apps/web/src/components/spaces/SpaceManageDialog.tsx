import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  planSpaceDelete,
  planSpaceReorder,
  spaceEnvironmentIds,
  spaceNameKey,
  type SwitcherSpace,
} from "@t3tools/client-runtime/state/spaces";
import { SPACE_NAME_MAX_LENGTH } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon, CheckIcon, PencilIcon, Trash2Icon, XIcon } from "lucide-react";
import { type KeyboardEvent, useId, useState } from "react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import { switchSpace } from "../../state/spaceSwitch";
import {
  useOperableSpaceEnvironmentIds,
  useSpaceState,
  waitForSpaceListed,
} from "../../state/spaces";
import { useAtomCommand } from "../../state/use-atom-command";
import { useUiStateStore } from "../../uiStateStore";
import { textDirection } from "~/textDirection";
import { DialogWindow } from "../DialogWindow";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import {
  closeSpaceManageDialog,
  type SpaceManageDialogMode,
  useSpaceManageDialogStore,
} from "./spaceManageDialogStore";

/** Hosted once at the root, so the switcher and the command palette can open it. */
export function SpaceManageDialog() {
  const mode = useSpaceManageDialogStore((state) => state.mode);
  if (mode === null) return null;
  return (
    <DialogWindow onWindowClosed={closeSpaceManageDialog}>
      <SpaceManageDialogContent key={mode} mode={mode} />
    </DialogWindow>
  );
}

type RowEdit =
  | { readonly kind: "rename"; readonly key: string; readonly name: string }
  | { readonly kind: "delete"; readonly key: string; readonly targetKey: string };

function SpaceManageDialogContent({ mode }: { mode: SpaceManageDialogMode }) {
  const gt = useGT();
  const m = useMessages();
  const deleteTargetId = useId();
  const router = useRouter();
  const { switcherSpaces, current } = useSpaceState();
  const operable = useOperableSpaceEnvironmentIds();
  const create = useAtomCommand(serverEnvironment.createSpace, { label: "space create" });
  const rename = useAtomCommand(serverEnvironment.renameSpace, { label: "space rename" });
  const reorder = useAtomCommand(serverEnvironment.reorderSpaces, { label: "space reorder" });
  const remove = useAtomCommand(serverEnvironment.deleteSpace, { label: "space delete" });
  const [busy, setBusy] = useState(false);
  const [newName, setNewName] = useState("");
  const [edit, setEdit] = useState<RowEdit | null>(null);

  // A space spans environments by name, so change it only where every copy can be changed.
  const changeable = (space: SwitcherSpace) =>
    space.refs.every((ref) => operable.has(ref.environmentId));

  /** Waits for every call and shows the first server error. */
  const settle = async <A, E>(
    failureTitle: string,
    calls: readonly Promise<AtomCommandResult<A, E>>[],
  ) => {
    setBusy(true);
    const results = await Promise.all(calls);
    setBusy(false);
    const failed = results.find(
      (result) => result._tag === "Failure" && !isAtomCommandInterrupted(result),
    );
    if (failed?._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: failureTitle,
        description: atomCommandFailureMessage(failed, m),
      });
    }
    return results;
  };

  const submitCreate = async () => {
    const name = newName.trim();
    const environmentIds = spaceEnvironmentIds(switcherSpaces).filter((id) => operable.has(id));
    if (busy || name.length === 0 || environmentIds.length === 0) return;
    const results = await settle(
      gt`Could not create workspace`,
      environmentIds.map((environmentId) => create({ environmentId, input: { name } })),
    );
    const createdIndex = results.findIndex((result) => result._tag === "Success");
    const created = results[createdIndex];
    const environmentId = environmentIds[createdIndex];
    if (created?._tag !== "Success" || environmentId === undefined) return;
    setNewName("");
    if (mode === "create") {
      const ref = { environmentId, spaceId: created.value.id };
      // Until the snapshot lists it, the new space resolves to the first one and would show its chats.
      setBusy(true);
      await waitForSpaceListed(appAtomRegistry, ref);
      setBusy(false);
      switchSpace(
        appAtomRegistry,
        router,
        ref,
        current?.key ?? null,
        spaceNameKey(created.value.name),
      );
      closeSpaceManageDialog();
    }
  };

  const submitRename = async (space: SwitcherSpace, draft: string) => {
    const name = draft.trim();
    if (busy) return;
    if (name.length === 0 || name === space.name) {
      setEdit(null);
      return;
    }
    const results = await settle(
      gt`Could not rename workspace`,
      space.refs.map((ref) =>
        rename({ environmentId: ref.environmentId, input: { spaceId: ref.spaceId, name } }),
      ),
    );
    if (results.every((result) => result._tag === "Success")) {
      setEdit(null);
      useUiStateStore.getState().moveSpaceProjectScopeKeys(space.key, spaceNameKey(name));
    }
  };

  const move = (index: number, offset: -1 | 1) => {
    const order = [...switcherSpaces];
    const [moved] = order.splice(index, 1);
    if (busy || moved === undefined) return;
    order.splice(index + offset, 0, moved);
    void settle(
      gt`Could not reorder workspaces`,
      planSpaceReorder(order)
        .filter((plan) => operable.has(plan.environmentId))
        .map(({ environmentId, spaceIds }) => reorder({ environmentId, input: { spaceIds } })),
    );
  };

  const submitDelete = async (space: SwitcherSpace, target: SwitcherSpace) => {
    const targetRef = target.refs[0];
    if (busy || targetRef === undefined) return;
    const { deletes, missingEnvironmentIds } = planSpaceDelete(space, target);
    const uiState = useUiStateStore.getState();
    const previousRef = uiState.currentSpace ?? space.refs[0];
    // Switch first: once the snapshot drops the current space, the sidebar would fall back to
    // the first one until the switch.
    const switched = space.key === current?.key && deletes.length > 0;
    if (switched) switchSpace(appAtomRegistry, router, targetRef, space.key, target.key);
    const results = await settle(
      gt`Could not delete workspace`,
      deletes.map(({ environmentId, spaceId, moveToSpaceId }) =>
        remove({ environmentId, input: { spaceId, moveToSpaceId } }),
      ),
    );
    if (missingEnvironmentIds.length > 0) {
      toastManager.add({
        type: "warning",
        title: gt`Some machines kept "${{ name: space.name }}"`,
        description: gt`They have no "${{ target: target.name }}" workspace to move its projects and chats to.`,
      });
    }
    if (switched && previousRef && results.every((result) => result._tag === "Failure")) {
      switchSpace(appAtomRegistry, router, previousRef, target.key, space.key);
    }
    if (results.every((result) => result._tag === "Success")) {
      setEdit(null);
      // Copies left on machines without the target keep the name, and with it the filter.
      if (missingEnvironmentIds.length === 0) uiState.moveSpaceProjectScopeKeys(space.key, null);
    }
  };

  const cancelRenameOnEscape = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
    // Escape leaves the rename, not the dialog.
    event.preventDefault();
    event.stopPropagation();
    setEdit(null);
  };

  const nameInput = (
    <Input
      aria-label={gt`Workspace name`}
      autoFocus={mode === "create"}
      dir="auto"
      disabled={busy}
      maxLength={SPACE_NAME_MAX_LENGTH}
      onChange={(event) => setNewName(event.target.value)}
      placeholder={mode === "create" ? gt`Workspace name` : gt`New workspace name`}
      value={newName}
    />
  );

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) closeSpaceManageDialog();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        {mode === "create" ? (
          <form
            className="flex min-h-0 flex-col"
            onSubmit={(event) => {
              event.preventDefault();
              void submitCreate();
            }}
          >
            <DialogHeader>
              <DialogTitle>
                <T>New workspace</T>
              </DialogTitle>
            </DialogHeader>
            <DialogPanel>{nameInput}</DialogPanel>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={closeSpaceManageDialog}>
                <T>Cancel</T>
              </Button>
              <Button
                type="submit"
                disabled={busy || operable.size === 0 || newName.trim().length === 0}
              >
                <T>Create workspace</T>
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>
                <T>Workspaces</T>
              </DialogTitle>
            </DialogHeader>
            <DialogPanel>
              <ul className="flex flex-col">
                {switcherSpaces.map((space, index) => {
                  const renaming = edit?.kind === "rename" && edit.key === space.key ? edit : null;
                  const deleting = edit?.kind === "delete" && edit.key === space.key ? edit : null;
                  const others = switcherSpaces.filter((other) => other.key !== space.key);
                  const target =
                    others.find((other) => other.key === deleting?.targetKey) ?? others[0];
                  return (
                    <li key={space.key} className="flex flex-col gap-2 py-1">
                      <div className="flex min-h-8 items-center gap-2">
                        {renaming ? (
                          <form
                            className="flex min-w-0 flex-1 items-center gap-1"
                            onSubmit={(event) => {
                              event.preventDefault();
                              void submitRename(space, renaming.name);
                            }}
                          >
                            <Input
                              aria-label={gt`Workspace name`}
                              autoFocus
                              dir="auto"
                              disabled={busy}
                              maxLength={SPACE_NAME_MAX_LENGTH}
                              onChange={(event) =>
                                setEdit({ ...renaming, name: event.target.value })
                              }
                              onKeyDown={cancelRenameOnEscape}
                              size="sm"
                              value={renaming.name}
                            />
                            <Button
                              aria-label={gt`Save name`}
                              disabled={busy}
                              size="icon-xs"
                              type="submit"
                              variant="ghost"
                            >
                              <CheckIcon />
                            </Button>
                            <Button
                              aria-label={gt`Cancel rename`}
                              onClick={() => setEdit(null)}
                              size="icon-xs"
                              variant="ghost"
                            >
                              <XIcon />
                            </Button>
                          </form>
                        ) : (
                          <>
                            <span
                              className="min-w-0 flex-1 truncate text-sm"
                              dir={textDirection(space.name)}
                            >
                              {space.name}
                            </span>
                            {space.key === current?.key ? (
                              <Badge size="sm" variant="secondary">
                                {gt({ context: "badge, the workspace the sidebar shows" })`Current`}
                              </Badge>
                            ) : null}
                            {changeable(space) ? (
                              <span className="flex shrink-0 items-center gap-0.5">
                                <Button
                                  aria-label={gt`Rename ${{ name: space.name }}`}
                                  disabled={busy}
                                  onClick={() =>
                                    setEdit({ kind: "rename", key: space.key, name: space.name })
                                  }
                                  size="icon-xs"
                                  variant="ghost-muted"
                                >
                                  <PencilIcon />
                                </Button>
                                <Button
                                  aria-label={gt`Move ${{ name: space.name }} up`}
                                  disabled={busy || index === 0}
                                  onClick={() => move(index, -1)}
                                  size="icon-xs"
                                  variant="ghost-muted"
                                >
                                  <ArrowUpIcon />
                                </Button>
                                <Button
                                  aria-label={gt`Move ${{ name: space.name }} down`}
                                  disabled={busy || index === switcherSpaces.length - 1}
                                  onClick={() => move(index, 1)}
                                  size="icon-xs"
                                  variant="ghost-muted"
                                >
                                  <ArrowDownIcon />
                                </Button>
                                <Button
                                  aria-label={gt`Delete ${{ name: space.name }}`}
                                  disabled={busy || target === undefined}
                                  onClick={() =>
                                    target &&
                                    setEdit({
                                      kind: "delete",
                                      key: space.key,
                                      targetKey: target.key,
                                    })
                                  }
                                  size="icon-xs"
                                  variant="ghost-destructive"
                                >
                                  <Trash2Icon />
                                </Button>
                              </span>
                            ) : null}
                          </>
                        )}
                      </div>
                      {deleting && target ? (
                        <div className="flex flex-col gap-2 rounded-lg border p-3">
                          <Label htmlFor={deleteTargetId}>
                            <T>Move its projects and chats to:</T>
                          </Label>
                          <Select
                            value={target.key}
                            onValueChange={(targetKey) => {
                              if (typeof targetKey === "string") {
                                setEdit({ ...deleting, targetKey });
                              }
                            }}
                          >
                            <SelectTrigger id={deleteTargetId} size="sm">
                              <SelectValue>{target.name}</SelectValue>
                            </SelectTrigger>
                            <SelectPopup>
                              {others.map((other) => (
                                <SelectItem key={other.key} value={other.key}>
                                  <span dir={textDirection(other.name)}>{other.name}</span>
                                </SelectItem>
                              ))}
                            </SelectPopup>
                          </Select>
                          <div className="flex justify-end gap-2">
                            <Button
                              disabled={busy}
                              onClick={() => setEdit(null)}
                              size="sm"
                              variant="outline"
                            >
                              <T>Cancel</T>
                            </Button>
                            <Button
                              disabled={busy}
                              onClick={() => void submitDelete(space, target)}
                              size="sm"
                              variant="destructive"
                            >
                              <T>Delete workspace</T>
                            </Button>
                          </div>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
              {operable.size > 0 ? (
                <form
                  className="flex items-center gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void submitCreate();
                  }}
                >
                  {nameInput}
                  <Button
                    disabled={busy || newName.trim().length === 0}
                    type="submit"
                    variant="outline"
                  >
                    {gt({ context: "button, creates a workspace" })`Create`}
                  </Button>
                </form>
              ) : null}
            </DialogPanel>
            <DialogFooter>
              <Button variant="outline" onClick={closeSpaceManageDialog}>
                <T>Done</T>
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogPopup>
    </Dialog>
  );
}
