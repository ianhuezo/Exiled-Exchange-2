import { OverlayController as X11OverlayController } from "electron-overlay-window";
import { HyprlandOverlay } from "../hyprland/HyprlandOverlay";
import { isHyprland } from "../hyprland/HyprlandIpc";

export const OverlayController = isHyprland
  ? HyprlandOverlay
  : X11OverlayController;
