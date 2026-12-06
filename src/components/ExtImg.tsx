import { useState, type ReactNode } from "react";

/**
 * An image from another site (Tabelog's photo CDN): sent without a Referer, and replaced by
 * `fallback` (default: nothing) when it is missing or fails to load.
 */
export function ExtImg({
  src,
  className,
  fallback = null,
  render,
}: {
  src: string | null | undefined;
  className?: string;
  fallback?: ReactNode;
  /** Wraps the image, e.g. in a link; the wrapper disappears too when the image fails */
  render?: (img: ReactNode) => ReactNode;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  if (!src || failed === src) return <>{fallback}</>;
  const img = <img src={src} alt="" className={className} loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(src)} />;
  return <>{render ? render(img) : img}</>;
}
