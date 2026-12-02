/**
 * Whether the identity provider says this email isn't verified (the claim as sent: some send text).
 * Only an explicit no: Entra ID sends no such claim. The gateway checks tokens the same way.
 */
export const saysUnverified = (claim: unknown) => claim === false || (typeof claim === "string" && claim.trim().toLowerCase() === "false");
