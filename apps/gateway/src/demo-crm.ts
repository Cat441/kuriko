// The Demo CRM that `npm run try` runs (dev/demo-crm.ts) is named https://crm.demo.kuriko.test in the dev
// policy, as a real API source is named: api sources only send a credential over https to a public
// hostname (packages/access/src/api-source.ts), and that stays true here. On the local cloud only,
// requests for that one name go to the Demo CRM on this machine instead. `.test` is reserved (RFC 2606):
// no real host has that name, so nothing else is ever sent there.

export const DEMO_CRM_HOST = "crm.demo.kuriko.test";

/** `fetch`, except that https://crm.demo.kuriko.test/... goes to `target` (e.g. http://localhost:4100). */
export function demoCrmFetch(target: string, f: typeof fetch = fetch): typeof fetch {
  const to = new URL(target);
  return (input, init) => {
    const u = new URL(input instanceof Request ? input.url : input);
    if (u.protocol !== "https:" || u.hostname !== DEMO_CRM_HOST || u.port || u.username || u.password) return f(input, init);
    const local = new URL(`${u.pathname}${u.search}`, to.origin);
    return input instanceof Request ? f(new Request(local, input), init) : f(local, init);
  };
}
