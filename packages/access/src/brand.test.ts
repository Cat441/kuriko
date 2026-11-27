import { test } from "node:test";
import assert from "node:assert/strict";
import { brandPage, connectFlow, sourceMark } from "./brand.ts";

const api = (id: string, name: string, baseUrl: string) => ({ id, name, kind: "api", baseUrl });

test("an API source's logo comes from its host first", () => {
  const gh = sourceMark(api("code", "Engineering repos", "https://api.github.com"));
  assert.ok(gh, "api.github.com is GitHub, whatever the source is called");
  assert.match(gh.svg, /^<svg viewBox="0 0 \d+ \d+"/);
  assert.doesNotMatch(gh.svg, /#1[0-9a-f]{5}/i, "GitHub's near-black follows the text colour");
  assert.ok(sourceMark(api("chat", "Team chat", "https://slack.com/api")));
});

test("then by its whole name, when the host doesn't say (HubSpot's API is hubapi.com)", () => {
  assert.ok(sourceMark(api("crm", "HubSpot", "https://api.hubapi.com")));
});

test("databases by kind, whatever they're called", () => {
  const pg = sourceMark({ id: "linear-regression", name: "Linear regression", kind: "postgres" });
  assert.deepEqual(pg, sourceMark({ id: "db", name: "Warehouse", kind: "postgres" }), "a Postgres source named after Linear is still Postgres");
  const bq = sourceMark({ id: "analytics", name: "Analytics", kind: "bigquery" });
  assert.ok(bq, "BigQuery, from Simple Icons");
  assert.match(bq.svg, /fill="#[0-9A-F]{6}"/i, "one-colour marks in their brand colour");
});

test("nothing found: no logo, so the page draws a plain tile", () => {
  assert.equal(sourceMark(api("orders", "Order desk", "https://orders.zzq-internal.example")), null);
  assert.match(connectFlow(api("orders", "Order desk", "https://orders.zzq-internal.example"), "connect"), /class="tile plain"/);
});

test("colourful logos keep their colours", () => {
  const slack = sourceMark(api("chat", "Slack", "https://slack.com/api"))!;
  assert.ok((slack.svg.match(/#[0-9a-f]{6}/gi) ?? []).length >= 3);
});

test("black-and-white logos invert cleanly: their white goes see-through", () => {
  const notion = sourceMark(api("docs", "Notion", "https://api.notion.com"))!;
  assert.match(notion.svg, /transparent/);
  assert.doesNotMatch(notion.svg, /#fff(fff)?\b/i);
  // Salesforce is blue with white lettering: colourful, so its white stays.
  assert.match(sourceMark(api("crm", "Salesforce", "https://acme.my.salesforce.com"))!.svg, /#fff(fff)?\b/i);
});

test("pages escape what they're given", () => {
  const html = brandPage({ title: `<script>"x"</script>`, body: "" });
  assert.ok(!html.includes("<script>\"x\""));
  assert.match(connectFlow(api("x", `A & <B>`, "https://example.com"), "connected"), /Your A &#38; &#60;B&#62;/);
});
