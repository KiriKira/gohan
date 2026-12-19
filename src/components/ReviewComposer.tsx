import { useEffect, useRef, useState } from "react";
import { api, compressImage, type Review, type VirtualAccount } from "../api";
import { Avatar } from "./Ratings";
import { navigate } from "../router";
import { VERDICT_META, VERDICTS, type Verdict } from "../verdict";
import { t } from "../i18n";

interface Upload {
  key: string;
  preview: string;
  id?: string;
  error?: string;
}

const MAX_PHOTOS = 20;

/** Writes a new post, or edits one of yours when reviewId is given. Everything is optional but not all of it. */
export function ReviewComposer({
  placeId,
  reviewId,
  placeName,
  accounts,
  onPosted,
  toast,
}: {
  placeId: string;
  reviewId?: string;
  placeName?: string;
  /** Admins: the virtual accounts they can post as (empty for everyone else) */
  accounts: VirtualAccount[];
  onPosted(): void;
  toast(m: string): void;
}) {
  const [verdict, setVerdict] = useState<Verdict | null>(null);
  const [body, setBody] = useState("");
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [busy, setBusy] = useState(false);
  const [drag, setDrag] = useState(false);
  const [original, setOriginal] = useState<Review | null>(null);
  const [name, setName] = useState(placeName);
  // Posting as a virtual account (admins): picked here, or preselected with ?as=<account id>
  // (kept as the raw id: the account list may arrive after this page opens)
  const [asId, setAsId] = useState<number | null>(() => Number(new URLSearchParams(location.search).get("as")) || null);
  const account = accounts.find((a) => a.id === (original ? original.user.id : asId)) ?? null;
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!reviewId) return;
    let live = true;
    api
      .place(placeId)
      .then((p) => {
        if (!live) return;
        setName(p.name);
        const r = p.reviews.find((x) => x.id === reviewId);
        if (!r) return toast(t("这条点评不存在了"));
        setOriginal(r);
        setVerdict(r.verdict);
        setBody(r.body);
        setUploads(r.photos.map((ph) => ({ key: ph.id, preview: ph.alt ?? ph.url, id: ph.id })));
      })
      .catch((e) => toast(e.message));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [placeId, reviewId]);

  const addFiles = async (files: FileList | File[]) => {
    const list = [...files].filter((f) => f.type.startsWith("image/") || /\.hei[cf]$/i.test(f.name)).slice(0, MAX_PHOTOS - uploads.length);
    for (const file of list) {
      const key = crypto.randomUUID();
      const preview = URL.createObjectURL(file);
      setUploads((u) => [...u, { key, preview }]);
      (async () => {
        try {
          const { blob, alt, width, height } = await compressImage(file);
          const form = new FormData();
          form.set("file", blob, file.name);
          if (alt) form.set("alt", alt, "alt.webp");
          if (width) form.set("width", String(width));
          if (height) form.set("height", String(height));
          const res = await api.uploadPhoto(form);
          setUploads((u) => u.map((x) => (x.key === key ? { ...x, id: res.id } : x)));
        } catch (e) {
          setUploads((u) => u.map((x) => (x.key === key ? { ...x, error: (e as Error).message } : x)));
        }
      })();
    }
  };

  const pending = uploads.some((u) => !u.id && !u.error);
  const photoIds = uploads.filter((u) => u.id).map((u) => u.id!);
  const empty = !verdict && !body.trim() && !photoIds.length;
  const editing = !!reviewId;
  const loading = editing && !original;

  const submit = async () => {
    if (empty) return;
    setBusy(true);
    try {
      if (editing) {
        await api.updateReview(reviewId!, { verdict, body, photo_ids: photoIds });
        toast(t("已保存"));
      } else {
        await api.review(placeId, { verdict, body, photo_ids: photoIds, ...(account ? { as: account.id } : {}) });
        toast(verdict ? t("点评已发布") : t("已发布，评价可以之后再补"));
      }
      onPosted();
      navigate(`/p/${placeId}`, true);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className={`composer ${drag ? "drag" : ""}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDrag(true);
      }}
      onDragLeave={() => setDrag(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDrag(false);
        addFiles(e.dataTransfer.files);
      }}
      onPaste={(e) => e.clipboardData.files.length && addFiles(e.clipboardData.files)}
    >
      <div className="detail-top">
        <button className="icon-btn" onClick={() => navigate(`/p/${placeId}`)} aria-label={t("返回")}>
          ←
        </button>
        <div className="grow composer-title">
          <div className="muted small">
            {editing ? t("编辑点评") : t("点评")}
            {account && ` · ${account.name}`}
          </div>
          <div className="name">{name ?? placeName ?? "…"}</div>
        </div>
      </div>

      {/* Admins: write as yourself, or as a virtual account (its notes stay out of the friends' list) */}
      {!editing && accounts.length > 0 && (
        <div className="as-account" role="radiogroup" aria-label={t("以谁的身份")}>
          <span className="muted small">{t("身份")}</span>
          <button role="radio" aria-checked={!account} className={`chip ${!account ? "on" : ""}`} onClick={() => setAsId(null)}>
            {t("我自己")}
          </button>
          {accounts.map((a) => (
            <button key={a.id} role="radio" aria-checked={account?.id === a.id} className={`chip ${account?.id === a.id ? "on" : ""}`} onClick={() => setAsId(a.id)}>
              <Avatar user={a} size={20} /> {a.name}
            </button>
          ))}
        </div>
      )}

      <h3 className="q">
        {t("这家店——")}<span className="muted small q-hint">{verdict ? t("再点一次可以取消") : t("还没想好可以先不选")}</span>
      </h3>
      <div className="verdicts" role="radiogroup">
        {VERDICTS.map((v) => {
          const m = VERDICT_META[v];
          return (
            <button
              key={v}
              role="radio"
              aria-checked={verdict === v}
              className={`verdict-opt ${verdict === v ? "on" : ""}`}
              style={{ "--c": m.color } as React.CSSProperties}
              onClick={() => setVerdict(verdict === v ? null : v)}
            >
              <span className="v-emoji">{m.emoji}</span>
              <span className="v-label">{m.label}</span>
              <span className="v-hint">{m.hint}</span>
            </button>
          );
        })}
      </div>

      <textarea
        className="body"
        placeholder={account ? t("出自哪期视频 / 文章？对方怎么评价？（可选）") : t("点了什么？味道怎么样？排了多久？（可选）")}
        value={body}
        onChange={(e) => setBody(e.target.value)}
        rows={5}
      />

      <div className="uploads">
        {uploads.map((u) => (
          <div key={u.key} className={`up ${u.id ? "done" : u.error ? "err" : "loading"}`} title={u.error}>
            <img src={u.preview} alt="" />
            <button className="up-x" onClick={() => setUploads((x) => x.filter((y) => y.key !== u.key))} aria-label={t("移除")}>
              ✕
            </button>
          </div>
        ))}
        {uploads.length < MAX_PHOTOS && (
          <button className="up add" onClick={() => fileRef.current?.click()}>
            <span>＋</span>
            <small>{t("照片")}</small>
          </button>
        )}
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files) addFiles(e.target.files);
            e.target.value = "";
          }}
        />
      </div>

      <button className="btn primary block lg" disabled={empty || busy || pending || loading} onClick={submit}>
        {loading
          ? t("加载中…")
          : busy
            ? t("保存中…")
            : pending
              ? t("照片上传中…")
              : empty
                ? t("选个评价，或者写点什么、放几张图")
                : editing
                  ? verdict
                    ? `${t("保存")} · ${VERDICT_META[verdict].label}`
                    : t("保存（暂不评价）")
                  : verdict
                    ? `${t("发布")} · ${VERDICT_META[verdict].label}`
                    : t("先发布，评价以后再补")}
      </button>
    </div>
  );
}
