import { spawnSync } from "node:child_process";
import { app } from "electron";
import { hyprBatch, hyprEvents, hyprJson, type HyprBind } from "./HyprlandIpc";
import { HyprlandOverlay } from "./HyprlandOverlay";
import type { Logger } from "../RemoteLogger";

const EVENT_PREFIX = "ee2:";

const MODS: Record<string, string> = {
  Ctrl: "CTRL",
  Shift: "SHIFT",
  Alt: "ALT",
};

const MOD_MASKS: Record<string, number> = {
  SHIFT: 1,
  CTRL: 4,
  ALT: 8,
};

const KEYSYMS: Record<string, string> = {
  Backspace: "BackSpace",
  Enter: "Return",
  CapsLock: "Caps_Lock",
  Space: "space",
  PageUp: "Prior",
  PageDown: "Next",
  ArrowLeft: "Left",
  ArrowUp: "Up",
  ArrowRight: "Right",
  ArrowDown: "Down",
  NumpadMultiply: "KP_Multiply",
  NumpadAdd: "KP_Add",
  NumpadSubtract: "KP_Subtract",
  NumpadDecimal: "KP_Decimal",
  NumpadDivide: "KP_Divide",
  Semicolon: "semicolon",
  Equal: "equal",
  Comma: "comma",
  Minus: "minus",
  Period: "period",
  Slash: "slash",
  Backquote: "grave",
  BracketLeft: "bracketleft",
  Backslash: "backslash",
  BracketRight: "bracketright",
  Quote: "apostrophe",
};

export interface HyprBindEntry {
  flags: "bind" | "bindn";
  combo: string;
  label: string;
  run: () => void;
}

export function toHyprCombo(shortcut: string) {
  const keys = shortcut.split(" + ");
  const mods = keys.filter((key) => key in MODS).map((key) => MODS[key]);
  const key = keys.find((key) => !(key in MODS)) ?? "";
  const keysym =
    KEYSYMS[key] ??
    (key.startsWith("Numpad")
      ? `KP_${key.slice("Numpad".length)}`
      : key.toLowerCase());
  return `${mods.join(" ")}, ${keysym}`;
}

function comboId(combo: string) {
  const [mods, key] = combo.split(", ");
  const mask = mods
    .split(" ")
    .filter(Boolean)
    .reduce((mask, mod) => mask | MOD_MASKS[mod], 0);
  return `${mask}|${key.toLowerCase()}`;
}

function maskToMods(mask: number) {
  return Object.entries(MOD_MASKS)
    .filter(([, bit]) => mask & bit)
    .map(([mod]) => mod)
    .join(" ");
}

export async function sendKeys(shortcuts: string[]) {
  const window = HyprlandOverlay.targetAddress
    ? `, address:${HyprlandOverlay.targetAddress}`
    : "";
  return await hyprBatch(
    shortcuts.map(
      (shortcut) => `dispatch sendshortcut ${toHyprCombo(shortcut)}${window}`,
    ),
  );
}

export class HyprlandShortcuts {
  private bound: string[] = [];
  private handlers = new Map<string, () => void>();
  private entries: HyprBindEntry[] = [];
  private boundEntries?: HyprBindEntry[];
  private enabled = false;
  private generation = 0;
  private pending: Promise<void>;

  constructor(private logger: Logger) {
    hyprEvents.on("custom", (data: string) => {
      if (HyprlandOverlay.targetHasFocus) this.handlers.get(data)?.();
    });
    hyprEvents.on("configreloaded", () => {
      this.bound = [];
      this.handlers.clear();
      this.boundEntries = undefined;
      this.update();
    });
    HyprlandOverlay.events.on("focus", () => {
      this.update();
    });
    HyprlandOverlay.events.on("blur", () => {
      this.update();
    });
    hyprEvents.start();
    app.on("will-quit", () => {
      this.unbindSync();
    });
    this.pending = this.removeStale().catch(this.logError);
  }

  register(entries: HyprBindEntry[]) {
    this.entries = entries;
    this.enabled = true;
    this.update();
  }

  unregister() {
    this.enabled = false;
    this.update();
  }

  private update() {
    this.pending = this.pending
      .then(async () => {
        await this.apply();
      })
      .catch(this.logError);
  }

  private async apply() {
    if (!this.enabled || !HyprlandOverlay.targetHasFocus) {
      this.boundEntries = undefined;
      if (this.bound.length) await this.unbind();
      return;
    }
    if (this.boundEntries === this.entries) return;

    await this.unbind();
    this.boundEntries = this.entries;
    await this.bind(this.entries);
  }

  private async bind(entries: HyprBindEntry[]) {
    const generation = ++this.generation;
    const taken = new Set(
      (await hyprJson<HyprBind[]>("binds"))
        .filter((bind) => !bind.arg.startsWith(EVENT_PREFIX))
        .map((bind) => `${bind.modmask}|${bind.key.toLowerCase()}`),
    );

    const commands: string[] = [];
    entries.forEach((entry, index) => {
      if (taken.has(comboId(entry.combo))) {
        this.logger.write(
          `error [Shortcuts] Failed to register a shortcut "${entry.label}". It is already bound in Hyprland.`,
        );
        return;
      }
      const name = `${EVENT_PREFIX}${generation}:${index}`;
      this.handlers.set(name, entry.run);
      this.bound.push(entry.combo);
      commands.push(`keyword ${entry.flags} ${entry.combo}, event, ${name}`);
    });
    await hyprBatch(commands);
  }

  private async unbind() {
    this.handlers.clear();
    const commands = this.bound.map((combo) => `keyword unbind ${combo}`);
    this.bound = [];
    await hyprBatch(commands);
  }

  private async removeStale() {
    const stale = (await hyprJson<HyprBind[]>("binds")).filter(
      (bind) =>
        bind.dispatcher === "event" && bind.arg.startsWith(EVENT_PREFIX),
    );
    await hyprBatch(
      stale.map(
        (bind) => `keyword unbind ${maskToMods(bind.modmask)}, ${bind.key}`,
      ),
    );
  }

  private unbindSync() {
    if (!this.bound.length) return;
    spawnSync(
      "hyprctl",
      [
        "--batch",
        this.bound.map((combo) => `keyword unbind ${combo}`).join(";"),
      ],
      { timeout: 1000 },
    );
    this.bound = [];
  }

  private logError = (error: unknown) => {
    this.logger.write(`error [Shortcuts] Hyprland: ${String(error)}`);
  };
}
