// policy.yaml's text to a checked policy: the one reader, for the migrate job (which is given the file
// itself) and the CLI. Its own export, so only they load a YAML parser.
import { parse, YAMLParseError } from "yaml";
import { PolicyFileError, parsePolicy, secretRefIn, type PolicyState } from "./policy-file.ts";

/** Reads and checks a policy file. Secrets are named in it; this resolves their references in `store` (a project id, or a Key Vault address). */
export function readPolicyFile(text: string, store: string): PolicyState {
  let raw: unknown;
  try {
    raw = parse(text, { prettyErrors: true, uniqueKeys: true });
  } catch (e) {
    if (e instanceof YAMLParseError) throw new PolicyFileError([`It isn't valid YAML: ${e.message.split("\n")[0]}`]);
    throw e;
  }
  return parsePolicy(raw, secretRefIn(store));
}
