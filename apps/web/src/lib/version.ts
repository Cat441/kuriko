// Which Kuriko this install runs, for its admins. Set from the web image's tag by the Terraform
// module (KURIKO_VERSION), so it's the version of the code that's actually serving.

/** Release versions are semver (0.12.0, or 0.12.0-canary.3); a development build's is a commit. */
const RELEASE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

export interface VersionInfo {
  /** As the image tag has it, or null when this process wasn't told (the local stack). */
  version: string | null;
  /** In words, for the admin pages. */
  label: string;
  kind: "release" | "prerelease" | "development" | "unknown";
}

export function describeVersion(raw: string | null | undefined): VersionInfo {
  const v = raw?.trim() || null;
  if (!v) return { version: null, label: "Unknown (set by kuriko install and upgrade)", kind: "unknown" };
  if (RELEASE.test(v)) return v.includes("-") ? { version: v, label: `${v} (a prerelease)`, kind: "prerelease" } : { version: v, label: v, kind: "release" };
  // A development build is tagged with its commit (plus -dirty-… when built from uncommitted changes).
  return { version: v, label: `A development build (commit ${v.replace(/-dirty-.*$/, "")}${/-dirty-/.test(v) ? ", with uncommitted changes" : ""})`, kind: "development" };
}
