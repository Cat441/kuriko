import { test } from "node:test";
import assert from "node:assert/strict";
import { buildFleet, type FleetInput } from "./usage-across.ts";
import { addDays } from "./usage.ts";

const NOW = new Date("2026-11-20T12:00:00Z");
const TODAY = "2026-11-20";
const ago = (n: number) => addDays(TODAY, -n);

const tool = (id: string, owner = "ana@co.test", createdDaysAgo = 60) => ({ id, name: id[0]!.toUpperCase() + id.slice(1), ownerEmail: owner, published: true, createdAt: `${ago(createdDaysAgo)}T09:00:00Z` });
const use = (toolId: string, email: string, daysAgo: number, extra: { actions?: number; minutes?: number } = {}) => ({ toolId, email, day: ago(daysAgo), actions: 0, minutes: 5, ...extra });

function input(over: Partial<FleetInput> = {}): FleetInput {
  const activity = over.activity ?? [];
  // First and last days worked out from the rows, as firstAndLastDays would, unless given.
  const firstDay = new Map<string, string>();
  const lastUsed = new Map<string, string>();
  for (const r of [...activity].sort((a, b) => a.day.localeCompare(b.day))) {
    if (!firstDay.has(r.email)) firstDay.set(r.email, r.day);
    lastUsed.set(r.toolId, r.day);
  }
  return {
    now: NOW,
    tools: [],
    firstDay,
    lastUsed,
    everyone: [{ email: "ana@co.test", name: "Ana Owner" }, { email: "ben@co.test", name: "Ben Builder" }],
    hereNow: 0,
    ...over,
    activity,
  };
}

test("no tools, or tools nobody has used, explain instead of charting", () => {
  const none = buildFleet(input());
  assert.equal(none.headline, "No tools yet.");
  const unused = buildFleet(input({ tools: [tool("crm"), tool("roadmap")] }));
  assert.equal(unused.empty, true);
  assert.equal(unused.headline, "Nobody has used any of the 2 tools yet.");
});

test("a tool's status comes from when it was last used, and this week against last", () => {
  const v = buildFleet(
    input({
      tools: [tool("growing"), tool("steady"), tool("fading"), tool("idle"), tool("never"), tool("fresh", "ana@co.test", 3)],
      activity: [
        use("growing", "a@co.test", 1), use("growing", "b@co.test", 2), use("growing", "a@co.test", 9),
        use("steady", "a@co.test", 1), use("steady", "a@co.test", 8),
        use("fading", "a@co.test", 20),
        use("idle", "a@co.test", 45),
      ],
    }),
  );
  const status = Object.fromEntries(v.tools.map((t) => [t.id, t.status]));
  assert.deepEqual(status, { growing: "growing", steady: "steady", fading: "fading", idle: "idle", never: "never", fresh: "new" });
  // Idle and never-used tools are the ones to ask about, longest unused first; new ones aren't yet.
  assert.deepEqual(v.idle.map((t) => t.id), ["never", "idle"]);
  assert.equal(v.stats.idle, 2);
});

test("people are counted once, however many tools they use", () => {
  const v = buildFleet(
    input({
      tools: [tool("crm"), tool("roadmap", "ben@co.test")],
      activity: [use("crm", "a@co.test", 0), use("roadmap", "a@co.test", 0), use("crm", "b@co.test", 3), use("crm", "c@co.test", 10, { minutes: 30 })],
      everyone: Array.from({ length: 10 }, (_, k) => ({ email: `p${k}@co.test`, name: `P${k}` })),
    }),
  );
  assert.equal(v.daily.at(-1)!.people, 1); // a, on two tools
  assert.equal(v.stats.week, 2);
  assert.equal(v.stats.lastWeek, 1);
  assert.equal(v.stats.reached, 3);
  assert.equal(v.stats.everyone, 10);
  assert.equal(v.stats.toolsWeek, 2);
  assert.equal(v.stats.toolsLastWeek, 1);
  const crm = v.tools.find((t) => t.id === "crm")!;
  assert.deepEqual([crm.people, crm.week, crm.lastWeek, crm.minutes], [3, 2, 1, 40]);
  assert.equal(crm.strip.length, 28);
  assert.equal(crm.strip.at(-1), 1);
  assert.equal(crm.strip.at(-4), 1);
  // Most used first.
  assert.deepEqual(v.tools.map((t) => t.id), ["crm", "roadmap"]);
});

test("first time means first time on Kuriko, not on this tool", () => {
  const v = buildFleet(
    input({
      tools: [tool("crm"), tool("roadmap")],
      activity: [use("crm", "a@co.test", 5), use("roadmap", "a@co.test", 0), use("roadmap", "b@co.test", 0)],
    }),
  );
  assert.deepEqual(v.daily.at(-1), { day: TODAY, people: 2, first: 1 });
  assert.deepEqual(v.weekly.at(-1), { day: TODAY, people: 2, first: 2 });
});

test("regulars used a tool in at least 3 of the last 4 weeks", () => {
  const v = buildFleet(
    input({
      tools: [tool("crm")],
      activity: [use("crm", "a@co.test", 1), use("crm", "a@co.test", 8), use("crm", "a@co.test", 15), use("crm", "b@co.test", 1), use("crm", "b@co.test", 8)],
    }),
  );
  assert.equal(v.tools[0]!.regulars, 1);
});

test("owners: what each owns, how much of it is used, and by how many people together", () => {
  const v = buildFleet(
    input({
      tools: [tool("crm"), tool("roadmap"), tool("old"), tool("board", "ben@co.test")],
      activity: [use("crm", "a@co.test", 1), use("roadmap", "a@co.test", 2), use("roadmap", "b@co.test", 2), use("board", "c@co.test", 1), use("old", "a@co.test", 60)],
    }),
  );
  assert.deepEqual(
    v.owners.map((o) => [o.name, o.tools, o.used, o.people]),
    [["Ana Owner", 3, 2, 2], ["Ben Builder", 1, 1, 1]],
  );
});

test("the headline says how many tools earn their place, and names the idle ones' count", () => {
  const v = buildFleet(
    input({
      tools: [tool("crm"), tool("roadmap"), tool("board"), tool("old")],
      activity: [use("crm", "a@co.test", 1), use("crm", "b@co.test", 1), use("roadmap", "a@co.test", 2), use("board", "a@co.test", 3)],
    }),
  );
  assert.equal(v.headline, "3 of 4 tools were used in the last 4 weeks, by 2 people.");
  assert.equal(v.summary, "Most used: Crm, Roadmap and Board. 1 tool hasn't been opened in 30 days or more.");
  const all = buildFleet(input({ tools: [tool("crm")], activity: [use("crm", "a@co.test", 1)] }));
  assert.equal(all.headline, "The tool was used in the last 4 weeks, by 1 person.");
  assert.equal(all.summary, "Every tool has been used in the last 30 days.");
});

test("tools made lately are marked on the chart", () => {
  const v = buildFleet(input({ tools: [tool("crm", "ana@co.test", 10), tool("old", "ana@co.test", 200)] }));
  assert.deepEqual(v.launches.map((l) => [l.day, l.label]), [[ago(10), "New tool: Crm"]]);
});
