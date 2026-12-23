import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  ThreadId,
  type ScratchpadState,
  type ScratchpadThreadInput,
  type ScratchpadWriteInput,
  type ScratchpadWriteResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import { isMacPlatform } from "~/lib/utils";
import { DiffWorkerPoolProvider } from "../DiffWorkerPoolProvider";
import { ScratchpadView } from "./ScratchpadPanel";
import { type ScratchpadSource, useScratchpadController } from "./useScratchpadController";

const environmentId = EnvironmentId.make("scratchpad-panel-test");
const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");
const copyKey = (threadId: string) => `t3:scratchpad:${environmentId}:${threadId}`;

type PadResult = AsyncResult.AsyncResult<ScratchpadState>;

/** A server that streams each chat's pad from a writable atom and records the commands sent. */
function setup() {
  for (const threadId of [threadA, threadB]) localStorage.removeItem(copyKey(threadId));
  const pads = Atom.family((_threadId: string) =>
    Atom.make<PadResult>(AsyncResult.initial()).pipe(Atom.keepAlive),
  );
  const write = vi.fn(
    (_input: { environmentId: EnvironmentId; input: ScratchpadWriteInput }) =>
      Effect.succeed<ScratchpadWriteResult>({
        revision: "rev-saved",
        replacedNewer: false,
      }) as Effect.Effect<ScratchpadWriteResult>,
  );
  const restore = vi.fn(
    (_input: { environmentId: EnvironmentId; input: ScratchpadThreadInput }) => Effect.void,
  );
  const source: ScratchpadSource = {
    live: ({ input }) => pads(input.threadId),
    write: { label: "write", run: (_registry, input) => write(input) },
    clear: { label: "clear", run: () => Effect.void },
    restorePrevious: { label: "restore", run: (_registry, input) => restore(input) },
    setSettings: { label: "settings", run: () => Effect.void },
  };
  const registry = AtomRegistry.make();
  return {
    registry,
    write,
    restore,
    /** Renders the pad of `threadId` as the right panel would. */
    panel: (threadId = threadA, canWrite = true) => (
      <RegistryContext.Provider value={registry}>
        <Pad threadId={threadId} source={source} canWrite={canWrite} />
      </RegistryContext.Provider>
    ),
    /** With the app's highlighting workers, which the editor waits for before it opens. */
    highlightedPanel: () => (
      <RegistryContext.Provider value={registry}>
        <DiffWorkerPoolProvider>
          <Pad threadId={threadA} source={source} canWrite />
        </DiffWorkerPoolProvider>
      </RegistryContext.Provider>
    ),
    emit: (
      threadId: ThreadId,
      content: string,
      revision: string,
      hasPrevious = false,
      agentAccess = false,
    ) =>
      act(() =>
        registry.set(
          pads(threadId),
          AsyncResult.success({
            threadId,
            content,
            revision,
            language: "markdown",
            agentAccess,
            savePath: null,
            hasPrevious,
          }),
        ),
      ),
    [Symbol.dispose]() {
      registry.dispose();
      for (const threadId of [threadA, threadB]) localStorage.removeItem(copyKey(threadId));
    },
  };
}

function Pad(props: { threadId: ThreadId; source: ScratchpadSource; canWrite: boolean }) {
  const { threadId } = props;
  const pad = useScratchpadController({ environmentId, threadId }, props.source);
  return (
    <ScratchpadView pad={pad} canWrite={props.canWrite} chatKey={`${environmentId}:${threadId}`} />
  );
}

function editor() {
  for (const element of document.querySelectorAll("*")) {
    const content = element.shadowRoot?.querySelector<HTMLElement>("[data-content]");
    if (content) return content;
  }
  return null;
}

async function showsText(text: string) {
  await expect.poll(() => editor()?.textContent ?? "").toContain(text);
}

/** Puts the caret at the end of the pad, before fake timers so the editor settles first. */
async function focusEnd() {
  await expect.poll(() => editor()?.getAttribute("contenteditable")).toBe("true");
  await userEvent.click(editor()!);
  await userEvent.keyboard(
    isMacPlatform(navigator.platform) ? "{Meta>}{ArrowDown}{/Meta}" : "{Control>}{End}{/Control}",
  );
}

const undo = () =>
  userEvent.keyboard(
    isMacPlatform(navigator.platform) ? "{Meta>}z{/Meta}" : "{Control>}z{/Control}",
  );

const sent = (threadId: ThreadId, content: string, baseRevision: string) => ({
  environmentId,
  input: { threadId, content, baseRevision },
});

describe("ScratchpadPanel", () => {
  it("typing saves once, 500 ms after the last keystroke, with the base revision", async () => {
    using test = setup();
    await using _screen = await render(test.panel());
    await test.emit(threadA, "hello", "rev-1");
    await showsText("hello");
    await focusEnd();
    using _timers = fakeTimers();

    await userEvent.keyboard("x");
    await vi.advanceTimersByTimeAsync(300);
    await userEvent.keyboard("y");
    await vi.advanceTimersByTimeAsync(499);
    expect(test.write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(test.write).toHaveBeenCalledExactlyOnceWith(sent(threadA, "helloxy", "rev-1"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(test.write).toHaveBeenCalledOnce();
  });

  it("a remote update replaces the text while clean and is ignored while edits are unsaved", async () => {
    using test = setup();
    await using _screen = await render(test.panel());
    await test.emit(threadA, "one", "rev-1");
    await showsText("one");
    await test.emit(threadA, "two", "rev-2");
    await showsText("two");
    await focusEnd();
    using _timers = fakeTimers();

    await userEvent.keyboard("x");
    await test.emit(threadA, "three", "rev-3");
    expect(editor()?.textContent).toContain("twox");
    await vi.advanceTimersByTimeAsync(500);

    expect(test.write).toHaveBeenCalledExactlyOnceWith(sent(threadA, "twox", "rev-2"));
    expect(editor()?.textContent).not.toContain("three");
  });

  it("switching threadId with a pending edit saves it to the old thread, not the new one", async () => {
    using test = setup();
    test.write.mockReturnValue(Effect.never);
    const storedCopy = (threadId: ThreadId) => JSON.parse(localStorage.getItem(copyKey(threadId))!);
    await using screen = await render(test.panel());
    await test.emit(threadA, "alpha", "rev-a");
    await showsText("alpha");
    await focusEnd();
    using _timers = fakeTimers();

    await userEvent.keyboard("x");
    await userEvent.keyboard("y");
    // Copies are stored at most every 250 ms; the switch stores the held-back one at once.
    expect(storedCopy(threadA)).toEqual({ text: "alphax", baseRevision: "rev-a" });
    await screen.rerender(test.panel(threadB));
    expect(storedCopy(threadA)).toEqual({ text: "alphaxy", baseRevision: "rev-a" });
    await test.emit(threadB, "beta", "rev-b");

    expect(test.write).toHaveBeenCalledExactlyOnceWith(sent(threadA, "alphaxy", "rev-a"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(test.write).toHaveBeenCalledOnce();
    await showsText("beta");
  });

  it("a leftover local copy is shown and saved on mount", async () => {
    using test = setup();
    localStorage.setItem(
      copyKey(threadA),
      JSON.stringify({ text: "left over", baseRevision: "rev-0" }),
    );
    await using _screen = await render(test.panel());
    await showsText("left over");

    await test.emit(threadA, "server text", "rev-1");

    expect(test.write).toHaveBeenCalledExactlyOnceWith(sent(threadA, "left over", "rev-0"));
    await expect.poll(() => localStorage.getItem(copyKey(threadA))).toBeNull();
    await showsText("left over");
  });

  it("text over 1 MB shows 'Too large to keep (1 MB max). Trim it or Save as a file.' and sends no save", async () => {
    using test = setup();
    // 10,486 lines of 100 bytes: just over 1 MB.
    const tooLarge = `${"x".repeat(99)}\n`.repeat(10_486);
    const copy = JSON.stringify({ text: tooLarge, baseRevision: "rev-0" });
    localStorage.setItem(copyKey(threadA), copy);
    await using screen = await render(test.panel());
    await test.emit(threadA, "small", "rev-1", true);

    await expect
      .element(screen.getByText("Too large to keep (1 MB max). Trim it or Save as a file."))
      .toBeVisible();
    // Either would replace text the server never got.
    await expect.element(screen.getByRole("button", { name: "Clear" })).toBeDisabled();
    await expect
      .element(screen.getByRole("button", { name: "Restore previous version" }))
      .toBeDisabled();
    using _timers = fakeTimers();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(test.write).not.toHaveBeenCalled();
    expect(localStorage.getItem(copyKey(threadA))).toBe(copy);
  });

  it("losing write access mid-edit loses no text, before or after the save", async () => {
    using test = setup();
    await using screen = await render(test.panel());
    await test.emit(threadA, "hello", "rev-1");
    await showsText("hello");
    await focusEnd();
    using _timers = fakeTimers();

    await userEvent.keyboard("x");
    await screen.rerender(test.panel(threadA, false));
    await screen.rerender(test.panel(threadA, true));
    await userEvent.keyboard("y");
    await vi.advanceTimersByTimeAsync(500);
    expect(test.write).toHaveBeenLastCalledWith(sent(threadA, "helloxy", "rev-1"));

    await screen.rerender(test.panel(threadA, false));
    await expect.poll(() => editor()?.getAttribute("contenteditable")).not.toBe("true");
    await showsText("helloxy");
    await screen.rerender(test.panel(threadA, true));
    await focusEnd();
    await userEvent.keyboard("z");
    await vi.advanceTimersByTimeAsync(500);
    expect(test.write).toHaveBeenLastCalledWith(sent(threadA, "helloxyz", "rev-saved"));
  });

  it("a replacedNewer result shows 'Your edits replaced newer changes.' and Restore calls restorePrevious", async () => {
    using test = setup();
    test.write.mockReturnValue(Effect.succeed({ revision: "rev-2", replacedNewer: true }));
    await using screen = await render(test.panel());
    await test.emit(threadA, "hello", "rev-1");
    await showsText("hello");
    await focusEnd();
    using _timers = fakeTimers();

    await userEvent.keyboard("x");
    await vi.advanceTimersByTimeAsync(500);
    await expect.element(screen.getByText("Your edits replaced newer changes.")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Restore", exact: true }));

    await expect
      .poll(() => test.restore.mock.calls)
      .toEqual([[{ environmentId, input: { threadId: threadA } }]]);
  });

  it("Undo in the editor brings back the text Clear removed, and saves it", async () => {
    using test = setup();
    await using screen = await render(test.highlightedPanel());
    await test.emit(threadA, "hello", "rev-1");
    // The editor opens once the highlighting workers start, which is slow on a busy machine.
    await expect
      .poll(() => editor()?.getAttribute("contenteditable"), { timeout: 10_000 })
      .toBe("true");
    await showsText("hello");
    await focusEnd();

    await userEvent.click(screen.getByRole("button", { name: "Clear" }));
    // The server's state after Clear.
    await test.emit(threadA, "", "rev-cleared", true);
    await expect.poll(() => editor()?.textContent ?? "").not.toContain("hello");
    await focusEnd();
    await undo();

    await showsText("hello");
    await expect
      .poll(() => test.write.mock.calls)
      .toEqual([[sent(threadA, "hello", "rev-cleared")]]);
  });

  it("a sharing switch toggled back settles without a reply, so a later change from elsewhere shows", async () => {
    using test = setup();
    await using screen = await render(test.panel());
    await test.emit(threadA, "hello", "rev-1");
    const share = screen.getByRole("switch", { name: "Share with agent" });
    // Unstyled here, so the switch has no size to click; the keyboard toggles it the same way.
    share.element().focus();
    await userEvent.keyboard(" ");
    await expect.element(share).toBeChecked();
    await userEvent.keyboard(" ");
    await expect.element(share).not.toBeChecked();

    // The server sends nothing for the two toggles, which left the pad as it was; then
    // another window shares it.
    await test.emit(threadA, "hello", "rev-1", false, true);

    await expect.element(share).toBeChecked();
  });

  it("an agent write that lands after the user's save but before its response is shown once the save confirms", async () => {
    using test = setup();
    let respond = (_result: ScratchpadWriteResult) => {};
    test.write.mockReturnValue(
      Effect.promise(
        () =>
          new Promise<ScratchpadWriteResult>((resolve) => {
            respond = resolve;
          }),
      ),
    );
    await using _screen = await render(test.panel());
    await test.emit(threadA, "hello", "rev-1");
    await showsText("hello");
    await focusEnd();
    using _timers = fakeTimers();

    await userEvent.keyboard("x");
    await vi.advanceTimersByTimeAsync(500);
    expect(test.write).toHaveBeenCalledOnce();
    // The save's own echo, then the agent's write, both while the save is unanswered.
    await test.emit(threadA, "hellox", "rev-2");
    await test.emit(threadA, "agent note", "rev-3");
    expect(editor()?.textContent).toContain("hellox");

    await act(() => respond({ revision: "rev-2", replacedNewer: false }));

    await showsText("agent note");
  });
});
