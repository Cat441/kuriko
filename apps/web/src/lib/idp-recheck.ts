/**
 * How often Kuriko goes back to the sign-in provider for each person: browser sessions end this long
 * after signing in there (never extended), and AI apps' tokens stop refreshing once it's been this
 * long since the person last signed in there. So someone the provider has removed loses access
 * within a day even if nobody runs `kuriko person remove`, and groups are never older than this.
 */
export const IDP_RECHECK_S = 24 * 60 * 60;

/** Whether the provider vouched for the person recently enough (`at`: their last sign-in there). */
export const signedInRecently = (at: Date | null | undefined, now = Date.now()) => !!at && now - at.getTime() <= IDP_RECHECK_S * 1000;
