import { useRef, useState } from "react";
import { api, compressImage } from "../api";
import { navigate } from "../router";
import { VERDICT_META, VERDICTS, type Verdict } from "../verdict";

interface Upload {
  key: string;
  preview: string;
  id?: string;
  error?: string;
}

export function ReviewComposer({ placeId, placeName, onPosted, toast }: { placeId: string; placeName?: string; onPosted(): void; toast(m: string): void }) {
  const [verdict, setVerdict] = useState<Verdict | null>(null);
  const [body, setBody] = useState("");
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [busy, setBusy] = useState(false);
  const [drag, setDrag] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const addFiles = async (files: FileList | File[]) => {
    const list = [...files].filter((f) => f.type.startsWith("image/") || /\.hei[cf]$/i.test(f.name)).slice(0, 12 - uploads.length);
    for (const file of list) {
      const key = crypto.randomUUID();
      const preview = URL.createObjectURL(file);
      setUploads((u) => [...u, { key, preview }]);
      (async () => {
        try {
          const { blob, width, height } = await compressImage(file);
          const form = new FormData();
          form.set("file", blob, file.name);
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

  const submit = async () => {
    if (!verdict) return;
    setBusy(true);
    try {
      await api.review(placeId, { verdict, body, photo_ids: uploads.filter((u) => u.id).map((u) => u.id!) });
      onPosted();
      toast("点评已发布");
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
        <button className="icon-btn" onClick={() => navigate(`/p/${placeId}`)} aria-label="返回">
          ←
        </button>
        <div className="grow composer-title">
          <div className="muted small">点评</div>
          <div className="name">{placeName ?? "…"}</div>
        </div>
      </div>

      <h3 className="q">这家店——</h3>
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
              onClick={() => setVerdict(v)}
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
        placeholder="点了什么？味道怎么样？排了多久？（可选）"
        value={body}
        onChange={(e) => setBody(e.target.value)}
        rows={5}
      />

      <div className="uploads">
        {uploads.map((u) => (
          <div key={u.key} className={`up ${u.id ? "done" : u.error ? "err" : "loading"}`} title={u.error}>
            <img src={u.preview} alt="" />
            <button className="up-x" onClick={() => setUploads((x) => x.filter((y) => y.key !== u.key))} aria-label="移除">
              ✕
            </button>
          </div>
        ))}
        {uploads.length < 12 && (
          <button className="up add" onClick={() => fileRef.current?.click()}>
            <span>＋</span>
            <small>照片</small>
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

      <button className="btn primary block lg" disabled={!verdict || busy || pending} onClick={submit}>
        {busy ? "发布中…" : pending ? "照片上传中…" : verdict ? `发布 · ${VERDICT_META[verdict].label}` : "先选一个评价"}
      </button>
    </div>
  );
}
