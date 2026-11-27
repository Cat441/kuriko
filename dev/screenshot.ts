// Screenshots a page of the local stack as a signed-in test user (headless Chrome over CDP), to
// look at UI changes before anyone else does. Needs `npm run dev:up`, `npm run dev:web` and Chrome.
//   node dev/screenshot.ts <path> <out.png> [width=1280] [height=860] [dark]
// Admin pages work as an admin (KURIKO_AS=tariq): the page's own SSO check runs through Keycloak.
// KURIKO_SHOT_JS runs in the page before the shot (e.g. to click something open).
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Jar, KC, WEB, ssoSignIn } from "../test/e2e/helpers.ts";

const [path, out, width = "1280", height = "860", dark = ""] = process.argv.slice(2);
const jar = new Jar();
await ssoSignIn(jar, { username: process.env.KURIKO_AS ?? "dan" });
// Keycloak's session too: admin pages go back through the IdP on every load (silently, when signed in there).
const cookiesOf = (url: string) => jar.header(url).split("; ").filter(Boolean).map((c) => { const i = c.indexOf("="); return { name: c.slice(0, i), value: c.slice(i + 1), url }; });
const cookies = [...cookiesOf(WEB), ...cookiesOf(`${KC}/realms/kuriko/`)];

const chrome = spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", [
  "--headless=new", "--remote-debugging-port=9333", `--user-data-dir=${mkdtempSync(join(tmpdir(), "kc-"))}`, "--no-first-run", "--hide-scrollbars", `--window-size=${width},${height}`, "about:blank",
], { stdio: "ignore" });
try {
  let target: { webSocketDebuggerUrl: string } | undefined;
  for (let i = 0; i < 50 && !target; i++) {
    await new Promise((r) => setTimeout(r, 200));
    target = await fetch("http://127.0.0.1:9333/json/list").then((r) => r.json()).then((l: any[]) => l.find((t) => t.type === "page"), () => undefined);
  }
  const ws = new WebSocket(target!.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const pending = new Map<number, (v: any) => void>();
  ws.onmessage = (e) => { const m = JSON.parse(String(e.data)); pending.get(m.id)?.(m.result); };
  const cdp = (method: string, params = {}) => new Promise<any>((r) => { pending.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
  await cdp("Network.enable");
  for (const c of cookies) await cdp("Network.setCookie", c);
  await cdp("Emulation.setDeviceMetricsOverride", { width: +width, height: +height, deviceScaleFactor: 2, mobile: +width < 600 });
  if (dark) await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
  await cdp("Page.navigate", { url: `${WEB}${path}` });
  await new Promise((r) => setTimeout(r, 4000));
  if (process.env.KURIKO_SHOT_JS) {
    await cdp("Runtime.evaluate", { expression: process.env.KURIKO_SHOT_JS });
    await new Promise((r) => setTimeout(r, 500));
  }
  const shot = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(out!, Buffer.from(shot.data, "base64"));
  ws.close();
} finally {
  chrome.kill();
}
