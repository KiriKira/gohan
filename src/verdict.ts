export type Verdict = "must" | "ok" | "filler" | "bad";

export const VERDICTS: Verdict[] = ["must", "ok", "filler", "bad"];

export const VERDICT_META: Record<Verdict, { label: string; emoji: string; color: string; hint: string }> = {
  must: { label: "必吃", emoji: "🔥", color: "#e8452c", hint: "专门跑一趟也值" },
  ok: { label: "可吃", emoji: "👌", color: "#2f9e6a", hint: "路过可以吃" },
  filler: { label: "果腹", emoji: "🍙", color: "#d49a1a", hint: "饿了能填饱肚子" },
  bad: { label: "拉完了", emoji: "💩", color: "#7b6656", hint: "千万别去" },
};

export const NO_VERDICT = { label: "待评价", emoji: "🍚", color: "#9a9187" };
