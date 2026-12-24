import { useAtomValue } from "@effect/atom-react";
import {
  filterFilesystemBrowseEntries,
  getFilesystemBrowsePath,
  getFilesystemBrowseTabCompletion,
} from "@t3tools/client-runtime/state/filesystem";
import { appendBrowsePathSegment } from "@t3tools/client-runtime/state/projects";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import {
  ScratchpadError,
  type EnvironmentId,
  type FilesystemBrowseResult,
  type ScratchpadSaveAsInput,
  type ScratchpadSaveAsResult,
  type ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type { AsyncResult, Atom } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react";
import { type KeyboardEvent, useId, useState } from "react";

import { filesystemEnvironment } from "~/state/filesystem";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";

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
import { toastManager } from "../ui/toast";

const isScratchpadError = Schema.is(ScratchpadError);

/** Replace ignores clicks this soon after it appears: a double-click on Save would land there. */
const REPLACE_ARMING_MS = 400;

/** The save command and the folder listing Tab completes from. */
export interface ScratchpadSaveAsSource {
  readonly save: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: ScratchpadSaveAsInput },
    ScratchpadSaveAsResult,
    unknown
  > & { readonly permissionAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean> };
  readonly browse: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly partialPath: string };
  }) => Atom.Atom<AsyncResult.AsyncResult<FilesystemBrowseResult, unknown>>;
}

const serverSource: ScratchpadSaveAsSource = {
  save: serverEnvironment.saveScratchpadAs,
  browse: filesystemEnvironment.browse,
};

export interface ScratchpadSaveAsDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly defaultPath: string;
  /** Sent as the file's content, so text too large to store can still be saved. */
  readonly editorText: string;
  readonly source?: ScratchpadSaveAsSource;
}

export function ScratchpadSaveAsDialog(props: ScratchpadSaveAsDialogProps) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup className="sm:max-w-lg">
        <SaveAsForm {...props} />
      </DialogPopup>
    </Dialog>
  );
}

/** Mounted with the popup, so each opening starts from the suggested path. */
function SaveAsForm({
  onOpenChange,
  environmentId,
  threadId,
  defaultPath,
  editorText,
  source = serverSource,
}: ScratchpadSaveAsDialogProps) {
  const gt = useGT();
  const m = useMessages();
  const inputId = useId();
  const canSave = useAtomValue(source.save.permissionAtom(environmentId));
  const save = useAtomCommand(source.save, { label: "scratchpad save as", reportFailure: false });
  const [path, setPath] = useState(defaultPath);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<
    { readonly existing: string; readonly shownAt: number } | { readonly message: string } | null
  >(null);

  // A drive letter is what tells a Windows path apart; the server rejects one elsewhere.
  const browsePath = getFilesystemBrowsePath(path, /^[a-z]:/i.test(path) ? "Win32" : "");
  const listing = useEnvironmentQuery(
    browsePath.isBrowsing && browsePath.directoryPath.length > 0
      ? source.browse({ environmentId, input: { partialPath: browsePath.directoryPath } })
      : null,
  );

  const completeOnTab = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Tab" || event.shiftKey || event.nativeEvent.isComposing) return;
    const { visibleEntries } = filterFilesystemBrowseEntries(
      listing.data?.entries ?? [],
      browsePath.filterQuery,
    );
    const completion = getFilesystemBrowseTabCompletion(visibleEntries, browsePath.filterQuery);
    if (completion) {
      event.preventDefault();
      setProblem(null);
      setPath(
        completion.isComplete
          ? appendBrowsePathSegment(path, completion.name)
          : `${browsePath.directoryPath}${completion.name}`,
      );
    } else if (listing.isPending) {
      // Keeps a fast typist in the field while the folder loads.
      event.preventDefault();
    }
  };

  const submit = async (overwrite: boolean) => {
    if (busy || !canSave || path.trim() === "") return;
    const target = path.trim();
    setBusy(true);
    setProblem(null);
    const result = await save({
      environmentId,
      input: { threadId, path: target, overwrite, content: editorText },
    });
    setBusy(false);
    if (result._tag === "Success") {
      onOpenChange(false);
      toastManager.add({ type: "success", title: gt`Saved to ${{ path: result.value.path }}` });
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    setProblem(
      isScratchpadError(error) && error.reason === "exists"
        ? { existing: target, shownAt: Date.now() }
        : { message: atomCommandFailureMessage(result, m) ?? gt`Could not save the file.` },
    );
  };

  // A late "exists" must not offer to replace a path that was typed since and never checked.
  const existing =
    problem !== null && "existing" in problem && problem.existing === path.trim() ? problem : null;
  const message = problem !== null && "message" in problem ? problem.message : null;
  const blocked = busy || !canSave || path.trim() === "";

  return (
    <form
      className="flex min-h-0 flex-col"
      // Enter never overwrites; only the Replace button does.
      onSubmit={(event) => {
        event.preventDefault();
        void submit(false);
      }}
    >
      <DialogHeader>
        <DialogTitle>
          <T>Save scratchpad as</T>
        </DialogTitle>
      </DialogHeader>
      <DialogPanel>
        <div className="flex flex-col gap-2">
          <Label htmlFor={inputId}>
            <T>File path</T>
          </Label>
          <Input
            id={inputId}
            autoFocus
            autoComplete="off"
            spellCheck={false}
            dir="ltr"
            font="mono"
            value={path}
            onKeyDown={completeOnTab}
            onChange={(event) => {
              setPath(event.target.value);
              setProblem(null);
            }}
          />
          {existing !== null ? (
            <div className="flex items-center gap-2">
              <p role="alert" className="text-sm">
                <T>Replace existing file?</T>
              </p>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                disabled={blocked}
                onClick={() => {
                  if (Date.now() - existing.shownAt >= REPLACE_ARMING_MS) void submit(true);
                }}
              >
                <T>Replace</T>
              </Button>
            </div>
          ) : message === null ? null : (
            <p role="alert" className="text-destructive text-sm">
              {message}
            </p>
          )}
        </div>
      </DialogPanel>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
          <T>Cancel</T>
        </Button>
        {/* Stays put while Replace is offered, so a double-click cannot reach Replace here. */}
        <Button type="submit" disabled={blocked || existing !== null}>
          <T context="verb, writes the scratchpad to a file">Save</T>
        </Button>
      </DialogFooter>
    </form>
  );
}
