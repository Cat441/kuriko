// RFC 8414 metadata for the issuer http(s)://<host>/api/auth. MCP clients find it from the
// gateway's protected-resource metadata.
import { oauthProviderAuthServerMetadata } from "@better-auth/oauth-provider";
import { getAuth } from "@/lib/auth.ts";

export const GET = (req: Request) => oauthProviderAuthServerMetadata(getAuth())(req);
