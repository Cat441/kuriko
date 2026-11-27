import type { Metadata } from "next";
import { requestYaml } from "@kuriko/access";
import { adminPeople, listAccessRequests, type AccessRequest } from "@kuriko/db/client";
import { AdminRetry, AdminShell, Empty, Panel, Section, when } from "@/components/admin-shell.tsx";
import { Badge } from "@/components/ui.tsx";
import { CopyCommand } from "@/components/copy-command.tsx";
import { requireAdmin } from "@/lib/admin.ts";
import { db } from "@/lib/principal.ts";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Requests · Admin" };

type Search = Promise<Record<string, string | string[] | undefined>>;

export default async function AdminRequests({ searchParams }: { searchParams: Search }) {
  const gate = await requireAdmin("/admin/requests", await searchParams);
  if (!gate.ok) return <AdminRetry retry={gate.retry} />;
  const [requests, people] = await Promise.all([listAccessRequests(db()), adminPeople(db())]);
  const byEmail = new Map(people.map((u) => [u.email.toLowerCase(), u]));
  const pending = requests.filter((r) => r.status === "pending");
  const decided = requests.filter((r) => r.status !== "pending");

  return (
    <AdminShell
      p={gate.p}
      active="/admin/requests"
      title="Requests"
      intro="Access people asked for from Claude (request_access). Asking never grants anything. To grant one, add its entry to policy.yaml and run kuriko policy apply, which shows the change and asks first."
    >
      <Section title="Pending" detail={pending.length ? `${pending.length} waiting` : undefined}>
        {pending.length ? (
          <ul className="space-y-3">
            {pending.map((r) => (
              <RequestCard key={r.id} r={r} name={byEmail.get(r.requester.toLowerCase())?.name} groups={byEmail.get(r.requester.toLowerCase())?.idpGroups ?? []} />
            ))}
          </ul>
        ) : (
          <Empty>No requests waiting.</Empty>
        )}
      </Section>

      {decided.length > 0 && (
        <Section title="Decided">
          <ul className="space-y-3">
            {decided.map((r) => (
              <RequestCard key={r.id} r={r} name={byEmail.get(r.requester.toLowerCase())?.name} groups={[]} />
            ))}
          </ul>
        </Section>
      )}
    </AdminShell>
  );
}

function RequestCard({ r, name, groups }: { r: AccessRequest; name?: string; groups: string[] }) {
  return (
    <li>
      <Panel>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <p className="text-sm">
              <span className="font-medium">{name ?? r.requester}</span> <span className="text-muted-foreground">asked for</span> <Badge tone={r.access === "write" ? "amber" : "outline"}>{r.access}</Badge>{" "}
              <span className="font-medium">
                {r.connector} / {r.resource}
              </span>
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {r.requester} · {when(r.createdAt)}
            </p>
          </div>
          {r.status !== "pending" && <Badge tone={r.status === "approved" ? "green" : "muted"}>{r.status}</Badge>}
        </div>
        <blockquote className="mt-3 border-l-2 pl-3 text-sm text-muted-foreground">{r.reason}</blockquote>
        {r.status === "pending" && (
          <div className="mt-4">
            <p className="mb-2 text-xs text-muted-foreground">To grant it, add this to policy.yaml (access goes to a group, not one person):</p>
            <pre className="overflow-x-auto rounded-lg bg-muted px-3 py-2.5 font-mono text-xs leading-relaxed">{requestYaml(r, groups)}</pre>
            <div className="mt-2">
              <CopyCommand command="kuriko policy apply" />
            </div>
          </div>
        )}
      </Panel>
    </li>
  );
}
