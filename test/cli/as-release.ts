// Runs the kuriko CLI from source as release KURIKO_TEST_VERSION, the way Kuriko's provisioner does
// (useRelease), so its tests take the release paths: no git checkout to read, no images to build.
import { fileURLToPath } from "node:url";
import "./fake-fetch.ts"; // before anything can reach the network
import { useRelease } from "../../apps/cli/src/release.ts";

const version = process.env.KURIKO_TEST_VERSION;
if (!version) throw new Error("KURIKO_TEST_VERSION isn't set");
useRelease(version, fileURLToPath(new URL("../../infra/terraform/gcp", import.meta.url)));
await import("../../apps/cli/src/main.ts");
