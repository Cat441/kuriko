"use client";

import { useEffect } from "react";

/** Takes the used-up check out of the address bar, so a copied link or a reload starts a fresh one. */
export function DropCheck() {
  useEffect(() => {
    const url = new URL(window.location.href);
    if (!url.searchParams.has("check")) return;
    url.searchParams.delete("check");
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  }, []);
  return null;
}
