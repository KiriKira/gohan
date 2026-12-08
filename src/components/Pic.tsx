import type { ImgHTMLAttributes } from "react";

/**
 * A friend's photo. AVIF photos come with a WebP copy (`alt`): browsers without AVIF
 * (iOS < 16, old desktops) skip the <source> and load the copy, with no script involved.
 */
export function Pic({ src, alt, ...rest }: { src: string; alt?: string | null } & Omit<ImgHTMLAttributes<HTMLImageElement>, "src" | "alt">) {
  if (!alt) return <img src={src} alt="" {...rest} />;
  return (
    <picture>
      <source srcSet={src} type="image/avif" />
      <img src={alt} alt="" {...rest} />
    </picture>
  );
}
