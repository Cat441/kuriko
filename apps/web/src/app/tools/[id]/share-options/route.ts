// Who a tool could be shared with, for the Share panel's search: teams (the directory's groups where
// Kuriko can list them, else groups it has seen) and people who have signed in. Only for whoever may
// share the tool (its owner, or an admin); the same answer as a missing tool otherwise.
import { canManage, canSee, isSystemGroup } from "@kuriko/access";
import { getTool, people, pictures, teamChecks } from "@kuriko/db/client";
import { currentPrincipal, db } from "@/lib/principal.ts";
import { directoryGroups } from "@/lib/teams.ts";

const LIMIT = 25;

export async function GET(request: Request, ctx: RouteContext<"/tools/[id]/share-options">) {
  const { id } = await ctx.params;
  const p = await currentPrincipal();
  if (!p) return Response.json({ error: "signed out" }, { status: 401 });
  const tool = await getTool(db(), id);
  if (!tool || !canSee(p, tool) || !canManage(p, tool)) return Response.json({ error: "not found" }, { status: 404 });

  const q = (new URL(request.url).searchParams.get("q") ?? "").trim().toLowerCase().slice(0, 200);
  const matches = (...s: string[]) => !q || s.some((x) => x.toLowerCase().includes(q));
  const [everyone, listed, checks] = await Promise.all([people(db()), directoryGroups(db()), teamChecks(db())]);

  // Teams: the directory's, else every group sign-ins reported and every team shared that exists.
  const teams = new Map<string, string>();
  if (listed) for (const g of listed) teams.set(g.email, g.name);
  else {
    for (const x of everyone) for (const g of x.idpGroups) teams.set(g, "");
    for (const c of checks) if (c.found) teams.set(c.team, teams.get(c.team) ?? "");
  }
  const owner = tool.ownerEmail.toLowerCase();
  const found = everyone.filter((x) => x.email.toLowerCase() !== owner && matches(x.email, x.name)).slice(0, LIMIT);
  const faces = await pictures(db(), found.map((x) => x.email));
  return Response.json(
    {
      directory: !!listed,
      teams: [...teams].filter(([team, name]) => !isSystemGroup(team) && matches(team, name)).slice(0, LIMIT).map(([team, name]) => ({ team, name })),
      people: found.map(({ email, name }) => ({ email, name, image: faces.get(email.toLowerCase()) ?? null })),
    },
    { headers: { "cache-control": "no-store" } },
  );
}
