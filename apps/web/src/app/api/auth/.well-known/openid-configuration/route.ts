// OpenID discovery for the issuer, used by the gateway to find the token signing keys (JWKS).
import { oauthProviderOpenIdConfigMetadata } from "@better-auth/oauth-provider";
import { getAuth } from "@/lib/auth.ts";

export const GET = (req: Request) => oauthProviderOpenIdConfigMetadata(getAuth())(req);
