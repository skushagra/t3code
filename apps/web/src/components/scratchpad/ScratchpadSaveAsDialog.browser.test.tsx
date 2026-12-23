import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  ScratchpadError,
  ThreadId,
  type ScratchpadSaveAsInput,
  type ScratchpadSaveAsResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ToastProvider } from "../ui/toast";
import { ScratchpadSaveAsDialog, type ScratchpadSaveAsSource } from "./ScratchpadSaveAsDialog";

const environmentId = EnvironmentId.make("scratchpad-save-as-test");
const threadId = ThreadId.make("thread-a");

/** A server that records each save and lists the folders in `/repo/`. */
function setup() {
  const save = vi.fn(
    (_target: { environmentId: EnvironmentId; input: ScratchpadSaveAsInput }) =>
      Effect.succeed({ path: "/repo/notes.md" }) as Effect.Effect<
        ScratchpadSaveAsResult,
        ScratchpadError
      >,
  );
  const listing = Atom.make(
    AsyncResult.success({
      parentPath: "/repo",
      entries: [{ name: "documents", fullPath: "/repo/documents" }],
    }),
  );
  const source: ScratchpadSaveAsSource = {
    save: {
      label: "save as",
      run: (_registry, target) => save(target),
      permissionAtom: () => Atom.make(true),
    },
    browse: () => listing,
  };
  const registry = AtomRegistry.make();
  return {
    save,
    dialog: () => (
      <RegistryContext.Provider value={registry}>
        <ToastProvider>
          <Dialog source={source} />
        </ToastProvider>
      </RegistryContext.Provider>
    ),
    [Symbol.dispose]: () => registry.dispose(),
  };
}

function Dialog({ source }: { source: ScratchpadSaveAsSource }) {
  const [open, setOpen] = useState(true);
  return (
    <ScratchpadSaveAsDialog
      open={open}
      onOpenChange={setOpen}
      environmentId={environmentId}
      threadId={threadId}
      defaultPath="/repo/notes.md"
      editorText="hello pad"
      source={source}
    />
  );
}

const sent = (overwrite: boolean, path = "/repo/notes.md") => ({
  environmentId,
  input: { threadId, path, overwrite, content: "hello pad" },
});

const exists = new ScratchpadError({ reason: "exists", message: "A file already exists." });
const title = () => page.getByText("Save scratchpad as");
const pathInput = () => page.getByRole("textbox", { name: "File path" });
const button = (name: string) => page.getByRole("button", { name, exact: true });

describe("ScratchpadSaveAsDialog", () => {
  it("prefills the suggested path and saves with overwrite false and the editor text", async () => {
    using test = setup();
    await using _screen = await render(test.dialog());
    await expect.element(title()).toBeVisible();
    await expect.element(pathInput()).toHaveValue("/repo/notes.md");

    await userEvent.click(button("Save"));

    await expect.poll(() => test.save.mock.calls).toEqual([[sent(false)]]);
  });

  it("a second click right after `exists` does not overwrite", async () => {
    using test = setup();
    test.save.mockReturnValueOnce(Effect.fail(exists));
    using now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    await using _screen = await render(test.dialog());

    await userEvent.click(button("Save"));
    await expect.element(page.getByText("Replace existing file?")).toBeVisible();
    // Save keeps its place, so a double-click's second click lands on it, disabled.
    await expect.element(button("Save")).toBeDisabled();
    await userEvent.click(button("Replace"));
    expect(test.save.mock.calls).toEqual([[sent(false)]]);

    now.mockReturnValue(1_400);
    await userEvent.click(button("Replace"));
    await expect.poll(() => test.save.mock.calls).toEqual([[sent(false)], [sent(true)]]);
  });

  it("an exists reply for a path that was since edited offers no Replace", async () => {
    using test = setup();
    let reply = () => {};
    test.save.mockReturnValueOnce(
      Effect.callback<ScratchpadSaveAsResult, ScratchpadError>((resume) => {
        reply = () => resume(Effect.fail(exists));
      }),
    );
    await using _screen = await render(test.dialog());

    await userEvent.click(button("Save"));
    await userEvent.fill(pathInput(), "/repo/other.md");
    reply();

    await expect.element(button("Save")).toBeEnabled();
    await expect.element(button("Replace")).not.toBeInTheDocument();
    await userEvent.click(button("Save"));
    await expect
      .poll(() => test.save.mock.calls)
      .toEqual([[sent(false)], [sent(false, "/repo/other.md")]]);
  });

  it("success closes the dialog and toasts 'Saved to <path>'", async () => {
    using test = setup();
    await using _screen = await render(test.dialog());

    await userEvent.click(button("Save"));

    await expect.element(page.getByText("Saved to /repo/notes.md")).toBeVisible();
    await expect.element(title()).not.toBeInTheDocument();
  });

  it("another error shows its message inline and keeps the dialog open", async () => {
    using test = setup();
    test.save.mockReturnValueOnce(
      Effect.fail(new ScratchpadError({ reason: "invalid_path", message: "Enter a full path." })),
    );
    await using _screen = await render(test.dialog());

    await userEvent.click(button("Save"));

    await expect.element(page.getByRole("alert")).toHaveTextContent("Enter a full path.");
    await expect.element(title()).toBeVisible();
  });

  it("Tab completes the folder being typed", async () => {
    using test = setup();
    await using _screen = await render(test.dialog());
    await userEvent.fill(pathInput(), "/repo/doc");

    await userEvent.keyboard("{Tab}");

    await expect.element(pathInput()).toHaveValue("/repo/documents/");
  });
});
