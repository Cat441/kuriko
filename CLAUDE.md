# Working in this repo

Read the "Rules that don't bend" in README.md before changing anything in `apps/gateway`, `packages/access` or `packages/adapters`. They are the product's security claim; a change that weakens one is a bug even if tests pass.

- Keep `packages/access` pure: no I/O, no imports from other packages. Callers load groups and rows and pass them in.
- New cloud behaviour goes behind the interfaces in `packages/adapters/core`. App code never imports a cloud SDK directly.
- Every adapter must pass `runAdapterContract` from `@kuriko/adapter-core`. Add new guarantees to the contract, not to one adapter's tests.
- Source runs on Node's type stripping: erasable TypeScript only (no enums, namespaces, parameter properties), relative imports end in `.ts`, type-only imports use `import type`.
- Postgres is the only state store. Don't add Redis or similar without a reason that holds in every cloud.
- When you leave a gap or defer a decision, say so in the pull request, and open an issue for it if it should be done later.
