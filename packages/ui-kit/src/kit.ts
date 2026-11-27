// kit.js: what a tool's pages import from ./_kuriko/ui/1/kit.js. React, htm (JSX-like markup with
// no build step), the shadcn components themed as Kuriko, and Tailwind compiled in the page.
// Charts are in charts.js and icons in icons.js, so a page only downloads what it uses.
import "./theme.ts";
import "@tailwindcss/browser";
import React from "react";
import { createRoot } from "react-dom/client";
import htm from "htm";
import { Toaster } from "./components/sonner";
import { TooltipProvider } from "./components/tooltip";

export { React, createRoot };
export { createPortal } from "react-dom";
export {
  Fragment, Suspense, createContext, forwardRef, lazy, memo, startTransition, use, useActionState, useCallback,
  useContext, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useOptimistic, useReducer, useRef,
  useState, useSyncExternalStore, useTransition,
} from "react";

/** JSX-like markup with no build step: html`<${Button} onClick=${go}>Save<//>`. */
export const html = htm.bind(React.createElement);

let root: ReturnType<typeof createRoot> | null = null;
/**
 * Puts the app on the page (in #root, or the body), with tooltips and toasts ready. Call it again to
 * re-render with new props.
 */
export function render(app: React.ReactNode, into: Element = document.getElementById("root") ?? document.body) {
  root ??= createRoot(into);
  const toaster = React.createElement(Toaster, { richColors: true });
  root.render(React.createElement(TooltipProvider, { delayDuration: 200, children: React.createElement(React.Fragment, null, app, toaster) }));
}

export { cn } from "./lib/utils";
export { toast } from "sonner";
export * from "./components/accordion";
export * from "./components/alert";
export * from "./components/alert-dialog";
export * from "./components/avatar";
export * from "./components/badge";
export * from "./components/button";
export * from "./components/card";
export * from "./components/checkbox";
export * from "./components/collapsible";
export * from "./components/command";
export * from "./components/dialog";
export * from "./components/dropdown-menu";
export * from "./components/hover-card";
export * from "./components/input";
export * from "./components/label";
export * from "./components/popover";
export * from "./components/progress";
export * from "./components/radio-group";
export * from "./components/scroll-area";
export * from "./components/select";
export * from "./components/separator";
export * from "./components/sheet";
export * from "./components/skeleton";
export * from "./components/slider";
export * from "./components/sonner";
export * from "./components/switch";
export * from "./components/table";
export * from "./components/tabs";
export * from "./components/textarea";
export * from "./components/toggle";
export * from "./components/toggle-group";
export * from "./components/tooltip";
