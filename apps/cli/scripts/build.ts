// Builds the published CLI: one bundled, minified file (Node won't run TypeScript from inside an
// installed package), with the release version baked in and the Terraform module shipped beside it.
//   npm run build -w @kuriko/cli   →   apps/cli/dist (what `npm publish` sends, as the "kuriko" package)
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const cli = new URL("..", import.meta.url).pathname;
const repo = join(cli, "../..");
const dist = join(cli, "dist");
const { version, description } = JSON.parse(readFileSync(join(cli, "package.json"), "utf8")) as { version: string; description: string };

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist);

await build({
  entryPoints: [join(cli, "src/main.ts")],
  outfile: join(dist, "kuriko.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  minify: true,
  legalComments: "none",
  // Some dependencies (yaml) are CommonJS and require Node's built-ins; ESM output needs a real require.
  banner: { js: 'import { createRequire as __kurikoRequire } from "node:module"; const require = __kurikoRequire(import.meta.url);' },
  // main.ts's own "#!/usr/bin/env node" line is kept by esbuild.
  define: { __KURIKO_RELEASE__: JSON.stringify({ version }) },
});

// The module ships inside the package; each install gets its own copy in the installs repo.
cpSync(join(repo, "infra/terraform/gcp"), join(dist, "module"), { recursive: true, filter: (src) => !/[/\\]\.terraform([/\\]|$)/.test(src) });
cpSync(join(repo, "infra/terraform/azure"), join(dist, "module-azure"), { recursive: true, filter: (src) => !/[/\\]\.terraform([/\\]|$)/.test(src) && !/[/\\]examples([/\\]|$)/.test(src) });
cpSync(join(repo, "infra/terraform/aws"), join(dist, "module-aws"), { recursive: true, filter: (src) => !/[/\\]\.terraform([/\\]|$)/.test(src) && !/[/\\]examples([/\\]|$)/.test(src) });
cpSync(join(repo, "LICENSE"), join(dist, "LICENSE"));
cpSync(join(repo, "NOTICE"), join(dist, "NOTICE"));
writeFileSync(
  join(dist, "README.md"),
  `# kuriko

${description}

\`\`\`bash
npm i -g kuriko
kuriko help
\`\`\`

Kuriko runs in your own cloud (Google Cloud, Azure or AWS). You need that cloud's CLI and Terraform on
the machine you run this from, and a free access key, which \`kuriko install\` makes for you.

Open source under the Apache License 2.0: https://github.com/UseKuriko/kuriko
`,
);
writeFileSync(
  join(dist, "package.json"),
  JSON.stringify(
    {
      name: "kuriko",
      version,
      description,
      type: "module",
      bin: { kuriko: "kuriko.mjs" },
      files: ["kuriko.mjs", "module", "module-azure", "module-aws", "LICENSE", "NOTICE", "README.md"],
      engines: { node: ">=22.18" },
      license: "Apache-2.0",
      // npm checks provenance against this: it must name the repo the release workflow runs in.
      repository: { type: "git", url: "git+https://github.com/UseKuriko/kuriko.git" },
      homepage: "https://github.com/UseKuriko/kuriko",
    },
    null,
    2,
  ) + "\n",
);
console.log(`built kuriko ${version} → ${dist}`);
