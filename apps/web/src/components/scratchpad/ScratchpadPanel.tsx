import { useAtomValue } from "@effect/atom-react";
import type { FileContents, SupportedLanguages } from "@pierre/diffs";
import { Editor, type EditorFactory } from "@pierre/diffs/edit";
import { EditProvider, File, Virtualizer } from "@pierre/diffs/react";
import { suggestScratchpadSavePath } from "@t3tools/client-runtime/scratchpad";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { XIcon } from "lucide-react";
import { type MouseEvent, useRef, useState } from "react";

import { useTheme } from "~/hooks/useTheme";
import { fnv1a32, useDiffThemeName } from "~/lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";
import { cn } from "~/lib/utils";
import { serverEnvironment } from "~/state/server";

import { DiffWorkerPoolProvider } from "../DiffWorkerPoolProvider";
import { FileSurfaceNotice } from "../files/fileSurfaceChrome";
import { useEditableAfterHighlight } from "../files/useEditableAfterHighlight";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SCRATCHPAD_LANGUAGES, scratchpadLanguage } from "./scratchpadLanguages";
import { ScratchpadSaveAsDialog } from "./ScratchpadSaveAsDialog";
import { type ScratchpadController, useScratchpadController } from "./useScratchpadController";

const padFile = (chatKey: string, contents: string, lang: SupportedLanguages): FileContents => ({
  name: "scratchpad",
  contents,
  lang,
  // Keyed by content, so a reopened pad never reuses highlighting cached for other text.
  cacheKey: `scratchpad:${chatKey}:${lang}:${contents.length}:${fnv1a32(contents).toString(36)}`,
});

export interface ScratchpadPanelProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Names the file "Save as…" suggests. */
  readonly threadTitle: string;
  /** Where "Save as…" suggests saving; the home folder when null. */
  readonly projectRoot: string | null;
}

/** The chat's pad, beside the chat. */
export default function ScratchpadPanel(props: ScratchpadPanelProps) {
  const canWrite = useAtomValue(
    serverEnvironment.writeScratchpad.permissionAtom(props.environmentId),
  );
  const canSaveAs = useAtomValue(
    serverEnvironment.saveScratchpadAs.permissionAtom(props.environmentId),
  );
  const pad = useScratchpadController(props);
  const chatKey = `${props.environmentId}:${props.threadId}`;
  // Holds the chat the dialog was opened in, so switching chats never saves into another's pad.
  const [saveAsChat, setSaveAsChat] = useState<string | null>(null);
  return (
    <DiffWorkerPoolProvider>
      <ScratchpadView
        pad={pad}
        canWrite={canWrite}
        chatKey={chatKey}
        {...(canSaveAs ? { onSaveAs: () => setSaveAsChat(chatKey) } : {})}
      />
      <ScratchpadSaveAsDialog
        open={saveAsChat === chatKey}
        onOpenChange={(open) => setSaveAsChat(open ? chatKey : null)}
        environmentId={props.environmentId}
        threadId={props.threadId}
        defaultPath={suggestScratchpadSavePath({
          lastPath: pad.savePath,
          projectRoot: props.projectRoot,
          title: props.threadTitle,
          extension: scratchpadLanguage(pad.language).extension,
        })}
        editorText={pad.text}
      />
    </DiffWorkerPoolProvider>
  );
}

interface ScratchpadViewProps {
  readonly pad: ScratchpadController;
  readonly canWrite: boolean;
  /** Names the chat the pad belongs to. */
  readonly chatKey: string;
  readonly onSaveAs?: () => void;
}

/** The pad's toolbar, notices and editor. */
export function ScratchpadView(props: ScratchpadViewProps) {
  // Keyed by chat, so the editor and its undo history never carry over to another chat's pad.
  return <ScratchpadSurface key={props.chatKey} {...props} />;
}

function ScratchpadSurface({ pad, canWrite, chatKey, onSaveAs }: ScratchpadViewProps) {
  const gt = useGT();
  const m = useMessages();
  const { resolvedTheme } = useTheme();
  const diffThemeName = useDiffThemeName(resolvedTheme);
  const lang = scratchpadLanguage(pad.language).id;
  const [shown, setShown] = useState(() => padFile(chatKey, pad.text, lang));
  // The text in the editor. The pad's text differs from it only when it came from elsewhere (the
  // server, Clear, Restore), and only then does the editor get a new file.
  const [held, setHeld] = useState(pad.text);
  if (pad.text !== held || lang !== shown.lang) {
    setHeld(pad.text);
    setShown(padFile(chatKey, pad.text, lang));
  }
  const { ready: highlighted, onPostRender } = useEditableAfterHighlight(shown);
  // An open editor takes a new file as one undoable edit, so Undo brings back what Clear,
  // Restore or a remote update replaced; only opening, or a new language, waits for the
  // workers. Empty text has nothing to highlight.
  const [openLang, setOpenLang] = useState<string | null>(null);
  // Losing write access mid-edit keeps the editor open until the edits are saved.
  const editing =
    pad.ready &&
    (canWrite || pad.saveState !== "saved") &&
    (openLang === lang || highlighted || shown.contents === "");
  if ((editing ? lang : null) !== openLang) setOpenLang(editing ? lang : null);
  // A read-only editor shows `shown`, which typing never updates; it must not start from stale
  // text when it opens again.
  if (!editing && shown.contents !== pad.text) setShown(padFile(chatKey, pad.text, lang));
  const locked = !pad.ready || !canWrite;
  // Clear and Restore would drop edits the server does not have.
  const replaceable = !locked && pad.saveState !== "too_large" && pad.saveState !== "unsaved";
  // The second click of a double-click would swap the text straight back.
  const restore = (event: MouseEvent) => {
    if (event.detail < 2) pad.restorePrevious();
  };
  const editorRef = useRef<Pick<Editor, "focus" | "getText"> | null>(null);
  const createEditor: EditorFactory<undefined, undefined> = (editorType, options, editStateKey) => {
    const created = new Editor(editorType, options, editStateKey);
    editorRef.current = created;
    return created;
  };
  // The editor's text area ends at the last line, so a click in the space below would miss it;
  // put the caret at the end instead, as code editors do.
  const focusEndBelowText = (event: MouseEvent<HTMLDivElement>) => {
    const editor = editorRef.current;
    if (!editing || editor === null || event.button !== 0) return;
    const text = event.currentTarget
      .querySelector("diffs-container")
      ?.shadowRoot?.querySelector("[data-content]");
    if (!text || event.clientY <= text.getBoundingClientRect().bottom) return;
    event.preventDefault();
    const contents = editor.getText();
    editor.focus({
      lineNumber: contents.split("\n").length,
      character: contents.length - contents.lastIndexOf("\n") - 1,
    });
  };
  const languages = SCRATCHPAD_LANGUAGES.map((entry) => ({
    value: entry.id,
    label: m(entry.label),
  }));

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* One row at the default 540 px panel: the label shrinks first, then the buttons wrap. */}
      <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-border/60 px-2 py-1.5">
        <div className="flex min-w-48 flex-1 basis-0 items-center gap-2">
          <div className="w-24 shrink-0">
            <Select
              value={lang}
              items={languages}
              disabled={locked}
              onValueChange={(value: string | null) => {
                if (value) pad.setLanguage(value);
              }}
            >
              <SelectTrigger size="xs" className="min-w-0" aria-label={gt`Language`}>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {languages.map((entry) => (
                  <SelectItem key={entry.value} value={entry.value}>
                    {entry.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
          <label className="flex min-w-0 items-center gap-1.5 text-xs">
            <Switch
              size="sm"
              checked={pad.agentAccess}
              disabled={locked}
              onCheckedChange={(checked) => pad.setAgentAccess(checked)}
            />
            <span className="truncate">
              <T>Share with agent</T>
            </span>
          </label>
        </div>
        <div className="flex items-center gap-1 whitespace-nowrap">
          {pad.saveState === "unsaved" ? (
            <span role="status" className="px-1 text-xs text-muted-foreground">
              <T>Not saved</T>
            </span>
          ) : null}
          {pad.hasPrevious ? (
            <Button size="xs" variant="ghost" disabled={!replaceable} onClick={restore}>
              <T>Restore previous version</T>
            </Button>
          ) : null}
          <Button
            size="xs"
            variant="ghost"
            disabled={!replaceable || pad.text === ""}
            onClick={pad.clear}
          >
            <T context="verb, empties the scratchpad">Clear</T>
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={!pad.ready || onSaveAs === undefined}
            onClick={onSaveAs}
          >
            <T>Save as…</T>
          </Button>
        </div>
      </div>
      {pad.replacedNewer ? (
        <FileSurfaceNotice>
          <span className="flex items-center gap-2">
            <span className="min-w-0 flex-1">
              <T>Your edits replaced newer changes.</T>
            </span>
            <Button size="xs" variant="outline" disabled={!replaceable} onClick={restore}>
              <T context="verb, brings back the text a save replaced">Restore</T>
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Dismiss`}
              onClick={pad.dismissNotice}
            >
              <XIcon />
            </Button>
          </span>
        </FileSurfaceNotice>
      ) : null}
      {pad.saveState === "too_large" ? (
        <FileSurfaceNotice>
          <T>Too large to keep (1 MB max). Trim it or Save as a file.</T>
        </FileSurfaceNotice>
      ) : null}
      {pad.ready ? (
        <EditProvider createEditor={createEditor}>
          <div
            className={cn("flex min-h-0 flex-1 flex-col", editing && "cursor-text")}
            onMouseDown={focusEndBelowText}
          >
            <Virtualizer
              className="min-h-0 flex-1 overflow-auto"
              config={{ overscrollSize: 600, intersectionObserverMargin: 1200 }}
            >
              <File
                file={shown}
                edit={editing}
                onEditChange={({ file }) => {
                  setHeld(file.contents);
                  pad.onTextChange(file.contents);
                }}
                options={{
                  disableFileHeader: true,
                  overflow: "wrap",
                  theme: diffThemeName,
                  preferredHighlighter: PREFERRED_HIGHLIGHTER,
                  themeType: resolvedTheme,
                  onPostRender: (_container, instance, phase) => onPostRender(instance.file, phase),
                }}
                className="min-h-full"
              />
            </Virtualizer>
          </div>
        </EditProvider>
      ) : null}
    </div>
  );
}
