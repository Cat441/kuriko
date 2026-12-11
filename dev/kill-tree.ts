import { execFileSync, type ChildProcess } from "node:child_process";

/** Stops `child` and, on Windows, its descendant processes (e.g. `node --watch` workers). */
export const killProcessTree = (
  child: Pick<ChildProcess, "pid" | "kill">,
  platform: NodeJS.Platform = process.platform,
  runTaskkill: (pid: number) => void = (pid) => {
    execFileSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
  },
): void => {
  if (platform === "win32" && child.pid !== undefined) {
    try {
      runTaskkill(child.pid);
      return;
    } catch {
      // Fall back to child.kill if the process already exited or taskkill failed.
    }
  }
  child.kill("SIGTERM");
};
