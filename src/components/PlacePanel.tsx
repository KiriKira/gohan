import { useEffect, useState } from "react";
import { Pic } from "./Pic";
import { useWheelX } from "./useWheelX";
import { api, loginUrl, timeAgo, type Photo, type PlaceDetail, type Review, type User, type VirtualAccount } from "../api";
import { navigate } from "../router";
import { Avatar, ExternalRatings, VerdictBar, VerdictPill } from "./Ratings";
import { Lightbox } from "./Lightbox";
import { ExtImg } from "./ExtImg";
import { GENRE_NAMES } from "../genres";
import { PREFECTURES } from "../../shared/jp";
import { areaName, t } from "../i18n";
import { WANT } from "../verdict";

interface Props {
  id: string;
  me: User | null;
  /** Logged in and allowed to post (group member / whitelisted / approved) */
  canPost: boolean;
  /** Site admin: can edit and delete any place */
  admin: boolean;
  /** Virtual accounts (all of them; the ones listing this place are in place.from) */
  accounts: VirtualAccount[];
  version: number;
  onChanged(): void;
  toast(msg: string): void;
  onLoaded(p: PlaceDetail): void;
}

export function PlacePanel({ id, me, canPost, admin, accounts, version, onChanged, toast, onLoaded }: Props) {
  const [place, setPlace] = useState<PlaceDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lb, setLb] = useState<{ photos: Photo[]; i: number } | null>(null);
  const stripRef = useWheelX<HTMLDivElement>();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [wantBusy, setWantBusy] = useState(false);

  useEffect(() => {
    let live = true;
    setError(null);
    api
      .place(id)
      .then((p) => {
        if (!live) return;
        setPlace(p);
        onLoaded(p);
      })
      .catch((e) => live && setError(e.message));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, version]);

  if (error)
    return (
      <div className="empty">
        <div className="empty-emoji">🤔</div>
        <p>{error}</p>
        <button className="btn" onClick={() => navigate("/")}>
          {t("返回")}
        </button>
      </div>
    );
  if (!place || place.id !== id) return <PanelSkeleton />;

  const allPhotos = place.reviews.flatMap((r) => r.photos);
  // Friends' posts and virtual accounts' notes are shown apart: only friends' count as "朋友们怎么说"
  const friendReviews = place.reviews.filter((r) => r.user.id > 0);
  const listedBy = accounts.filter((a) => String(a.id) in place.from);
  const notListedBy = accounts.filter((a) => !(String(a.id) in place.from));
  const manageAccounts = admin && canPost;
  const mine = me ? friendReviews.find((r) => r.user.id === me.id) : undefined;
  // The place itself is edited by whoever added it, and by admins
  const canEdit = canPost && !!me && (place.created_by === me.id || admin);
  const othersPosted = place.reviews.some((r) => r.user.id !== me?.id);
  const iWant = !!me && place.want_by.includes(me.id);

  const toggleWant = async () => {
    setWantBusy(true);
    try {
      setPlace(await api.want(place.id, !iWant));
      onChanged();
      toast(iWant ? t("已从想吃移除") : t("已加到想吃 🤤"));
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setWantBusy(false);
    }
  };
  const canDelete = canEdit && (admin || !othersPosted);

  const refresh = async () => {
    setBusy(true);
    try {
      setPlace(await api.refresh(place.id));
      onChanged();
      toast(t("评分已更新"));
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const share = async () => {
    const url = `${location.origin}/p/${place.id}`;
    if (navigator.share) await navigator.share({ title: place.name, url }).catch(() => {});
    else {
      await navigator.clipboard.writeText(url);
      toast(t("链接已复制"));
    }
  };

  const list = async (s: VirtualAccount) => {
    try {
      setPlace(await api.list(s.id, place.id));
      onChanged();
      toast(t("已加到「{name}」", { name: s.name }));
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const unlist = async (s: VirtualAccount) => {
    const n = place.reviews.filter((r) => r.user.id === s.id).length;
    if (!confirm(n ? t("从「{name}」移除这家店，并删除它在这里的 {n} 条记录？", { name: s.name, n }) : t("从「{name}」移除这家店？", { name: s.name })))
      return;
    try {
      const res = await api.unlist(s.id, place.id);
      onChanged();
      if (res.deleted) {
        toast(t("已删除"));
        navigate("/", true);
      } else {
        setPlace(await api.place(place.id));
        toast(t("已移除"));
      }
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const reviewItem = (r: Review, opts: { canManage: boolean; compact?: boolean }) => {
    const photos = r.photos;
    return (
      <li key={r.id} className={`review ${opts.compact ? "compact" : ""}`}>
        <div className="review-head">
          {!opts.compact && <Avatar user={r.user} size={34} />}
          <div className="grow">
            {!opts.compact && <div className="review-name">{r.user.name}</div>}
            <div className="muted small">
              {timeAgo(r.created_at)}
              {r.updated_at - r.created_at > 60 && t(" · 已编辑")}
            </div>
          </div>
          <VerdictPill verdict={r.verdict} size="sm" />
        </div>
        {r.body && <p className="review-body">{r.body}</p>}
        {photos.length > 0 && (
          <div className={`review-photos n${Math.min(photos.length, 4)}`}>
            {photos.slice(0, 4).map((ph, i) => (
              <button key={ph.id} onClick={() => setLb({ photos, i })}>
                <Pic src={ph.url} alt={ph.alt} loading="lazy" />
                {i === 3 && photos.length > 4 && <span className="more">+{photos.length - 4}</span>}
              </button>
            ))}
          </div>
        )}
        {opts.canManage && (
          <div className="review-actions">
            <button className="link small" onClick={() => navigate(`/p/${place.id}/review/${r.id}`)}>
              {r.verdict ? t("编辑") : t("补评价 / 编辑")}
            </button>
            <button
              className="link danger small"
              onClick={async () => {
                if (!confirm(t("删除这条点评和它的照片？"))) return;
                try {
                  await api.deleteReview(r.id);
                  setPlace(await api.place(place.id));
                  onChanged();
                } catch (e) {
                  toast((e as Error).message);
                }
              }}
            >
              {t("删除")}
            </button>
          </div>
        )}
      </li>
    );
  };

  const directions = place.google_url ?? `https://www.google.com/maps/search/?api=1&query=${place.lat},${place.lng}`;

  return (
    <div className="detail">
      <div className="detail-top">
        <button className="icon-btn" onClick={() => navigate("/")} aria-label={t("返回")}>
          ←
        </button>
        <div className="grow" />
        {canEdit && (
          <button className="icon-btn" onClick={() => setEditing((x) => !x)} aria-label={t("编辑店铺信息")} title={t("编辑店铺信息")}>
            <span className="flip-x">✎</span>
          </button>
        )}
      </div>

      {(place.tabelog_image || allPhotos.length > 0) && (
        <div className="strip" ref={stripRef}>
          {/* Tabelog's photo of the shop leads (credited and linked); friends' photos follow */}
          <ExtImg
            src={place.tabelog_image}
            render={(img) => (
              <a className="ext-photo" href={place.tabelog_url ?? undefined} target="_blank" rel="noreferrer">
                {img}
                <span>{t("📷 食べログ")}</span>
              </a>
            )}
          />
          {allPhotos.map((ph, i) => (
            <button key={ph.id} onClick={() => setLb({ photos: allPhotos, i })}>
              <Pic src={ph.url} alt={ph.alt} loading="lazy" />
            </button>
          ))}
        </div>
      )}

      <header className="detail-head">
        <h1>{place.name}</h1>
        <div className="muted">
          {[place.genre, [areaName(place.prefecture), place.area].filter(Boolean).join(" ")].filter(Boolean).join(" · ")}
        </div>
        {place.address && <div className="addr">{place.address}</div>}
      </header>

      {editing && canEdit ? (
        <EditPlace
          place={place}
          onDelete={
            canDelete
              ? async () => {
                  const n = place.reviews.length;
                  if (!confirm(n ? t("删除这家店和它的 {n} 条点评（含照片）？不能恢复。", { n }) : t("删除这家店？"))) return;
                  try {
                    await api.deletePlace(place.id);
                    onChanged();
                    toast(t("已删除"));
                    navigate("/", true);
                  } catch (e) {
                    toast((e as Error).message);
                  }
                }
              : undefined
          }
          onDone={(p) => {
            setEditing(false);
            if (p) {
              setPlace(p);
              onChanged();
              toast(t("已保存"));
            }
          }}
          toast={toast}
        />
      ) : (
        <>
          <ExternalRatings place={place} />
          <div className="detail-actions">
            <a className="btn" href={directions} target="_blank" rel="noreferrer">
              {t("🧭 导航")}
            </a>
            <button className="btn" onClick={share}>
              {t("🔗 分享")}
            </button>
            {(place.google_place_id || place.google_url || place.tabelog_url) && canPost && (
              <button className="btn" onClick={refresh} disabled={busy}>
                {busy ? t("更新中…") : t("↻ 刷新评分")}
              </button>
            )}
            {canPost && (
              <button
                className={`btn want-btn ${iWant ? "on" : ""}`}
                onClick={toggleWant}
                disabled={wantBusy}
                aria-pressed={iWant}
                aria-label={t("想吃")}
                title={iWant ? t("从想吃移除") : t("想吃")}
              >
                <span className="want-emoji">{WANT.emoji}</span>
              </button>
            )}
          </div>
        </>
      )}

      {place.wanters.length > 0 && (
        <div className="wanters">
          <span className="wanters-faces">
            {place.wanters.slice(0, 5).map((w) => (
              <Avatar key={w.user.id} user={w.user} size={24} />
            ))}
          </span>
          <span className="muted small">
            {t("{names} 想吃", {
              names:
                place.wanters
                  .slice(0, 3)
                  .map((w) => (w.user.id === me?.id ? t("我") : w.user.name))
                  .join(t("、")) + (place.wanters.length > 3 ? t(" 等 {n} 人", { n: place.wanters.length }) : ""),
            })}
          </span>
        </div>
      )}

      <section className="friends">
        <div className="section-head">
          <h2>{t("朋友们怎么说")}</h2>
          {place.verdict && <VerdictPill verdict={place.verdict} />}
        </div>
        <VerdictBar counts={place.counts} />

        {me && canPost ? (
          mine && !mine.verdict ? (
            <button className="btn primary block" onClick={() => navigate(`/p/${place.id}/review/${mine.id}`)}>
              {t("✍️ 补上评价")}
            </button>
          ) : (
            <button className="btn primary block" onClick={() => navigate(`/p/${place.id}/review`)}>
              {mine ? t("再记一次") : t("✍️ 写点评")}
            </button>
          )
        ) : me ? (
          <button className="btn block" disabled>
            {t("⏳ 审批通过后就能点评")}
          </button>
        ) : (
          <a className="btn tg block" href={loginUrl()}>
            {t("用 Telegram 登录后点评")}
          </a>
        )}

        {friendReviews.length === 0 && <p className="muted center pad">{t("还没有人点评，来当第一个吧")}</p>}
        <ul className="reviews">{friendReviews.map((r) => reviewItem(r, { canManage: me?.id === r.user.id && canPost }))}</ul>
      </section>

      {/* Virtual accounts' lists (e.g. a YouTuber's): their notes, apart from friends' */}
      {(listedBy.length > 0 || (manageAccounts && notListedBy.length > 0)) && (
        <section className="listed-by">
          {listedBy.map((acc) => {
            const notes = place.reviews.filter((r) => r.user.id === acc.id);
            return (
              <div key={acc.id} className="account-block">
                <div className="account-head">
                  <Avatar user={acc} size={34} />
                  <div className="grow">
                    <div className="review-name">
                      {acc.link ? (
                        <a href={acc.link} target="_blank" rel="noreferrer">
                          {acc.name}
                        </a>
                      ) : (
                        acc.name
                      )}
                    </div>
                    {acc.bio && <div className="muted small">{acc.bio}</div>}
                  </div>
                  {notes.length === 0 && <span className="muted small">{t("已收录")}</span>}
                </div>
                {notes.length > 0 && <ul className="reviews">{notes.map((r) => reviewItem(r, { canManage: manageAccounts, compact: true }))}</ul>}
                {manageAccounts && (
                  <div className="review-actions">
                    <button className="link small" onClick={() => navigate(`/p/${place.id}/review?as=${acc.id}`)}>
                      {t("✍️ 以「{name}」记一笔", { name: acc.name })}
                    </button>
                    <button className="link danger small" onClick={() => unlist(acc)}>
                      {t("从「{name}」移除", { name: acc.name })}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
          {manageAccounts && notListedBy.length > 0 && (
            <div className="account-add">
              <span className="muted small">{t("也收录到：")}</span>
              {notListedBy.map((acc) => (
                <button key={acc.id} className="chip" onClick={() => list(acc)}>
                  <Avatar user={acc} size={20} /> {acc.name}
                </button>
              ))}
            </div>
          )}
        </section>
      )}
      {place.creator && (
        <p className="muted small center pad">
          {t("由 {name} 添加于 {time}", { name: place.creator.name, time: timeAgo(place.created_at) })}
        </p>
      )}
      {lb && <Lightbox photos={lb.photos} start={lb.i} onClose={() => setLb(null)} />}
    </div>
  );
}

function EditPlace({
  place,
  onDone,
  onDelete,
  toast,
}: {
  place: PlaceDetail;
  onDone(p?: PlaceDetail): void;
  onDelete?: () => void;
  toast(m: string): void;
}) {
  const [f, setF] = useState({
    name: place.name,
    genre: place.genre ?? "",
    prefecture: place.prefecture ?? "",
    area: place.area ?? "",
    address: place.address ?? "",
    google_url: place.google_url ?? "",
    tabelog_url: place.tabelog_url ?? "",
  });
  const [busy, setBusy] = useState(false);
  const field = (k: keyof typeof f, label: string, ph = "") => (
    <label className="field">
      <span>{label}</span>
      <input value={f[k]} placeholder={ph} onChange={(e) => setF({ ...f, [k]: e.target.value })} />
    </label>
  );
  return (
    <form
      className="edit"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        try {
          onDone(await api.updatePlace(place.id, f));
        } catch (err) {
          toast((err as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      {field("name", t("店名"))}
      <label className="field">
        <span>{t("类型")}</span>
        <input list="genre-list-edit" value={f.genre} placeholder="ラーメン" onChange={(e) => setF({ ...f, genre: e.target.value })} />
        <datalist id="genre-list-edit">
          {GENRE_NAMES.map((g) => (
            <option key={g} value={g} />
          ))}
        </datalist>
      </label>
      <div className="row2">
        <label className="field">
          <span>{t("都道府県")}</span>
          <select value={f.prefecture} onChange={(e) => setF({ ...f, prefecture: e.target.value })}>
            <option value="">—</option>
            {PREFECTURES.map((p) => (
              <option key={p.name} value={p.name}>
                {areaName(p.name)}
              </option>
            ))}
          </select>
        </label>
        {field("area", t("市区町村"), "新宿区")}
      </div>
      {field("address", t("地址"))}
      {field("google_url", t("Google Maps 链接"), "https://maps.app.goo.gl/…")}
      {field("tabelog_url", t("食べログ 链接"), "https://tabelog.com/…")}
      <div className="row-end">
        {onDelete && (
          <button type="button" className="link danger small grow-left" onClick={onDelete}>
            {t("删除这家店")}
          </button>
        )}
        <button type="button" className="btn ghost" onClick={() => onDone()}>
          {t("取消")}
        </button>
        <button className="btn primary" disabled={busy}>
          {busy ? t("保存中…") : t("保存")}
        </button>
      </div>
    </form>
  );
}

export function PanelSkeleton() {
  return (
    <div className="skeleton">
      <div className="sk sk-img" />
      <div className="sk sk-title" />
      <div className="sk sk-line" />
      <div className="sk sk-line short" />
    </div>
  );
}
