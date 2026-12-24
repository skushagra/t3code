import { RegistryContext } from "@effect/atom-react";
import {
  confirmSave,
  editLocal,
  exceedsScratchpadCap,
  reconcileRemote,
  type ScratchpadLocal,
} from "@t3tools/client-runtime/scratchpad";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  runAtomCommand,
  type AtomCommand,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  SCRATCHPAD_DEFAULT_LANGUAGE,
  SCRATCHPAD_MAX_BYTES,
  type EnvironmentId,
  type ScratchpadSettingsInput,
  type ScratchpadState,
  type ScratchpadThreadInput,
  type ScratchpadWriteInput,
  type ScratchpadWriteResult,
  type ThreadId,
} from "@t3tools/contracts";
import { AsyncResult, type Atom, type AtomRegistry } from "effect/reactivity";
import { getMessages } from "gt-react";
import { useContext, useEffect, useState, useSyncExternalStore } from "react";

import { serverEnvironment } from "~/state/server";

import { toastManager } from "../ui/toast";
import {
  clearScratchpadLocalCopy,
  readScratchpadLocalCopy,
  type ScratchpadLocalCopy,
  writeScratchpadLocalCopy,
} from "./scratchpadLocalCopy";

const SAVE_DELAY_MS = 500;
const RETRY_DELAY_MS = 3_000;
const COPY_DELAY_MS = 250;

export type ScratchpadSaveState = "saved" | "saving" | "unsaved" | "too_large";

export interface ScratchpadTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

export interface ScratchpadController {
  /** False until the pad is read, unless edits were left over from an earlier visit. */
  readonly ready: boolean;
  readonly text: string;
  readonly language: string;
  readonly agentAccess: boolean;
  readonly hasPrevious: boolean;
  readonly savePath: string | null;
  readonly saveState: ScratchpadSaveState;
  /** The last save landed over changes this window had not seen; they are the previous version. */
  readonly replacedNewer: boolean;
  readonly onTextChange: (text: string) => void;
  readonly setLanguage: (id: string) => void;
  readonly setAgentAccess: (on: boolean) => void;
  readonly clear: () => void;
  readonly restorePrevious: () => void;
  readonly dismissNotice: () => void;
}

/** A setting chosen here. Once the server has `landed` it, any later pad state is as new. */
interface PendingSetting<A> {
  readonly value: A;
  readonly landed: boolean;
}

interface SessionState {
  readonly local: ScratchpadLocal | null;
  readonly remote: ScratchpadState | null;
  readonly tooLarge: boolean;
  readonly saving: boolean;
  readonly failed: boolean;
  readonly replacedNewer: boolean;
  /** Settings chosen here that the pad has not reflected back yet. */
  readonly language: PendingSetting<string> | null;
  readonly agentAccess: PendingSetting<boolean> | null;
}

type SettingsChange = { readonly language: string } | { readonly agentAccess: boolean };

const settle = <A>(pending: PendingSetting<A> | null, value: A) =>
  pending === null || pending.landed || pending.value === value ? null : pending;

interface EnvironmentInput<I> {
  readonly environmentId: EnvironmentId;
  readonly input: I;
}

type ScratchpadThreadCommand = AtomCommand<EnvironmentInput<ScratchpadThreadInput>, void, unknown>;

/** The pad's live state and the commands that change it. */
export interface ScratchpadSource {
  readonly live: (
    target: EnvironmentInput<ScratchpadThreadInput>,
  ) => Atom.Atom<AsyncResult.AsyncResult<ScratchpadState, unknown>>;
  readonly write: AtomCommand<
    EnvironmentInput<ScratchpadWriteInput>,
    ScratchpadWriteResult,
    unknown
  >;
  readonly clear: ScratchpadThreadCommand;
  readonly restorePrevious: ScratchpadThreadCommand;
  readonly setSettings: AtomCommand<EnvironmentInput<ScratchpadSettingsInput>, void, unknown>;
}

const serverScratchpadSource: ScratchpadSource = {
  live: serverEnvironment.scratchpadLive,
  write: serverEnvironment.writeScratchpad,
  clear: serverEnvironment.clearScratchpad,
  restorePrevious: serverEnvironment.restoreScratchpadPrevious,
  setSettings: serverEnvironment.setScratchpadSettings,
};

// A UTF-16 unit is at most 3 UTF-8 bytes, so most text skips encoding on every keystroke.
const overCap = (text: string) =>
  text.length * 3 > SCRATCHPAD_MAX_BYTES && exceedsScratchpadCap(text);

async function reportFailure(result: AtomCommandResult<unknown, unknown>) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  toastManager.add({
    type: "error",
    title: atomCommandFailureMessage(result, await getMessages()),
  });
}

/**
 * One chat's pad: its subscription, its unsaved edits and the saves that carry them. Every save
 * goes to the chat the session was made for, so a save can never land on another chat.
 */
class ScratchpadSession {
  readonly threadKey: string;
  private state: SessionState;
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<void> | null = null;
  private copyTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingCopy: ScratchpadLocalCopy | null = null;
  /** Counts pad emissions, so a save can tell what arrived while it was out. */
  private arrivals = 0;
  private mounted = false;
  /** A Clear or Restore is running; another would clear or swap again. */
  private replacing = false;

  constructor(
    readonly registry: AtomRegistry.AtomRegistry,
    readonly source: ScratchpadSource,
    readonly target: ScratchpadTarget,
  ) {
    this.threadKey = `${target.environmentId}:${target.threadId}`;
    const copy = readScratchpadLocalCopy(target);
    const local =
      copy === null
        ? null
        : {
            threadKey: this.threadKey,
            text: copy.text,
            baseRevision: copy.baseRevision,
            dirty: true,
          };
    this.state = {
      local,
      remote: null,
      tooLarge: local !== null && overCap(local.text),
      saving: false,
      failed: false,
      replacedNewer: false,
      language: null,
      agentAccess: null,
    };
  }

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = () => this.state;

  /** Runs while mounted. Stopping flushes unsaved edits to this session's chat. */
  readonly start = () => {
    this.mounted = true;
    const { environmentId, threadId } = this.target;
    const unsubscribe = this.registry.subscribe(
      this.source.live({ environmentId, input: { threadId } }),
      this.receive,
      { immediate: true },
    );
    const flush = () => this.flush();
    window.addEventListener("pagehide", flush);
    return () => {
      this.mounted = false;
      unsubscribe();
      window.removeEventListener("pagehide", flush);
      this.flush();
    };
  };

  readonly onTextChange = (text: string) => {
    const current = this.state.local;
    if (current === null || text === current.text) return;
    const local = editLocal(current, text);
    this.keepCopy({ text, baseRevision: local.baseRevision });
    this.update({ local, tooLarge: overCap(text) });
    this.schedule(SAVE_DELAY_MS);
  };

  readonly setLanguage = (language: string) => this.changeSettings({ language });

  readonly setAgentAccess = (agentAccess: boolean) => this.changeSettings({ agentAccess });

  readonly clear = () => {
    void this.replace(this.source.clear, "scratchpad clear");
  };

  readonly restorePrevious = () => {
    void this.replace(this.source.restorePrevious, "scratchpad restore");
  };

  readonly dismissNotice = () => this.update({ replacedNewer: false });

  private update(patch: Partial<SessionState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  private readonly receive = (result: AsyncResult.AsyncResult<ScratchpadState, unknown>) => {
    if (!AsyncResult.isSuccess(result) || result.value === this.state.remote) return;
    const remote = result.value;
    const first = this.state.remote === null;
    this.arrivals += 1;
    const local = reconcileRemote(this.state.local, remote, this.threadKey);
    this.update({
      remote,
      local,
      tooLarge: overCap(local.text),
      language: settle(this.state.language, remote.language),
      agentAccess: settle(this.state.agentAccess, remote.agentAccess),
    });
    // Left-over edits wait for the first read, so the read cannot arrive after their save and
    // be taken for an agent's later write.
    if (first && local.dirty) this.send();
  };

  private schedule(delay: number) {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.send();
    }, delay);
  }

  /** Stores the copy and sends the save now: on pagehide, unmount, a chat switch, Clear, Restore. */
  private flush() {
    this.writeCopy();
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.send(true);
  }

  /** At most one storage write per 250 ms: a near-1 MB copy is too slow to store per keystroke. */
  private keepCopy(copy: ScratchpadLocalCopy) {
    this.pendingCopy = copy;
    if (this.copyTimer === null) this.writeCopy();
  }

  /** Writes the pending copy now and holds the next one back for 250 ms. */
  private writeCopy() {
    const copy = this.pendingCopy;
    if (copy === null) return;
    this.pendingCopy = null;
    writeScratchpadLocalCopy(this.target, copy);
    if (this.copyTimer !== null) clearTimeout(this.copyTimer);
    this.copyTimer = setTimeout(() => {
      this.copyTimer = null;
      this.writeCopy();
    }, COPY_DELAY_MS);
  }

  /** One save at a time; edits made while one is out go once it settles. */
  private send(beforeFirstRead = false) {
    const local = this.state.local;
    if (this.inFlight !== null || local === null || !local.dirty || this.state.tooLarge) return;
    if (this.state.remote === null && !beforeFirstRead) return;
    const sentText = local.text;
    const sentAt = this.arrivals;
    const { environmentId, threadId } = this.target;
    this.update({ saving: true });
    this.inFlight = runAtomCommand(
      this.registry,
      this.source.write,
      { environmentId, input: { threadId, content: sentText, baseRevision: local.baseRevision } },
      // "Not saved" shows the failure; logging every retry would flood the console.
      { label: "scratchpad save", reportFailure: false },
    ).then((result) => {
      this.inFlight = null;
      this.settle(result, sentText, sentAt);
    });
  }

  private settle(
    result: AtomCommandResult<ScratchpadWriteResult, unknown>,
    sentText: string,
    sentAt: number,
  ) {
    const current = this.state.local;
    if (current === null) return;
    if (result._tag === "Failure") {
      this.update({ saving: false, failed: true });
      if (this.mounted && this.timer === null) this.schedule(RETRY_DELAY_MS);
      return;
    }
    let local = confirmSave(current, sentText, result.value);
    const remote = this.state.remote;
    // Emissions that arrived while the save was out were skipped as unsaved edits. Show the
    // latest now, unless it is this save's own text.
    if (
      !local.dirty &&
      remote !== null &&
      this.arrivals > sentAt &&
      remote.revision !== result.value.revision
    ) {
      local = reconcileRemote(local, remote, this.threadKey);
    }
    if (!local.dirty) this.clearCopy(sentText);
    else if (this.mounted) this.keepCopy({ text: local.text, baseRevision: local.baseRevision });
    this.update({
      local,
      tooLarge: overCap(local.text),
      saving: false,
      failed: false,
      replacedNewer: this.state.replacedNewer || result.value.replacedNewer,
    });
    if (local.dirty && this.timer === null) this.send(!this.mounted);
  }

  /** Leaves a newer copy alone: another window or a remount may have stored it meanwhile. */
  private clearCopy(savedText: string) {
    // A write still pending holds this session's newest text, which the stored copy must match.
    this.writeCopy();
    if (readScratchpadLocalCopy(this.target)?.text === savedText) {
      clearScratchpadLocalCopy(this.target);
    }
  }

  /**
   * Saves pending edits first, so the server keeps them as the previous version. The pad is then
   * clean, so the command's own emission shows its result.
   */
  private async replace(command: ScratchpadThreadCommand, label: string) {
    if (this.replacing) return;
    this.replacing = true;
    try {
      this.flush();
      while (this.inFlight !== null) await this.inFlight;
      // Edits the server does not have, failing or over the cap, would be replaced and kept nowhere.
      if (this.state.local?.dirty !== false) return;
      const { environmentId, threadId } = this.target;
      const result = await runAtomCommand(
        this.registry,
        command,
        { environmentId, input: { threadId } },
        { label },
      );
      if (result._tag === "Failure") {
        void reportFailure(result);
        return;
      }
      // The previous version is no longer the text the overwrite notice offers to restore.
      this.update({ replacedNewer: false });
    } finally {
      this.replacing = false;
    }
  }

  private changeSettings(change: SettingsChange) {
    const key = "language" in change ? "language" : "agentAccess";
    const patch = (landed: boolean | null): Partial<SessionState> =>
      "language" in change
        ? { language: landed === null ? null : { value: change.language, landed } }
        : { agentAccess: landed === null ? null : { value: change.agentAccess, landed } };
    this.update(patch(false));
    const chosen = this.state[key];
    const { environmentId, threadId } = this.target;
    void runAtomCommand(
      this.registry,
      this.source.setSettings,
      { environmentId, input: { threadId, ...change } },
      { label: "scratchpad settings" },
    ).then((result) => {
      // A newer choice replaced this one; its own command settles it.
      if (this.state[key] !== chosen) return;
      if (result._tag === "Failure") {
        this.update(patch(null));
        void reportFailure(result);
        return;
      }
      // The pad never sends a state equal to the last one, so a choice it already shows gets
      // no reply.
      this.update(patch(this.state.remote?.[key] === chosen?.value ? null : true));
    });
  }
}

export function useScratchpadController(
  { environmentId, threadId }: ScratchpadTarget,
  source: ScratchpadSource = serverScratchpadSource,
): ScratchpadController {
  const registry = useContext(RegistryContext);
  const [session, setSession] = useState(
    () => new ScratchpadSession(registry, source, { environmentId, threadId }),
  );
  if (
    session.registry !== registry ||
    session.source !== source ||
    session.target.environmentId !== environmentId ||
    session.target.threadId !== threadId
  ) {
    setSession(new ScratchpadSession(registry, source, { environmentId, threadId }));
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the session owns the pad's subscription, save timers and pagehide; stopping it on a chat switch or unmount flushes unsaved edits to its own chat
  useEffect(() => session.start(), [session]);
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const { local, remote } = state;
  const saveState: ScratchpadSaveState = state.tooLarge
    ? "too_large"
    : state.saving
      ? "saving"
      : local?.dirty !== true
        ? "saved"
        : state.failed || remote === null
          ? "unsaved"
          : "saving";
  return {
    ready: local !== null,
    text: local?.text ?? "",
    language: state.language?.value ?? remote?.language ?? SCRATCHPAD_DEFAULT_LANGUAGE,
    agentAccess: state.agentAccess?.value ?? remote?.agentAccess ?? false,
    hasPrevious: remote?.hasPrevious ?? false,
    savePath: remote?.savePath ?? null,
    saveState,
    replacedNewer: state.replacedNewer,
    onTextChange: session.onTextChange,
    setLanguage: session.setLanguage,
    setAgentAccess: session.setAgentAccess,
    clear: session.clear,
    restorePrevious: session.restorePrevious,
    dismissNotice: session.dismissNotice,
  };
}
