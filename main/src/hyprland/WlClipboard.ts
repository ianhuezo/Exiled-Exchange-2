import { execFile, spawn } from "node:child_process";

export async function wlPaste(): Promise<string> {
  return await new Promise((resolve) => {
    execFile(
      "wl-paste",
      ["--no-newline", "--type", "text"],
      { timeout: 1000 },
      (error, stdout) => {
        resolve(error ? "" : stdout);
      },
    );
  });
}

export async function wlCopy(text: string): Promise<void> {
  await new Promise<void>((resolve) => {
    const child = spawn("wl-copy", [], { stdio: ["pipe", "ignore", "ignore"] });
    child.on("error", () => {
      resolve();
    });
    child.on("exit", () => {
      resolve();
    });
    child.stdin.end(text);
  });
}
