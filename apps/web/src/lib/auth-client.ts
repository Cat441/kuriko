import { createAuthClient } from "better-auth/react";
import { ssoClient } from "@better-auth/sso/client";
import { oauthProviderClient } from "@better-auth/oauth-provider/client";

export const authClient = createAuthClient({ plugins: [ssoClient(), oauthProviderClient()] });
