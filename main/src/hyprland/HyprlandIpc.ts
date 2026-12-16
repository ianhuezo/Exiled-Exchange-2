import net from "node:net";
import path from "node:path";
import { EventEmitter } from "node:events";
import { app } from "electron";

export const isHyprland =
  process.platform === "linux" &&
  Boolean(process.env.HYPRLAND_INSTANCE_SIGNATURE) &&
  Boolean(process.env.WAYLAND_DISPLAY) &&
  app.commandLine.getSwitchValue("ozone-platform") !== "x11";

const SOCKET_DIR = path.join(
  process.env.XDG_RUNTIME_DIR ?? "",
  "hypr",
  process.env.HYPRLAND_INSTANCE_SIGNATURE ?? "",
);

export interface HyprClient {
  address: string;
  mapped: boolean;
  hidden: boolean;
  at: [number, number];
  size: [number, number];
  floating: boolean;
  pinned: boolean;
  fullscreen: number;
  pid: number;
  class: string;
  title: string;
  xwayland: boolean;
}

export interface HyprBind {
  modmask: number;
  key: string;
  dispatcher: string;
  arg: string;
}

const REQUEST_TIMEOUT_MS = 2000;

let queue: Promise<unknown> = Promise.resolve();

async function send(command: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = net.createConnection(path.join(SOCKET_DIR, ".socket.sock"));
    socket.on("connect", () => socket.write(command));
    socket.setTimeout(REQUEST_TIMEOUT_MS, () =>
      socket.destroy(new Error(`Hyprland request timed out: ${command}`)),
    );
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("end", () => {
      resolve(Buffer.concat(chunks).toString());
    });
    socket.on("error", reject);
  });
}

export async function hyprRequest(command: string): Promise<string> {
  const result = queue.then(async () => await send(command));
  queue = result.catch(() => undefined);
  return await result;
}

export async function hyprJson<T>(command: string): Promise<T> {
  return JSON.parse(await hyprRequest(`j/${command}`)) as T;
}

export async function hyprBatch(commands: string[]): Promise<string> {
  if (!commands.length) return await Promise.resolve("");
  return await hyprRequest(`[[BATCH]]${commands.join(";")}`);
}

export function toAddress(address: string) {
  return address.startsWith("0x") ? address : `0x${address}`;
}

class HyprlandEvents extends EventEmitter {
  private started = false;

  start() {
    if (this.started) return;
    this.started = true;
    this.connect();
  }

  private connect() {
    let buffer = "";
    const socket = net.createConnection(path.join(SOCKET_DIR, ".socket2.sock"));
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const separator = line.indexOf(">>");
        if (separator !== -1) {
          this.emit(line.slice(0, separator), line.slice(separator + 2));
        }
        newline = buffer.indexOf("\n");
      }
    });
    socket.on("error", () => undefined);
    socket.on("close", () =>
      setTimeout(() => {
        this.connect();
      }, 1000),
    );
  }
}

export const hyprEvents = new HyprlandEvents();
