import { useEffect, useState } from "react";
import { Pic } from "./Pic";
import { t } from "../i18n";

export function Lightbox({ photos, start, onClose }: { photos: { url: string; alt?: string }[]; start: number; onClose(): void }) {
  const [i, setI] = useState(start);
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key === "ArrowRight") setI((x) => Math.min(photos.length - 1, x + 1));
      if (e.key === "ArrowLeft") setI((x) => Math.max(0, x - 1));
    };
    addEventListener("keydown", on);
    return () => removeEventListener("keydown", on);
  }, [photos.length, onClose]);
  let touchX = 0;
  return (
    <div
      className="lightbox"
      onClick={onClose}
      onTouchStart={(e) => (touchX = e.touches[0].clientX)}
      onTouchEnd={(e) => {
        const dx = e.changedTouches[0].clientX - touchX;
        if (dx < -50) setI((x) => Math.min(photos.length - 1, x + 1));
        if (dx > 50) setI((x) => Math.max(0, x - 1));
      }}
    >
      <Pic key={photos[i].url} src={photos[i].url} alt={photos[i].alt} onClick={(e) => e.stopPropagation()} />
      {photos.length > 1 && (
        <>
          <button className="lb-nav prev" disabled={i === 0} onClick={(e) => (e.stopPropagation(), setI(i - 1))}>
            ‹
          </button>
          <button className="lb-nav next" disabled={i === photos.length - 1} onClick={(e) => (e.stopPropagation(), setI(i + 1))}>
            ›
          </button>
          <div className="lb-count">
            {i + 1} / {photos.length}
          </div>
        </>
      )}
      <button className="lb-close" aria-label={t("关闭")}>
        ✕
      </button>
    </div>
  );
}
