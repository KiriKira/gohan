import { useEffect, useState } from "react";

/** Tiny history router: "/", "/p/:id", "/p/:id/review", "/p/:id/review/:reviewId", "/add", "/settings" */
export function usePath() {
  const [path, setPath] = useState(location.pathname);
  useEffect(() => {
    const on = () => setPath(location.pathname);
    addEventListener("popstate", on);
    addEventListener("gohan:navigate", on);
    return () => {
      removeEventListener("popstate", on);
      removeEventListener("gohan:navigate", on);
    };
  }, []);
  return path;
}

export function navigate(to: string, replace = false) {
  if (to === location.pathname) return;
  const go = () => {
    if (replace) history.replaceState(null, "", to);
    else history.pushState(null, "", to);
    dispatchEvent(new Event("gohan:navigate"));
  };
  // Smooth panel swaps where supported
  const doc = document as Document & { startViewTransition?: (cb: () => void) => unknown };
  if (doc.startViewTransition && !matchMedia("(prefers-reduced-motion: reduce)").matches) doc.startViewTransition(go);
  else go();
}

export function parsePath(path: string) {
  const m = path.match(/^\/p\/([\w-]+)(\/review(?:\/([\w-]+))?)?\/?$/);
  if (m) return { view: m[2] ? ("review" as const) : ("place" as const), id: m[1], reviewId: m[3] ?? null };
  if (path.startsWith("/add")) return { view: "add" as const, id: null, reviewId: null };
  if (path.startsWith("/settings")) return { view: "settings" as const, id: null, reviewId: null };
  return { view: "home" as const, id: null, reviewId: null };
}
