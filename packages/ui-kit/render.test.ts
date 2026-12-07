// The kit in a real browser, as a tool's page uses it: served at the page's own address with the tools'
// page policy (toolPagePolicy), a page built from the kit's components, a chart and icons renders
// in light and dark, in Kuriko's font, a click shows a toast, and nothing loads from outside the page. Needs Chrome: CI has it; elsewhere this skips, saying why.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serveFont } from "../../apps/gateway/src/fonts.ts";
import { toolPagePolicy } from "../../apps/gateway/src/tools-proxy.ts";

const KIT = fileURLToPath(new URL("./dist/", import.meta.url));
const CHROME = [process.env.CHROME, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium"].find((p) => p && existsSync(p));
if (!CHROME && process.env.CI) throw new Error("The UI kit's render test needs Chrome, and CI has none");

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Kit</title></head><body><div id="root"></div>
<script type="module">
import { render, html, useState, Card, CardHeader, CardTitle, CardContent, Button, Badge, Table, TableBody, TableRow, TableCell, toast } from "./_kuriko/ui/1/kit.js";
import { ChartContainer, BarChart, Bar, XAxis } from "./_kuriko/ui/1/charts.js";
import { PlusIcon } from "./_kuriko/ui/1/icons.js";
const data = [{ m: "Jan", v: 3 }, { m: "Feb", v: 5 }, { m: "Mar", v: 4 }];
function App() {
  const [n, setN] = useState(1);
  return html\`<main className="mx-auto max-w-3xl space-y-4 p-6">
    <\${Button} id="add" onClick=\${() => { setN(n + 1); toast.success("Added"); }}><\${PlusIcon} /> Add<//>
    <\${Card}><\${CardHeader}><\${CardTitle}>Count <\${Badge}>\${n}<//><//><//>
      <\${CardContent}><\${ChartContainer} config=\${{ v: { label: "V", color: "var(--chart-1)" } }} className="h-40 w-full">
        <\${BarChart} data=\${data}><\${XAxis} dataKey="m" /><\${Bar} dataKey="v" fill="var(--color-v)" /><//><//>
        <\${Table}><\${TableBody}><\${TableRow}><\${TableCell}>Northwind<//><//><//><//><//><//>
  </main>\`;
}
render(html\`<\${App} />\`);
</script></body></html>`;

let server: Server;
let chrome: ChildProcess | undefined;
let profile = "";
let origin = "";
let ws: WebSocket;
const pending = new Map<number, (v: any) => void>();
let nextId = 0;
const send = (method: string, params: object = {}) => new Promise<any>((resolve) => { pending.set(++nextId, resolve); ws.send(JSON.stringify({ id: nextId, method, params })); });
const problems: string[] = [];
const outside = new Set<string>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  if (!CHROME) return;
  if (!existsSync(join(KIT, "1", "kit.js"))) execFileSync(process.execPath, [fileURLToPath(new URL("./scripts/build.ts", import.meta.url))], { stdio: "inherit" });
  const policy = toolPagePolicy("http://localhost:3000");
  server = createServer((req, res) => {
    const path = new URL(req.url!, "http://x").pathname;
    if (path.startsWith("/_kuriko/fonts/")) {
      res.setHeader("content-security-policy", policy);
      return serveFont(res, path.slice("/_kuriko/".length));
    }
    if (path.startsWith("/_kuriko/ui/")) {
      const file = join(KIT, path.slice("/_kuriko/ui/".length));
      if (!file.startsWith(KIT) || !existsSync(file)) return void res.writeHead(404).end();
      return void res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "content-security-policy": policy }).end(readFileSync(file));
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": policy }).end(PAGE);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  profile = mkdtempSync(join(tmpdir(), "kuriko-kit-chrome-"));
  const args = ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--window-size=1000,700", "about:blank"];
  if (process.platform === "linux") args.unshift("--no-sandbox"); // CI runners don't allow Chrome's sandbox
  chrome = spawn(CHROME, args, { stdio: "ignore", detached: true });
  let port = "";
  // Up to 30 seconds: a busy CI runner can take more than 10 to start Chrome.
  for (let i = 0; i < 300 && !port; i++) {
    await sleep(100);
    try { port = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]!; } catch {}
  }
  assert.ok(port, "Chrome started");
  const pages = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; webSocketDebuggerUrl: string }[];
  ws = new WebSocket(pages.find((p) => p.type === "page")!.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    if (m.id) return pending.get(m.id)?.(m.result);
    if (m.method === "Runtime.exceptionThrown") problems.push(String(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text));
    if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") problems.push(JSON.stringify(m.params.args.map((a: any) => a.value ?? a.description)));
    if (m.method === "Log.entryAdded" && m.params.entry.level === "error" && !/Unrecognized Content-Security-Policy directive/.test(m.params.entry.text)) problems.push(m.params.entry.text);
    if (m.method === "Network.requestWillBeSent") {
      const u = new URL(m.params.request.url);
      if (u.protocol.startsWith("http") && u.origin !== origin) outside.add(u.host);
    }
  };
  for (const domain of ["Runtime", "Log", "Network"]) await send(`${domain}.enable`);
});

after(() => {
  ws?.close();
  if (chrome?.pid) try { process.kill(-chrome.pid, "SIGKILL"); } catch {}
  server?.close();
  if (profile) rmSync(profile, { recursive: true, force: true });
});

const evaluate = async (expression: string) => (await send("Runtime.evaluate", { expression, returnByValue: true }))?.result?.value;

async function open(theme: "light" | "dark") {
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
  await send("Page.navigate", { url: `${origin}/` });
  for (let i = 0; i < 100; i++) {
    await sleep(100);
    // Rendered, and styled: Tailwind has compiled the page's classes (a card has its radius).
    if (await evaluate(`!!document.querySelector(".recharts-bar-rectangle") && getComputedStyle(document.querySelector("[data-slot=card]") ?? document.body).borderTopLeftRadius !== "0px"`)) return true;
  }
  return false;
}

test("a page built from the kit renders and works, in light and dark, under the tools' page policy", { skip: !CHROME && "no Chrome on this machine" }, async () => {
  assert.ok(await open("light"), "the page rendered and Tailwind styled it");
  assert.equal(await evaluate(`document.querySelectorAll(".recharts-bar-rectangle").length`), 3, "the chart's bars");
  assert.ok(await evaluate(`document.querySelectorAll("svg.lucide").length >= 1`), "an icon");
  assert.equal(await evaluate(`getComputedStyle(document.body).backgroundColor`), "rgb(255, 255, 255)");
  await evaluate(`document.getElementById("add").click()`);
  await sleep(500);
  assert.equal(await evaluate(`document.querySelector("[data-slot=badge]").textContent`), "2", "state updates on a click");
  assert.ok(await evaluate(`!!document.querySelector("[data-sonner-toast]")`), "a toast");

  assert.ok((await send("Runtime.evaluate", { expression: `document.fonts.load("16px Geist").then((f) => f.length)`, awaitPromise: true, returnByValue: true })).result.value > 0, "Geist loaded");

  assert.ok(await open("dark"), "renders in dark too");
  assert.equal(await evaluate(`getComputedStyle(document.body).backgroundColor`), "rgb(9, 9, 11)", "Kuriko's dark background");

  assert.deepEqual(problems, [], "no errors in the page");
  assert.deepEqual([...outside], [], "nothing from outside the page");
});
