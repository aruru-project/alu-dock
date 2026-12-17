import { ProcessTerminal, TuiMainScreen, type Component, type Focusable, type Terminal } from "@earendil-works/pi-tui";
import type { DockClient } from "../control/dock-client.js";
import { modelKey, withoutHiddenModels } from "../control/model-visibility.js";
import { PERSISTENT_CAPABILITY, type ModelRef } from "../control/protocol.js";
import { parseTerminalMouseEvent } from "./mouse-input.js";
import { persistentModelHint } from "./persistent.js";
import { SearchablePicker } from "./searchable-picker.js";

export interface StartingModel { persistent: boolean; model?: ModelRef }

/** Only the explicit Persistent action needs the extra capabilities or the model catalog. */
export function choosePersistentModel(
  client: Pick<DockClient, "ping" | "modelVisibility">,
  terminal?: Terminal,
  retry?: StartingModel,
): Promise<StartingModel | undefined> {
  return runNewWorkPicker(terminal, (rows, redraw, finish) => {
    let active = true;
    const previous = retry?.model ? `${retry.model.provider}/${retry.model.id}` : "Pi default";
    const picker = new SearchablePicker([], {
      title: retry ? "Persistent unavailable · choose again" : "Choose a model for Persistent",
      body: retry ? `${previous} doesn't support Persistent. Choose another model or regular mode.` : "Checking Persistent support…",
      maxRows: rows,
      requestRender: redraw,
    });
    const regular = { value: "regular", label: "Use regular mode", description: previous };
    const useDefault = { value: "default", label: retry && !retry.model ? "Retry Pi default" : "Pi default", description: "checked at startup" };
    const models = new Map<string, ModelRef>();
    picker.setEmptyText("Checking support… Esc cancels");
    picker.onCancel = () => finish();
    picker.onSelect = ({ value }) => {
      if (value === regular.value) finish({ persistent: false, model: retry?.model });
      else finish({ persistent: true, model: models.get(value) });
    };

    async function load(): Promise<void> {
      const host = await client.ping().catch(() => undefined);
      if (!active) return;
      picker.setEmptyText("No match · clear search or Esc to cancel");
      if (!host?.capabilities.includes(PERSISTENT_CAPABILITY)) {
        picker.setBody(host ? "Persistent isn't available here. Choose regular mode or Esc to cancel." : "Couldn't check support. Choose regular mode or Esc to cancel.");
        picker.replaceItems([regular]);
        return;
      }
      // The default is usable while the catalog is still loading. The Host validates the actual model.
      if (!retry) picker.setBody("Loading supported models… Pi checks its default at startup.");
      const options = retry ? [useDefault, regular] : [useDefault];
      picker.replaceItems(options);
      const result = await client.modelVisibility().catch(() => undefined);
      if (!active) return;
      if (!result) {
        picker.setBody("Couldn't load models. Try Pi default or Esc to cancel.");
        return;
      }
      if (!retry) picker.setBody(`Showing ${result.truncated ? "some " : ""}supported models. Pi checks its default at startup.`);
      for (const model of withoutHiddenModels(result, result.hidden).models) {
        if (!model.persistent) continue;
        const value = modelKey(model);
        models.set(value, { provider: model.provider, id: model.id });
        options.push({ value, label: `${model.provider}/${model.id}`, description: `${persistentModelHint(model)} · ${model.name}` });
      }
      picker.replaceItems(options);
    }
    return { surface: picker, load, dispose: () => { active = false; } };
  });
}

/** Hub lends its terminal; direct commands and creation retries restore the shell before Work. */
export async function runNewWorkPicker<T>(
  terminal: Terminal | undefined,
  create: (rows: () => number, redraw: () => void, finish: (value?: T) => void) => {
    surface: Component & Focusable;
    load(): Promise<void>;
    dispose(): void;
  },
): Promise<T | undefined> {
  const term = terminal ?? new ProcessTerminal();
  const tui = new TuiMainScreen(term);
  let finish!: (value?: T) => void;
  const choice = new Promise<T | undefined>(resolve => { finish = resolve; });
  const picker = create(() => term.rows, () => tui.requestRender(), finish);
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
