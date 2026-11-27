// kuriko install: "Do you have a data warehouse?" BigQuery, Snowflake, or none. The answer is written
// into the new policy.yaml as connectors, so the file starts out pointing at the company's data. It
// grants nobody anything: who may read it is still the access section, which starts empty.
import { createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import type { Answers } from "./config.ts";
import * as gcp from "./gcp.ts";
import { ask, bold, confirm, dim, done, manual, say, select, selectMany, spinning, step, warn } from "./ui.ts";

export type Warehouse =
  | { kind: "none" }
  | { kind: "bigquery"; project: string; datasets: string[] }
  | { kind: "snowflake"; account: string; user: string; warehouse: string; database: string; schema: string; role: string; secret: string };

const CONNECTOR_ID = /^[a-z][a-z0-9-]{1,30}$/;
const SF_IDENT = /^[A-Za-z_][A-Za-z0-9_$]{0,254}$/;
const SF_ACCOUNT = /^[A-Za-z0-9][A-Za-z0-9_.-]{1,254}$/;
const BQ_DATASET = /^[A-Za-z0-9_]{1,1024}$/;
/** Where install keeps the Snowflake key it makes. Never kuriko-*: those are Kuriko's own secrets. */
export const SNOWFLAKE_SECRET = "snowflake-kuriko-key";

/** A connector id for a dataset: bq-<dataset>, lowercased, in the shape policy.yaml accepts. */
export function datasetConnectorId(dataset: string) {
  const id = `bq-${dataset.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`.slice(0, 31).replace(/-$/, "");
  return CONNECTOR_ID.test(id) ? id : "bq-warehouse";
}

/**
 * The warehouse as policy.yaml connectors, indented under connectors:. Empty for none. The first
 * connector also gets a commented-out grant, written into access by renderWarehouseGrant.
 */
export function renderWarehouse(w: Warehouse | undefined, installProject: string): string {
  if (!w || w.kind === "none") return "";
  if (w.kind === "bigquery") {
    const used = new Set<string>();
    return w.datasets
      .map((d) => {
        let id = datasetConnectorId(d);
        for (let n = 2; used.has(id); n++) id = `${datasetConnectorId(d).slice(0, 28)}-${n}`;
        used.add(id);
        return `  ${id}:                      # BigQuery: no credential; the dataset's owners grant Kuriko read access
    name: ${d} (BigQuery)
    kind: bigquery
    dataset: ${d}${w.project !== installProject ? `\n    project: ${w.project}` : ""}
`;
      })
      .join("\n");
  }
  return `  snowflake:                  # Snowflake: signs in as ${w.user} with the key in Secret Manager
    name: ${w.database} (Snowflake)
    kind: snowflake
    secret: ${w.secret}
    account: ${w.account}
    user: ${w.user}
    role: ${w.role}
    warehouse: ${w.warehouse}
    database: ${w.database}
    schema: ${w.schema}
`;
}

/** A commented-out grant for the warehouse, so giving a group access is removing #s. */
export function renderWarehouseGrant(w: Warehouse | undefined): string {
  if (!w || w.kind === "none") return "";
  const id = w.kind === "bigquery" ? datasetConnectorId(w.datasets[0]!) : "snowflake";
  return `#
# Your warehouse is connected above, but nobody can read it until a group is granted here, e.g.:
#
#   - group: data@example.com
#     connector: ${id}
#     resources: ["*"]          # every table, or name them: [orders, customers]
#     access: read
`;
}

/** Asks which warehouse (if any) tools should reach. Skipped when policy.yaml already exists. */
export async function chooseWarehouse(a: Answers): Promise<Warehouse> {
  step("Connecting a data warehouse (optional)");
  say(dim("   If your company's data is in a warehouse, Kuriko can connect it now. Nobody can read it until you"));
  say(dim("   grant a group access in policy.yaml. Databases (Postgres) and APIs can be added there any time."));
  const kind = await select("\nIs your data in a warehouse?", [
    { label: "BigQuery", value: "bigquery" as const, hint: "Kuriko reads it with its own Google identity; no key needed" },
    { label: "Snowflake", value: "snowflake" as const, hint: "Kuriko signs in with a key it keeps in Secret Manager" },
    { label: "No warehouse", value: "none" as const, hint: "add data sources later in policy.yaml" },
  ]);
  if (kind === "bigquery") return chooseBigQuery(a);
  if (kind === "snowflake") return chooseSnowflake(a);
  return { kind: "none" };
}

async function chooseBigQuery(a: Answers): Promise<Warehouse> {
  for (;;) {
    say(dim("   Usually your data team's project, not the one Kuriko runs in."));
    const project = await ask("   Which Google Cloud project is the warehouse in?");
    if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project)) {
      warn("That isn't a Google Cloud project ID (e.g. acme-data).");
      continue;
    }
    const found = await spinning(`Looking for datasets in ${project}`, () => gcp.listDatasets(project));
    let datasets: string[];
    if (found?.length) {
      say(dim("   Pick the datasets tools may reach. Kuriko doesn't change who can read them: at the end of the"));
      say(dim("   install it prints the Terraform whoever manages them adds, to let Kuriko's gateway read just these."));
      datasets = await selectMany(
        "\nWhich datasets?",
        found.map((d) => ({ label: d.id, value: d.id, hint: d.location })),
        () => false,
      );
    } else {
      warn(found ? `${project} has no datasets you can see.` : `Couldn't list ${project}'s datasets (BigQuery may be off there, or your account can't see them).`);
      const typed = await ask("   Dataset names, separated by commas (or Enter to skip):");
      datasets = typed.split(",").map((d) => d.trim()).filter(Boolean);
      const bad = datasets.filter((d) => !BQ_DATASET.test(d));
      if (bad.length) {
        warn(`${bad.join(", ")} ${bad.length === 1 ? "isn't a dataset name" : "aren't dataset names"} (letters, digits and _).`);
        continue;
      }
    }
    if (!datasets.length) {
      if (await confirm("   No datasets picked. Continue without a warehouse?", true)) return { kind: "none" };
      continue;
    }
    done(`BigQuery: ${datasets.map((d) => `${project}.${d}`).join(", ")}`);
    return { kind: "bigquery", project, datasets };
  }
}

const askIdent = async (question: string, fallback?: string) => {
  for (;;) {
    const v = await ask(question, fallback);
    if (SF_IDENT.test(v)) return v;
    warn("Use letters, digits and _ (a name as you'd write it in Snowflake without quotes).");
  }
};

async function chooseSnowflake(a: Answers): Promise<Warehouse> {
  let account: string;
  for (;;) {
    account = (await ask("   Snowflake account identifier (orgname-accountname, from Admin → Accounts):")).replace(/\.snowflakecomputing\.com.*$/, "").replace(/^https?:\/\//, "");
    if (SF_ACCOUNT.test(account)) break;
    warn("That doesn't look like an account identifier, e.g. acme-analytics.");
  }
  const database = await askIdent("   Database tools read:");
  const schema = await askIdent("   Schema:", "PUBLIC");
  const warehouse = await askIdent("   Warehouse queries run on:", "COMPUTE_WH");
  const user = await askIdent("   User Kuriko signs in as:", "KURIKO_READER");
  const role = await askIdent("   Role it reads with:", "KURIKO_READ");

  const how = await select("\nKuriko signs in to Snowflake with a key pair. Which key?", [
    { label: "Make a new key now", value: "new" as const, hint: "recommended: the private key goes straight into Secret Manager" },
    { label: "Use a key file I already have", value: "file" as const, hint: "an unencrypted .p8 file" },
  ]);
  let pem: string;
  if (how === "new") {
    pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  } else {
    for (;;) {
      const path = (await ask("   Path to the private key file:")).replace(/^~(?=\/)/, homedir());
      if (!existsSync(path)) {
        warn(`There's no file at ${path}.`);
        continue;
      }
      pem = readFileSync(path, "utf8");
      try {
        createPrivateKey({ key: pem, format: "pem" });
        break;
      } catch {
        warn("That isn't an unencrypted private key. Make one without a passphrase: openssl pkcs8 -topk8 -nocrypt");
      }
    }
  }
  await spinning("Storing the key in Secret Manager", () => gcp.storeSecret(a.project, SNOWFLAKE_SECRET, pem));
  done(`Key stored as ${SNOWFLAKE_SECRET} ${dim("(only Kuriko's gateway will be able to read it)")}`);
  const publicKey = createPublicKey(createPrivateKey(pem)).export({ type: "spki", format: "pem" }).toString().replace(/-----[A-Z ]+-----|\s/g, "");

  manual("Set up Kuriko's user in Snowflake (as an ACCOUNTADMIN, in a worksheet)", [
    "Run this once. It makes a role that can only read this schema, and a user that signs in with Kuriko's key.",
    "",
    ...snowflakeSetupSql({ user, role, warehouse, database, schema, publicKey }).map((l) => `  ${bold(l)}`),
    "",
    how === "file"
      ? "If the user already has this key, the ALTER USER line changes nothing."
      : "The key above is the public half; the private half is only in Secret Manager.",
  ]);
  await ask("   Press Enter when you've run it.");
  done(`Snowflake: ${account}, ${database}.${schema} as ${user}`);
  return { kind: "snowflake", account, user, warehouse, database, schema, role, secret: SNOWFLAKE_SECRET };
}

/** The SQL that gives Kuriko a read-only role and a key-pair user. */
export function snowflakeSetupSql(s: { user: string; role: string; warehouse: string; database: string; schema: string; publicKey: string }): string[] {
  const at = `${s.database}.${s.schema}`;
  return [
    `CREATE ROLE IF NOT EXISTS ${s.role};`,
    `GRANT USAGE ON WAREHOUSE ${s.warehouse} TO ROLE ${s.role};`,
    `GRANT USAGE ON DATABASE ${s.database} TO ROLE ${s.role};`,
    `GRANT USAGE ON SCHEMA ${at} TO ROLE ${s.role};`,
    `GRANT SELECT ON ALL TABLES IN SCHEMA ${at} TO ROLE ${s.role};`,
    `GRANT SELECT ON FUTURE TABLES IN SCHEMA ${at} TO ROLE ${s.role};`,
    `CREATE USER IF NOT EXISTS ${s.user} TYPE = SERVICE DEFAULT_ROLE = ${s.role} DEFAULT_WAREHOUSE = ${s.warehouse};`,
    `ALTER USER ${s.user} SET RSA_PUBLIC_KEY = '${s.publicKey}';`,
    `GRANT ROLE ${s.role} TO USER ${s.user};`,
  ];
}
