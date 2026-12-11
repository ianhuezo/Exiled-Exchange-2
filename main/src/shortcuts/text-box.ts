import { uIOhook, UiohookKey as Key } from "uiohook-napi";
import process from "process";
import { isHyprland } from "../hyprland/HyprlandIpc";
import { sendKeys } from "../hyprland/HyprlandShortcuts";
import type { HostClipboard } from "./HostClipboard";
import type { OverlayWindow } from "../windowing/OverlayWindow";

const PLACEHOLDER_LAST = "@last";
const AUTO_CLEAR = [
  "#", // Global
  "%", // Party
  "@", // Whisper
  "$", // Trade
  "&", // Guild
  "/", // Command
];

export function typeInChat(
  text: string,
  send: boolean,
  clipboard: HostClipboard,
) {
  if (isHyprland) {
    typeInChatHyprland(text, send, clipboard);
    return;
  }

  clipboard.restoreShortly((clipboard) => {
    const modifiers = process.platform === "darwin" ? [Key.Meta] : [Key.Ctrl];

    if (text.startsWith(PLACEHOLDER_LAST)) {
      text = text.slice(`${PLACEHOLDER_LAST} `.length);
      clipboard.writeText(text);
      uIOhook.keyTap(Key.Enter, modifiers);
    } else if (text.endsWith(PLACEHOLDER_LAST)) {
      text = text.slice(0, -PLACEHOLDER_LAST.length);
      clipboard.writeText(text);
      uIOhook.keyTap(Key.Enter, modifiers);
      uIOhook.keyTap(Key.Home);
      // press twice to focus input when using controller
      uIOhook.keyTap(Key.Home);
      uIOhook.keyTap(Key.Delete);
    } else {
      clipboard.writeText(text);
      uIOhook.keyTap(Key.Enter);
      if (!AUTO_CLEAR.includes(text[0])) {
        uIOhook.keyTap(Key.A, modifiers);
      }
    }

    uIOhook.keyTap(Key.V, modifiers);

    if (send) {
      uIOhook.keyTap(Key.Enter);
      // restore the last chat
      uIOhook.keyTap(Key.Enter);
      uIOhook.keyTap(Key.ArrowUp);
      uIOhook.keyTap(Key.ArrowUp);
      uIOhook.keyTap(Key.Escape);
    }
  });
}

export function stashSearch(
  text: string,
  clipboard: HostClipboard,
  overlay: OverlayWindow,
) {
  if (isHyprland) {
    stashSearchHyprland(text, clipboard, overlay);
    return;
  }

  clipboard.restoreShortly((clipboard) => {
    overlay.assertGameActive();
    clipboard.writeText(text);
    uIOhook.keyTap(Key.F, [Key.Ctrl]);

    uIOhook.keyTap(Key.V, [
      process.platform === "darwin" ? Key.Meta : Key.Ctrl,
    ]);
    uIOhook.keyTap(Key.Enter);
  });
}

function typeInChatHyprland(
  text: string,
  send: boolean,
  clipboard: HostClipboard,
) {
  clipboard.restoreShortlyWayland(async (writeText) => {
    const keys: string[] = [];

    if (text.startsWith(PLACEHOLDER_LAST)) {
      text = text.slice(`${PLACEHOLDER_LAST} `.length);
      keys.push("Ctrl + Enter");
    } else if (text.endsWith(PLACEHOLDER_LAST)) {
      text = text.slice(0, -PLACEHOLDER_LAST.length);
      keys.push("Ctrl + Enter", "Home", "Home", "Delete");
    } else {
      keys.push("Enter");
      if (!AUTO_CLEAR.includes(text[0])) {
        keys.push("Ctrl + A");
      }
    }

    keys.push("Ctrl + V");

    if (send) {
      keys.push("Enter", "Enter", "ArrowUp", "ArrowUp", "Escape");
    }

    await writeText(text);
    await sendKeys(keys);
  });
}

function stashSearchHyprland(
  text: string,
  clipboard: HostClipboard,
  overlay: OverlayWindow,
) {
  clipboard.restoreShortlyWayland(async (writeText) => {
    overlay.assertGameActive();
    await writeText(text);
    await sendKeys(["Ctrl + F", "Ctrl + V", "Enter"]);
  });
}
