import { EventEmitter } from "node:events";
import type { BrowserWindow, Point, Rectangle } from "electron";
import {
  hyprBatch,
  hyprEvents,
  hyprJson,
  hyprRequest,
  toAddress,
  type HyprClient,
} from "./HyprlandIpc";

const sleep = async (ms: number) =>
  await new Promise((resolve) => setTimeout(resolve, ms));

function toRect(client: Pick<HyprClient, "at" | "size">): Rectangle {
  return {
    x: client.at[0],
    y: client.at[1],
    width: client.size[0],
    height: client.size[1],
  };
}

class HyprlandOverlayController {
  readonly events = new EventEmitter();
  targetBounds: Rectangle = { x: 0, y: 0, width: 0, height: 0 };
  targetAddress?: string;
  targetHasFocus = false;
  private window?: BrowserWindow;
  private title = "";
  private overlayRequested = false;
  private stayFocusedLifted = false;
  private showToken = 0;

  attachByTitle(
    window: BrowserWindow | undefined,
    title: string,
    _options?: unknown,
  ) {
    this.window = window;
    this.title = title;

    hyprEvents.on("activewindowv2", async () => {
      await this.sync();
    });
    hyprEvents.on("fullscreen", async () => {
      await this.sync();
    });
    hyprEvents.on("windowtitlev2", (data: string) => {
      if (data.slice(data.indexOf(",") + 1) === this.title) this.sync();
    });
    hyprEvents.on("closewindow", (address: string) => {
      if (toAddress(address) !== this.targetAddress) return;
      this.targetAddress = undefined;
      this.targetHasFocus = false;
      this.hideOverlay();
      this.events.emit("detach");
    });
    hyprEvents.start();
    this.sync();
  }

  activateOverlay() {
    if (!this.window) {
      throw new Error("You are using the library in tracking mode");
    }
    this.overlayRequested = true;
    this.showOverlay(++this.showToken).catch(() => undefined);
  }

  focusTarget() {
    this.hideOverlay();
    if (this.targetAddress) {
      hyprRequest(`dispatch focuswindow address:${this.targetAddress}`).catch(
        () => undefined,
      );
    }
  }

  async cursorInTarget(): Promise<Point> {
    const cursor = await hyprJson<Point>("cursorpos");
    return {
      x: cursor.x - this.targetBounds.x,
      y: cursor.y - this.targetBounds.y,
    };
  }

  screenshot(): Buffer {
    throw new Error("Not implemented on your platform.");
  }

  private hideOverlay() {
    this.overlayRequested = false;
    this.showToken++;
    if (this.window?.isVisible()) this.window.hide();
    if (this.stayFocusedLifted && this.targetAddress) {
      hyprRequest(
        `dispatch setprop address:${this.targetAddress} stay_focused unset`,
      ).catch(() => undefined);
    }
    this.stayFocusedLifted = false;
  }

  private async sync() {
    const active = await hyprJson<Partial<HyprClient>>("activewindow").catch(
      () => ({}) as Partial<HyprClient>,
    );

    if (active.pid === process.pid) {
      this.overlayRequested = false;
      this.setTargetFocus(false);
    } else if (active.address && active.title === this.title) {
      const isAttached = active.address === this.targetAddress;
      this.targetAddress = active.address;
      this.targetBounds = toRect(active as HyprClient);
      if (!isAttached) {
        this.events.emit("attach", {
          hasAccess: undefined,
          isFullscreen: Boolean(active.fullscreen),
          ...this.targetBounds,
        });
      }
      if (!this.overlayRequested) this.hideOverlay();
      this.setTargetFocus(true);
    } else {
      this.setTargetFocus(false);
      if (!this.overlayRequested) this.hideOverlay();
    }
  }

  private setTargetFocus(hasFocus: boolean) {
    this.targetHasFocus = hasFocus;
    this.events.emit(hasFocus ? "focus" : "blur");
  }

  private async showOverlay(token: number) {
    const window = this.window!;
    const clients = await hyprJson<HyprClient[]>("clients");
    const target = clients.find((c) => c.address === this.targetAddress);
    if (target) this.targetBounds = toRect(target);
    if (token !== this.showToken) return;

    const { x, y, width, height } = this.targetBounds;
    if (width && height) window.setBounds({ x, y, width, height });
    if (!window.isVisible()) window.show();

    const overlay = await this.findOverlay(token);
    if (!overlay || token !== this.showToken) return;

    const commands: string[] = [];
    if (!overlay.floating) {
      commands.push(`dispatch setfloating address:${overlay.address}`);
    }
    if (!overlay.pinned) {
      commands.push(`dispatch pin address:${overlay.address}`);
    }
    if (width && height) {
      commands.push(
        `dispatch resizewindowpixel exact ${width} ${height},address:${overlay.address}`,
        `dispatch movewindowpixel exact ${x} ${y},address:${overlay.address}`,
      );
    }
    if (this.targetAddress) {
      commands.push(
        `dispatch setprop address:${this.targetAddress} stay_focused 0`,
      );
      this.stayFocusedLifted = true;
    }
    commands.push(
      `dispatch setprop address:${overlay.address} no_focus 0`,
      `dispatch focuswindow address:${overlay.address}`,
    );
    await hyprBatch(commands);
  }

  private async findOverlay(token: number) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const clients = await hyprJson<HyprClient[]>("clients");
      const overlay = clients.find(
        (c) => c.pid === process.pid && c.mapped && !c.hidden,
      );
      if (overlay || token !== this.showToken) return overlay;
      await sleep(10);
    }
    return undefined;
  }
}

export const HyprlandOverlay = new HyprlandOverlayController();
