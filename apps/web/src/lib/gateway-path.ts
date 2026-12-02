// The gateway's API paths kuriko-web may call, all under one tool. An id from a page's address goes
// into them, so one like "../x" or "x?y" must never become a different path.
const PATH = /^\/tools\/[a-z][a-z0-9-]{0,39}(\/[a-z0-9][a-z0-9-]*)+$/;

export const isGatewayPath = (path: string) => PATH.test(path);
