import { BIGQUERY_ORIGIN, type BigQueryIdentity } from "@kuriko/adapter-core";
import type { AuthedFetch } from "./api.ts";

/**
 * The gateway's own Google identity, for BigQuery only. The URL is checked before the token is
 * fetched, so a URL built from data (a dataset's project, say) can't carry the token anywhere else.
 */
export function bigQueryIdentity(project: string, authed: AuthedFetch): BigQueryIdentity {
  return {
    project,
    async fetch(url, init = {}) {
      const u = new URL(url);
      if (u.origin !== BIGQUERY_ORIGIN || u.username || u.password) throw new Error(`Kuriko's BigQuery identity only calls ${BIGQUERY_ORIGIN}, not ${u.origin}.`);
      // A redirect could lead off BigQuery with the token; BigQuery's API never sends one.
      if (init.redirect && init.redirect !== "error") throw new Error("Kuriko's BigQuery identity never follows a redirect.");
      return authed(url, { ...init, redirect: "error" });
    },
  };
}
