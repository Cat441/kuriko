// Admin → Analytics: how every tool is used, worked out from what the gateway counted (packages/db
// activity.ts). Pure, like usage.ts: the caller loads the rows, everything here is arithmetic and
// wording, so it's tested without a database.
//
// The page answers: which tools are earning their place, and which nobody opens any more. It counts
// people, not opens, and never says who: tools, their owners and how many people, only.

import { addDays, dayOf } from "./usage.ts";

/** Where a tool is: judged from when it was last used, and this week against last. */
export type ToolStatus = "new" | "growing" | "steady" | "fading" | "idle" | "never";

export const TOOL_STATUS_LABEL: Record<ToolStatus, string> = {
  new: "New",
  growing: "Growing",
  steady: "Steady",
  fading: "Fading",
  idle: "Idle",
  never: "Never used",
};

export const TOOL_STATUS_HINT: Record<ToolStatus, string> = {
  new: "Made in the last 2 weeks",
  growing: "More people this week than last",
  steady: "Used in the last 2 weeks",
  fading: "Not used in the last 2 weeks",
  idle: "Not used in the last 30 days",
  never: "Nobody has used it yet",
};

/** A tool this long unused is worth asking its owner about (and, later, archiving). */
export const IDLE_DAYS = 30;
const NEW_DAYS = 14;

export interface FleetInput {
  now: Date;
  /** Every tool that isn't archived. */
  tools: { id: string; name: string; ownerEmail: string; published: boolean; createdAt: Date | string }[];
  /** The last 90 days of use, every tool (archived ones too: they were Kuriko being used). */
  activity: { toolId: string; email: string; day: string; actions: number; minutes: number }[];
  /** Each person's first day on any tool, ever. */
  firstDay: Map<string, string>;
  /** Each tool's last day of use, ever. */
  lastUsed: Map<string, string>;
  /** Everyone who has signed in to Kuriko, for names and for reach. */
  everyone: { email: string; name: string }[];
  hereNow: number;
}

export interface ToolRow {
  id: string;
  name: string;
  owner: string;
  ownerName: string;
  published: boolean;
  status: ToolStatus;
  /** People each day for the last 28 days, oldest first. */
  strip: number[];
  week: number;
  lastWeek: number;
  /** People in the last 28 days, and of them, who used it in 3 of the 4 weeks. */
  people: number;
  regulars: number;
  /** Changes made through it, and hours with it open, in the last 28 days. */
  actions: number;
  minutes: number;
  /** Its last day of use, ever. */
  lastUsed: string | null;
}

export interface OwnerRow {
  email: string;
  name: string;
  tools: number;
  /** Of their tools, how many were used in the last 28 days, and by how many people together. */
  used: number;
  people: number;
}

export interface FleetView {
  at: string;
  /** Nothing recorded yet: the page explains instead of showing empty charts. */
  empty: boolean;
  headline: string;
  summary: string;
  stats: {
    week: number;
    lastWeek: number;
    weekMinutes: number;
    /** Tools used this week and last, of the tools there are. */
    toolsWeek: number;
    toolsLastWeek: number;
    tools: number;
    /** People who used any tool in the last 28 days, of everyone who has signed in. */
    reached: number;
    everyone: number;
    idle: number;
  };
  daily: { day: string; people: number; first: number }[];
  weekly: { day: string; people: number; first: number }[];
  /** Tools made in the last 90 days, marked on the chart. */
  launches: { day: string; at: string; label: string }[];
  tools: ToolRow[];
  owners: OwnerRow[];
  /** Tools nobody has opened in IDLE_DAYS (or ever, once they're past new), least recently used first. */
  idle: { id: string; name: string; lastUsed: string | null }[];
  hereNow: number;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const list = (names: string[]) => (names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
const fallbackName = (email: string) => email.split("@")[0]!.split(/[._-]+/).filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ");

export function buildFleet(i: FleetInput): FleetView {
  const today = dayOf(i.now);
  const names = new Map(i.everyone.map((p) => [p.email, p.name]));
  const nameOf = (email: string) => names.get(email) || fallbackName(email);
  const since = (n: number) => addDays(today, -(n - 1)); // the first day of the last n days

  // Who used what, when: tool → day → people.
  const byToolDay = new Map<string, Map<string, Set<string>>>();
  const peopleOn = new Map<string, Set<string>>();
  for (const r of i.activity) {
    const days = byToolDay.get(r.toolId) ?? new Map<string, Set<string>>();
    byToolDay.set(r.toolId, days);
    (days.get(r.day) ?? days.set(r.day, new Set()).get(r.day)!).add(r.email);
    (peopleOn.get(r.day) ?? peopleOn.set(r.day, new Set()).get(r.day)!).add(r.email);
  }
  const peopleBetween = (from: string, to: string, tool?: string) => {
    const out = new Set<string>();
    const source = tool ? (byToolDay.get(tool) ?? new Map<string, Set<string>>()) : peopleOn;
    for (const [day, who] of source) if (day >= from && day <= to) for (const e of who) out.add(e);
    return out;
  };
  const sum = (from: string, field: "actions" | "minutes", tool?: string) =>
    i.activity.reduce((n, r) => n + (r.day >= from && (!tool || r.toolId === tool) ? r[field] : 0), 0);

  // The chart: distinct people a day (or week), and those who were new to Kuriko then.
  const firstIn = (from: string, to: string, who: Set<string>) => [...who].filter((e) => { const f = i.firstDay.get(e); return f !== undefined && f >= from && f <= to; }).length;
  const daily = Array.from({ length: 90 }, (_, k) => {
    const day = addDays(today, k - 89);
    const who = peopleOn.get(day) ?? new Set<string>();
    return { day, people: who.size, first: firstIn(day, day, who) };
  });
  const weekly = Array.from({ length: 13 }, (_, k) => {
    const day = addDays(today, (k - 12) * 7);
    const who = peopleBetween(addDays(day, -6), day);
    return { day, people: who.size, first: firstIn(addDays(day, -6), day, who) };
  });

  // Each tool.
  const weekStart = since(7);
  const lastWeekStart = addDays(today, -13);
  const lastWeekEnd = addDays(today, -7);
  const tools: ToolRow[] = i.tools.map((t) => {
    const days = byToolDay.get(t.id) ?? new Map<string, Set<string>>();
    const strip = Array.from({ length: 28 }, (_, k) => days.get(addDays(today, k - 27))?.size ?? 0);
    const people = peopleBetween(since(28), today, t.id);
    // Regulars: used it in at least 3 of the last 4 weeks.
    const weeks = [0, 1, 2, 3].map((w) => peopleBetween(addDays(today, -(w * 7 + 6)), addDays(today, -w * 7), t.id));
    const regulars = [...people].filter((e) => weeks.filter((w) => w.has(e)).length >= 3).length;
    const week = peopleBetween(weekStart, today, t.id).size;
    const lastWeek = peopleBetween(lastWeekStart, lastWeekEnd, t.id).size;
    const lastUsed = i.lastUsed.get(t.id) ?? null;
    const created = dayOf(new Date(t.createdAt));
    const status: ToolStatus =
      created > addDays(today, -NEW_DAYS) ? "new"
      : lastUsed === null ? "never"
      : lastUsed < addDays(today, -(IDLE_DAYS - 1)) ? "idle"
      : lastUsed < addDays(today, -13) ? "fading"
      : week > lastWeek ? "growing"
      : "steady";
    return {
      id: t.id, name: t.name, owner: t.ownerEmail, ownerName: nameOf(t.ownerEmail), published: t.published, status, strip, week, lastWeek,
      people: people.size, regulars, actions: sum(since(28), "actions", t.id), minutes: sum(since(28), "minutes", t.id), lastUsed,
    };
  });
  // Most used first; among the unused, the longest unused last.
  tools.sort((a, b) => b.people - a.people || b.week - a.week || (b.lastUsed ?? "").localeCompare(a.lastUsed ?? "") || a.name.localeCompare(b.name));

  // Who owns what.
  const byOwner = new Map<string, ToolRow[]>();
  for (const t of tools) byOwner.set(t.owner, [...(byOwner.get(t.owner) ?? []), t]);
  const owners: OwnerRow[] = [...byOwner].map(([email, theirs]) => {
    const reach = new Set<string>();
    for (const t of theirs) for (const e of peopleBetween(since(28), today, t.id)) reach.add(e);
    return { email, name: nameOf(email), tools: theirs.length, used: theirs.filter((t) => t.people > 0).length, people: reach.size };
  });
  owners.sort((a, b) => b.people - a.people || b.tools - a.tools || a.name.localeCompare(b.name));

  const idle = tools
    .filter((t) => t.status === "idle" || t.status === "never")
    .map((t) => ({ id: t.id, name: t.name, lastUsed: t.lastUsed }))
    .sort((a, b) => (a.lastUsed ?? "").localeCompare(b.lastUsed ?? "") || a.name.localeCompare(b.name));

  const week = peopleBetween(weekStart, today);
  const reached = peopleBetween(since(28), today);
  const used28 = tools.filter((t) => t.people > 0);
  const stats = {
    week: week.size,
    lastWeek: peopleBetween(lastWeekStart, lastWeekEnd).size,
    weekMinutes: sum(weekStart, "minutes"),
    toolsWeek: tools.filter((t) => t.week > 0).length,
    toolsLastWeek: tools.filter((t) => t.lastWeek > 0).length,
    tools: tools.length,
    reached: reached.size,
    everyone: Math.max(i.everyone.length, reached.size),
    idle: idle.length,
  };

  const launches = i.tools
    .map((t) => ({ at: new Date(t.createdAt).toISOString(), day: dayOf(new Date(t.createdAt)), label: `New tool: ${t.name}` }))
    .filter((l) => l.day >= daily[0]!.day)
    .sort((a, b) => a.at.localeCompare(b.at));

  const empty = i.activity.length === 0 && i.lastUsed.size === 0;
  const { headline, summary } = words({ empty, tools, used28, reached: reached.size, idle, stats });
  return { at: i.now.toISOString(), empty, headline, summary, stats, daily, weekly, launches, tools, owners, idle, hereNow: i.hereNow };
}

function words(w: { empty: boolean; tools: ToolRow[]; used28: ToolRow[]; reached: number; idle: FleetView["idle"]; stats: FleetView["stats"] }) {
  if (w.tools.length === 0) return { headline: "No tools yet.", summary: "When people build tools, you'll see here which are used, by how many, and which nobody opens any more." };
  if (w.empty)
    return {
      headline: `Nobody has used ${w.tools.length === 1 ? "the tool" : `any of the ${w.tools.length} tools`} yet.`,
      summary: "As people open them, you'll see which tools are used, by how many, and which nobody opens any more.",
    };
  const headline =
    w.used28.length === 0
      ? `None of the ${plural(w.tools.length, "tool")} were used in the last 4 weeks.`
      : `${w.used28.length === w.tools.length ? (w.tools.length === 1 ? "The tool was" : `All ${w.tools.length} tools were`) : `${w.used28.length} of ${w.tools.length} tools were`} used in the last 4 weeks, by ${plural(w.reached, "person", "people")}.`;
  const top = w.used28.slice(0, 3).map((t) => t.name);
  const parts = [
    top.length > 1 ? `Most used: ${list(top)}.` : top.length === 1 && w.used28.length < w.tools.length ? `${top[0]} was the only one.` : "",
    w.idle.length === 0
      ? `Every tool has been used in the last ${IDLE_DAYS} days.`
      : `${w.idle.length === 1 ? "1 tool hasn't" : `${w.idle.length} tools haven't`} been opened in ${IDLE_DAYS} days or more.`,
  ];
  return { headline, summary: parts.filter(Boolean).join(" ") };
}
