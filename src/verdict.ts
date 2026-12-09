import { t } from "./i18n";

export type Verdict = "must" | "ok" | "filler" | "bad";

export const VERDICTS: Verdict[] = ["must", "ok", "filler", "bad"];

export const VERDICT_META: Record<Verdict, { label: string; emoji: string; color: string; hint: string }> = {
  must: { label: t("必吃"), emoji: "🔥", color: "#e8452c", hint: t("专门跑一趟也值") },
  ok: { label: t("可吃"), emoji: "👌", color: "#2f9e6a", hint: t("路过可以吃") },
  filler: { label: t("果腹"), emoji: "🍙", color: "#d49a1a", hint: t("饿了能填饱肚子") },
  bad: { label: t("拉完了"), emoji: "💩", color: "#7b6656", hint: t("千万别去") },
};

export const NO_VERDICT = { label: t("待评价"), emoji: "🍚", color: "#9a9187" };

/** 想吃: on someone's list of places to try */
export const WANT = { label: t("想吃"), emoji: "🤤", color: "#1d1a16" };
