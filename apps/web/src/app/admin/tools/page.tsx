import type { Metadata } from "next";
import type { ReactNode } from "react";
import { ADDRESS_COOLDOWN_DAYS, listDeletedTools, listTools, toolFootprints, type Tool, type ToolFootprint } from "@kuriko/db/client";
import { AdminRetry, AdminShell, Empty, Section, Table, when } from "@/components/admin-shell.tsx";
import { Badge } from "@/components/ui.tsx";
import { requireAdmin } from "@/lib/admin.ts";
import { db } from "@/lib/principal.ts";
import { ToolActions } from "./tool-actions.tsx";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Tools · Admin" };

type Search = Promise<Record<string, string | string[] | undefined>>;

const NONE: ToolFootprint = { records: 0, deploys: 0, issues: 0 };
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export default async function AdminTools({ searchParams }: { searchParams: Search }) {
  const gate = await requireAdmin("/admin/tools", await searchParams);
  if (!gate.ok) return <AdminRetry retry={gate.retry} />;
  const [tools, removed, footprints] = await Promise.all([listTools(db()), listDeletedTools(db()), toolFootprints(db())]);
  const by = (status: Tool["status"]) => tools.filter((t) => t.status === status);
  const [active, archived, deleted] = [by("active"), by("archived"), by("deleted")];

  /** One tool's row: name, owner, what its state says, what it keeps, and what an admin can do. */
  const row = (t: Tool, state: ReactNode) => {
    const f = footprints.get(t.id) ?? NONE;
    return (
      <tr key={t.id}>
        <td className="px-4 py-3">
          {t.status === "active" ? (
            <a className="font-medium underline-offset-4 hover:underline" href={`/tools/${t.id}`}>
              {t.name}
            </a>
          ) : (
            <p className="font-medium">{t.name}</p>
          )}
          <p className="font-mono text-xs text-muted-foreground">{t.id}</p>
        </td>
        <td className="px-4 py-3 text-muted-foreground">{t.ownerEmail}</td>
        <td className="px-4 py-3 text-xs text-muted-foreground">{state}</td>
        <td className="px-4 py-3 whitespace-nowrap text-muted-foreground">{plural(f.records, "record")}</td>
        <td className="px-4 py-3 text-right">
          <ToolActions tool={t.id} name={t.name} status={t.status} footprint={f} />
        </td>
      </tr>
    );
  };

  return (
    <AdminShell
      p={gate.p}
      active="/admin/tools"
      title="Tools"
      intro={
        <>
          Every tool in this install. Archiving closes a tool to everyone, its owner included, until it&apos;s restored; its owner can do that too. Deleting closes it the same way, and the next{" "}
          <code className="text-xs">kuriko tools cleanup</code> (also part of <code className="text-xs">kuriko upgrade</code>) removes it for good, with the rights of whoever runs Kuriko: its records,
          versions and history here, and its revisions, images and source in your cloud. Until then you can undo it. Export its records first if anyone may need them.
        </>
      }
    >
      <Section title="In use" detail={plural(active.length, "tool")}>
        {active.length ? (
          <Table head={["Tool", "Owner", "Live", "Keeps", ""]}>
            {active.map((t) => row(t, t.liveRevision ? <Badge tone="green">{t.visibility === "org" ? "Everyone" : "Shared"}</Badge> : <Badge tone="outline">Not published</Badge>))}
          </Table>
        ) : (
          <Empty>No tools yet.</Empty>
        )}
      </Section>

      <Section title="Archived" detail={archived.length ? plural(archived.length, "tool") : undefined}>
        {archived.length ? (
          <Table head={["Tool", "Owner", "Archived", "Keeps", ""]}>
            {archived.map((t) => row(t, <>{t.archivedAt && when(t.archivedAt)}<br />by {t.archivedBy}</>))}
          </Table>
        ) : (
          <Empty>Nothing archived.</Empty>
        )}
      </Section>

      {deleted.length > 0 && (
        <Section title="Deleted" detail="Waiting for kuriko tools cleanup">
          <Table head={["Tool", "Owner", "Deleted", "Keeps", ""]}>
            {deleted.map((t) => row(t, <>{t.deletedAt && when(t.deletedAt)}<br />by {t.deletedBy}</>))}
          </Table>
        </Section>
      )}

      {removed.length > 0 && (
        <Section title="Removed" detail={`Their ids are never reused; their addresses wait ${ADDRESS_COOLDOWN_DAYS} days, and go to a new tool only when no unused one is left.`}>
          <Table head={["Tool", "Owner", "Deleted", "Removed", "Went with it"]}>
            {removed.map((t) => (
              <tr key={t.id}>
                <td className="px-4 py-3">
                  <p className="font-medium">{t.name}</p>
                  <p className="font-mono text-xs text-muted-foreground">{t.id}</p>
                </td>
                <td className="px-4 py-3 text-muted-foreground">{t.ownerEmail}</td>
                <td className="px-4 py-3 text-xs text-muted-foreground">
                  {when(t.deletedAt)}
                  <br />
                  by {t.deletedBy}
                </td>
                <td className="px-4 py-3 text-xs text-muted-foreground">
                  {when(t.removedAt)}
                  <br />
                  by {t.removedBy}
                </td>
                <td className="px-4 py-3 text-xs whitespace-nowrap text-muted-foreground">
                  {plural(t.records, "record")}, {plural(t.deploys, "deploy")}
                </td>
              </tr>
            ))}
          </Table>
        </Section>
      )}
    </AdminShell>
  );
}
