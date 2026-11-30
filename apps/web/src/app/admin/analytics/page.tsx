import type { Metadata } from "next";
import { AdminRetry, AdminShell, Empty } from "@/components/admin-shell.tsx";
import { requireAdmin } from "@/lib/admin.ts";
import { fleetUsage } from "@/lib/analytics.ts";
import { FleetView } from "./fleet-view.tsx";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Analytics · Admin" };

type Search = Promise<Record<string, string | string[] | undefined>>;

// Read when the page loads, not polled: every admin page load goes through its own SSO check, and a
// JSON endpoint polled from it wouldn't.
export default async function AdminAnalytics({ searchParams }: { searchParams: Search }) {
  const gate = await requireAdmin("/admin/analytics", await searchParams);
  if (!gate.ok) return <AdminRetry retry={gate.retry} />;
  const view = await fleetUsage();
  return (
    <AdminShell
      p={gate.p}
      active="/admin/analytics"
      title="Analytics"
      intro={
        <>
          How every tool is used: which are earning their place, who owns them, and which nobody opens any more. Each tool&apos;s own Analytics page has the detail.
        </>
      }
    >
      {view ? <FleetView view={view} /> : <Empty>Analytics are off in this install&apos;s policy.yaml (analytics: off), so Kuriko records nothing about how tools are used.</Empty>}
    </AdminShell>
  );
}
