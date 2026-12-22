import { SPACE_SWITCH_KEYBINDING_COMMANDS } from "@t3tools/contracts";
import { cycleSpaceKey } from "@t3tools/client-runtime/state/spaces";
import type { AnyRouter } from "@tanstack/react-router";
import type { AtomRegistry } from "effect/reactivity";

import { switchToSpaceKey } from "../state/spaceSwitch";
import { readSpaceState } from "../state/spaces";
import { type CommandHandler, type CommandHandlers, registerCommands } from "./dispatcher";

/** Workspace switching commands. All ship unbound; users assign keys in Settings. */
export function installSpaceCommands(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const run =
    (pick: () => string | null): CommandHandler =>
    (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      const key = pick();
      if (key !== null) switchToSpaceKey(registry, router, key);
    };
  const cycle = (step: 1 | -1) =>
    run(() => {
      const { switcherSpaces, current } = readSpaceState(registry);
      return cycleSpaceKey(
        switcherSpaces.map((space) => space.key),
        current?.key ?? null,
        step,
      );
    });

  const commands: CommandHandlers = { "space.next": cycle(1), "space.previous": cycle(-1) };
  SPACE_SWITCH_KEYBINDING_COMMANDS.forEach((command, index) => {
    commands[command] = run(() => readSpaceState(registry).switcherSpaces[index]?.key ?? null);
  });
  return registerCommands(commands);
}
