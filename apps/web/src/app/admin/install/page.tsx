import type { Metadata } from "next";
import { clientLabel } from "@kuriko/access";
import { readPolicyState, recentPolicyApplies } from "@kuriko/db/client";
import { AdminRetry, AdminShell, Empty, Section, Table, when } from "@/components/admin-shell.tsx";
import { requireAdmin } from "@/lib/admin.ts";
import { env } from "@/lib/env.ts";
import { describeVersion } from "@/lib/version.ts";
import { shownVersion } from "@/lib/shown-version.ts";
import { db } from "@/lib/principal.ts";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Install · Admin" };

type Search = Promise<Record<string, string | string[] | undefined>>;

export default async function AdminInstall({ searchParams }: { searchParams: Search }) {
  const gate = await requireAdmin("/admin/install", await searchParams);
  if (!gate.ok) return <AdminRetry retry={gate.retry} />;
  const [state, applies] = await Promise.all([readPolicyState(db()), recentPolicyApplies(db(), 10)]);
  const idp = env.idp;
  const google = new URL(idp.issuer).origin === "https://accounts.google.com";

  const rows: [string, string][] = [
    ["Version", describeVersion(shownVersion()).label],
    ["Kuriko", env.baseUrl],
    ["MCP server", env.gatewayResource],
    ["Tools open at", `${env.gatewayUrl}/t/…`],
    ["Sign-in", google ? `Google (${idp.issuer})` : idp.issuer],
    ["Email domains", idp.domain.split(",").map((d) => d.trim()).filter(Boolean).join(", ")],
    ["Groups come from", idp.groupsSource === "google-workspace" ? "Google Workspace, looked up at each sign-in" : `The sign-in token's "${idp.groupsClaim}" claim`],
    ["AI apps allowed", state.clients.length ? state.clients.map(clientLabel).join(", ") : "None: nobody can connect from an AI app"],
  ];

  return (
    <AdminShell p={gate.p} active="/admin/install" title="Install" intro="How this install is set up. It all comes from kuriko install and policy.yaml in your installs repo; change it there.">
      <Section title="Setup">
        <dl className="divide-y overflow-hidden rounded-xl border text-sm">
          {rows.map(([k, v]) => (
            <div key={k} className="flex flex-col gap-1 px-4 py-3 sm:flex-row sm:items-baseline sm:justify-between sm:gap-6">
              <dt className="shrink-0 text-muted-foreground">{k}</dt>
              <dd className="min-w-0 font-medium break-words sm:text-right">{v}</dd>
            </div>
          ))}
        </dl>
      </Section>

      <Section title="Policy applies" detail="kuriko policy apply, newest first">
        {applies.length ? (
          <Table head={["When", "By", "Changes"]}>
            {applies.map((a, i) => (
              <tr key={i}>
                <td className="px-4 py-2.5 whitespace-nowrap text-muted-foreground">{when(a.at)}</td>
                <td className="px-4 py-2.5">{a.appliedBy}</td>
                <td className="px-4 py-2.5 tabular-nums">{a.changes}</td>
              </tr>
            ))}
          </Table>
        ) : (
          <Empty>policy.yaml hasn&apos;t been applied to this install yet.</Empty>
        )}
        <p className="mt-3 text-xs text-muted-foreground">Each change an apply made is in the audit log, as policy_add, policy_change and policy_remove.</p>
      </Section>
    </AdminShell>
  );
}
