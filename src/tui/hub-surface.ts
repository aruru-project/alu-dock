import { ProcessTerminal, TuiMainScreen, type Component, type Focusable, type Terminal, type TUI } from "@earendil-works/pi-tui";
import { parseTerminalMouseEvent } from "./mouse-input.js";

/** Hub lends its terminal; direct commands and creation retries restore the shell before Work. */
export async function runHubSurface<T>(
  terminal: Terminal | undefined,
  create: (tui: TUI, finish: (value?: T) => void) => {
    surface: Component & Focusable;
    load(): Promise<void>;
    dispose(): void;
  },
): Promise<T | undefined> {
  const term = terminal ?? new ProcessTerminal();
  const tui = new TuiMainScreen(term);
  let finish!: (value?: T) => void;
  const choice = new Promise<T | undefined>(resolve => { finish = resolve; });
  const picker = create(tui, finish);
  const signal = () => finish();
  process.once("SIGINT", signal); process.once("SIGTERM", signal);
  const removeMouse = tui.addInputListener(data => {
    const mouse = parseTerminalMouseEvent(data);
    if (!mouse) return undefined;
    if (mouse.kind === "wheel") picker.surface.handleInput?.(mouse.direction === "up" ? "\x1b[A" : "\x1b[B");
    return { consume: true };
  });
  try {
    if (!terminal) term.write("\x1b[?1049h");
    term.clearScreen(); tui.addChild(picker.surface); tui.setFocus(picker.surface); tui.start();
    void picker.load();
    return await choice;
  } finally {
    picker.dispose(); removeMouse(); tui.stop();
    process.off("SIGINT", signal); process.off("SIGTERM", signal);
    if (!terminal) term.write("\x1b[?1049l");
  }
}
