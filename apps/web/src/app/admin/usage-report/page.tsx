import type { Metadata } from "next";
import { listUsageReports, usageReportState } from "@kuriko/db/client";
import { AdminRetry, AdminShell, Empty, Panel, Section, when } from "@/components/admin-shell.tsx";
import { Badge } from "@/components/ui.tsx";
import { requireAdmin } from "@/lib/admin.ts";
import { env } from "@/lib/env.ts";
import { db } from "@/lib/principal.ts";
import { buildUsageReport } from "@/lib/usage-report.ts";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Usage report · Admin" };

type Search = Promise<Record<string, string | string[] | undefined>>;

const FIELDS: [field: string, meaning: string][] = [
  ["format", "Which shape of report this is"],
  ["day", "The day it was made (UTC)"],
  ["version", "The Kuriko version you run"],
  ["builders30d", "How many people deployed a new tool or a change in the last 30 days"],
  ["publishedTools", "How many tools have a published version"],
  ["openers30d", "How many people opened a published tool in the last 30 days"],
];

export default async function AdminUsageReport({ searchParams }: { searchParams: Search }) {
  const gate = await requireAdmin("/admin/usage-report", await searchParams);
  if (!gate.ok) return <AdminRetry retry={gate.retry} />;
  const able = env.usageReport !== null && env.version !== null;
  const [next, sent, state] = await Promise.all([buildUsageReport(db(), env.version ?? "development"), listUsageReports(db()), usageReportState(db())]);
  const sending = able && state.on;
  const waiting = sending && new Date() < state.startsAt;

  return (
    <AdminShell
      p={gate.p}
      active="/admin/usage-report"
      title="Usage report"
      intro={
        sending
          ? `Once a day Kuriko sends the counts below to Kuriko, the company, with an ID made from this install's access key. That's the whole report: no names, email addresses, tool contents or company data. Nothing stops working if it doesn't get through.${waiting ? ` The first goes no sooner than ${when(state.startsAt)}.` : ""} To turn it off, set usage_report: off in policy.yaml and run kuriko policy apply.`
          : able
            ? "Turned off by this install's policy.yaml (usage_report: off): nothing is sent. This is what a report would hold. To turn it on, set usage_report: on and run kuriko policy apply."
            : "This install doesn't send a usage report: it runs Kuriko built from source, or locally. This is what one would hold."
      }
    >
      <Section title={sending ? "What a report holds right now" : "What a report would hold"}>
        <Panel>
          <pre className="overflow-x-auto font-mono text-xs">{JSON.stringify(next, null, 2)}</pre>
          <dl className="mt-4 grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[10rem_1fr]">
            {FIELDS.map(([field, meaning]) => (
              <div key={field} className="contents">
                <dt className="font-mono text-xs leading-6">{field}</dt>
                <dd className="text-muted-foreground">{meaning}</dd>
              </div>
            ))}
          </dl>
        </Panel>
      </Section>

      <Section title="Reports so far" detail={sent.length ? `the newest ${sent.length}, exactly as sent` : undefined}>
        {sent.length ? (
          <ul className="space-y-3">
            {sent.map((r) => (
              <li key={r.day}>
                <Panel>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-sm">
                      <span className="font-medium">{r.day}</span>{" "}
                      <span className="text-muted-foreground">{r.sentAt ? `sent ${when(r.sentAt)}` : `${r.error ?? "being sent"} · last tried ${when(r.attemptedAt)}`}</span>
                    </p>
                    <Badge tone={r.sentAt ? "green" : "muted"}>{r.sentAt ? "sent" : "not sent"}</Badge>
                  </div>
                  <pre className="mt-2 overflow-x-auto font-mono text-xs text-muted-foreground">{r.body}</pre>
                </Panel>
              </li>
            ))}
          </ul>
        ) : (
          <Empty>{waiting ? `None yet. The first goes no sooner than ${when(state.startsAt)}.` : sending ? "None yet." : "None sent."}</Empty>
        )}
      </Section>
    </AdminShell>
  );
}
