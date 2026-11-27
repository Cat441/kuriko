// How tools are used, for their Analytics pages (migrations/0019). The tools proxy notes what it sees
// as requests pass through; this keeps the counts in memory and adds them to Postgres every few
// seconds, so a busy tool costs one write per flush, not one per request. Nothing about what a tool
// shows or stores is noted: only who used which tool, when, and whether they changed something.
import { analyticsSetting, recordActivity, type ActivityDelta, type Sql } from "@kuriko/db";

/**
 * open    a page of the published version opened (a navigation)
 * seen    any other request (assets, data, the SDK checking in): time spent
 * action  a change made through the tool (a record added, changed or removed, a row written)
 * denied  a try to open it while it isn't shared with them
 */
export type ActivityKind = "open" | "seen" | "action" | "denied";

export interface Activity {
  note(toolId: string, email: string, kind: ActivityKind): void;
  /** Writes down what's been counted so far (on a timer, and before the gateway stops). */
  flush(): Promise<void>;
  stop(): Promise<void>;
}

/** Counts nothing: for tests and tools that don't need it. */
export const noActivity: Activity = { note() {}, flush: async () => {}, stop: async () => {} };

export function createActivity(sql: Sql, o: { flushMs?: number; settingMs?: number; now?: () => Date; log?: (m: string) => void } = {}): Activity {
  const now = o.now ?? (() => new Date());
  const log = o.log ?? ((m) => console.log(m));
  let pending = new Map<string, ActivityDelta>();
  // The last minute counted for each tool and person, so a minute with many requests counts once.
  const lastMinute = new Map<string, number>();
  // policy.yaml's analytics: off records nothing. Read at most once a minute.
  let enabled = true;
  let checkedAt = 0;
  const refresh = async () => {
    if (checkedAt && Date.now() - checkedAt < (o.settingMs ?? 60_000)) return;
    checkedAt = Date.now();
    try {
      enabled = (await analyticsSetting(sql)) !== "off";
    } catch {
      // Keep the last answer; the next flush asks again.
      checkedAt = 0;
    }
  };

  const flush = async () => {
    await refresh();
    const batch = pending;
    pending = new Map();
    const cutoff = Math.floor(now().getTime() / 60_000) - 2;
    for (const [k, m] of lastMinute) if (m < cutoff) lastMinute.delete(k);
    if (!enabled || !batch.size) return;
    try {
      await recordActivity(sql, [...batch.values()]);
    } catch (e) {
      // Put them back for the next try, added to anything counted since.
      for (const [k, d] of batch) {
        const p = pending.get(k);
        pending.set(k, p ? merge(p, d) : d);
      }
      log(`[gateway] couldn't record tool activity (will try again): ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const timer = setInterval(() => void flush(), o.flushMs ?? 10_000);
  timer.unref();

  return {
    note(toolId, email, kind) {
      if (!enabled) return;
      const at = now();
      const day = at.toISOString().slice(0, 10);
      const who = `${toolId}\n${email.toLowerCase()}`;
      const k = `${who}\n${day}`;
      const d = pending.get(k) ?? { toolId, email: email.toLowerCase(), day, opens: 0, actions: 0, minutes: 0, denied: 0, firstAt: at, lastAt: at };
      if (kind === "denied") d.denied++;
      else {
        if (kind === "open") d.opens++;
        if (kind === "action") d.actions++;
        const minute = Math.floor(at.getTime() / 60_000);
        if (lastMinute.get(who) !== minute) {
          lastMinute.set(who, minute);
          d.minutes++;
        }
      }
      if (at < d.firstAt) d.firstAt = at;
      if (at > d.lastAt) d.lastAt = at;
      pending.set(k, d);
    },
    flush,
    async stop() {
      clearInterval(timer);
      await flush();
    },
  };
}

const merge = (a: ActivityDelta, b: ActivityDelta): ActivityDelta => ({
  ...a,
  opens: a.opens + b.opens,
  actions: a.actions + b.actions,
  minutes: a.minutes + b.minutes,
  denied: a.denied + b.denied,
  firstAt: a.firstAt < b.firstAt ? a.firstAt : b.firstAt,
  lastAt: a.lastAt > b.lastAt ? a.lastAt : b.lastAt,
});
