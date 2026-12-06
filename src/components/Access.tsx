import { useEffect, useState } from "react";
import { api, loginUrl, timeAgo, type Access, type Member } from "../api";
import { Avatar } from "./Ratings";
import { t } from "../i18n";
import { LangSwitch } from "./LangSwitch";

/** Shown to logged-in users that are not (yet) allowed to post. */
export function PendingNotice({
  access,
  note,
  onRefresh,
  toast,
}: {
  access: Access;
  note: string | null;
  onRefresh(): Promise<void>;
  toast(m: string): void;
}) {
  const [text, setText] = useState(note ?? "");
  const [busy, setBusy] = useState(false);
  if (access.status === "rejected") {
    return (
      <div className="access-card rejected">
        <div className="access-icon">🙅</div>
        <div>
          <b>{t("申请没有通过")}</b>
          <p className="muted small">{t("你还是可以逛地图。如果是误会，请联系群管理员，或者先加入群再重新登录。")}</p>
        </div>
      </div>
    );
  }
  return (
    <div className="access-card">
      <div className="access-icon">⏳</div>
      <div className="grow">
        <b>{t("等待审批")}</b>
        <p className="muted small">{t("你不在朋友群里，申请已经发给群管理员。审批通过或者加入群后就能正常使用了。")}</p>
        <textarea
          rows={2}
          placeholder={t("介绍一下自己（会发给管理员，可选）")}
          value={text}
          maxLength={300}
          onChange={(e) => setText(e.target.value)}
        />
        <div className="row-end">
          <button
            className="btn ghost sm"
            onClick={async () => {
              await onRefresh();
              toast(t("已刷新"));
            }}
          >
            {t("我进群了 / 刷新")}
          </button>
          <button
            className="btn primary sm"
            disabled={busy || text.trim() === (note ?? "")}
            onClick={async () => {
              setBusy(true);
              try {
                await api.requestAccess(text);
                await onRefresh();
                toast(t("已发送给管理员"));
              } catch (e) {
                toast((e as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            {t("更新申请")}
          </button>
        </div>
      </div>
    </div>
  );
}

const VIA_LABEL: Record<NonNullable<Access["via"]>, string> = {
  open: t("开放注册"),
  whitelist: t("白名单"),
  group: t("群成员"),
  approved: t("已审批"),
};

export function AccessBadge({ access }: { access: Access }) {
  if (access.status !== "ok" || !access.via) return null;
  return (
    <span className="access-badge">
      {VIA_LABEL[access.via]}
      {access.admin ? t(" · 管理员") : ""}
    </span>
  );
}

/** Admin view: pending requests + people let in by hand. */
export function Members({ toast }: { toast(m: string): void }) {
  const [members, setMembers] = useState<Member[] | null>(null);
  useEffect(() => {
    api.members().then((r) => setMembers(r.members), (e) => toast(e.message));
  }, [toast]);
  if (!members) return null;
  const act = async (m: Member, action: "approve" | "reject" | "revoke") => {
    if (action === "revoke" && !confirm(t("撤销 {name} 的审批？（如果在群里或白名单中仍可使用）", { name: m.name }))) return;
    try {
      setMembers((await api.decide(m.id, action)).members);
      toast(action === "approve" ? t("已通过 {name}", { name: m.name }) : action === "reject" ? t("已拒绝 {name}", { name: m.name }) : t("已撤销"));
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const pending = members.filter((m) => m.approval === "pending" && !m.in_group && !m.whitelisted);
  const others = members.filter((m) => !pending.includes(m));
  return (
    <section>
      <h3>
        {t("成员审批")} {pending.length > 0 && <span className="count-badge">{pending.length}</span>}
      </h3>
      <p className="muted small">{t("群成员和白名单会自动通过，这里只有群外的人。群里的管理员也可以直接在 Telegram 消息里点按钮。")}</p>
      {pending.length === 0 && <p className="muted small center pad">{t("没有待审批的申请 🎉")}</p>}
      <ul className="members">
        {pending.map((m) => (
          <li key={m.id}>
            <Avatar user={m} size={36} />
            <div className="grow">
              <div className="member-name">
                {m.name} {m.username && <span className="muted small">@{m.username}</span>}
              </div>
              {m.approval_note && <div className="member-note">“{m.approval_note}”</div>}
              <div className="muted small">{t("申请于 {time}", { time: m.requested_at ? timeAgo(m.requested_at) : "—" })}</div>
            </div>
            <div className="member-actions">
              <button className="btn sm ghost" onClick={() => act(m, "reject")}>
                {t("拒绝")}
              </button>
              <button className="btn sm primary" onClick={() => act(m, "approve")}>
                {t("通过")}
              </button>
            </div>
          </li>
        ))}
      </ul>
      {others.length > 0 && (
        <details className="members-history">
          <summary className="muted small">{t("已处理 {n}", { n: others.length })}</summary>
          <ul className="members">
            {others.map((m) => (
              <li key={m.id}>
                <Avatar user={m} size={30} />
                <div className="grow">
                  <div className="member-name">{m.name}</div>
                  <div className="muted small">
                    {m.in_group
                      ? t("已进群")
                      : m.whitelisted
                        ? t("白名单")
                        : m.approval === "approved"
                          ? t("已通过") + (m.reviewer_name ? ` · ${m.reviewer_name}` : "")
                          : m.approval === "rejected"
                            ? t("已拒绝") + (m.reviewer_name ? ` · ${m.reviewer_name}` : "")
                            : t("待审批")}
                  </div>
                </div>
                {m.approval === "approved" && (
                  <button className="link small danger" onClick={() => act(m, "revoke")}>
                    {t("撤销")}
                  </button>
                )}
                {m.approval === "rejected" && (
                  <button className="link small" onClick={() => act(m, "approve")}>
                    {t("改为通过")}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

/** Members-only mode, not logged in. */
export function LoginGate() {
  return (
    <div className="gate">
      <div className="wordmark" aria-label="Go飯">
        <span className="go">Go</span>
        <span className="han">飯</span>
      </div>
      <p className="gate-tag">食べた？</p>
      <p className="muted">{t("朋友群专属。用 Telegram 登录，群成员直接进入，其他人需要管理员审批。")}</p>
      <a className="btn tg lg" href={loginUrl()}>
        {t("用 Telegram 登录")}
      </a>
      <LangSwitch compact />
    </div>
  );
}

/** Admin switch: who may browse the site. */
export function SiteSettings({ onChanged, toast }: { onChanged(): void; toast(m: string): void }) {
  const [mode, setMode] = useState<"public" | "members" | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.siteSettings().then((r) => setMode(r.view_mode), (e) => toast(e.message));
  }, [toast]);
  if (!mode) return null;
  const set = async (m: "public" | "members") => {
    if (m === mode) return;
    setBusy(true);
    try {
      setMode((await api.setSiteSettings({ view_mode: m })).view_mode);
      onChanged();
      toast(m === "public" ? t("现在所有人都能浏览") : t("现在只有成员能浏览"));
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section>
      <h3>{t("站点设置")}</h3>
      <div className="setting-row">
        <div className="grow">
          <div className="setting-title">{t("谁能浏览地图")}</div>
          <div className="muted small">
            {mode === "members"
              ? t("只有群成员、白名单和审批通过的人能看到店铺、点评和照片。未登录的请求会被直接拒绝，不读数据库也不读图片。")
              : t("任何人打开链接都能浏览店铺、点评和照片；加店和点评仍然需要审批。")}
          </div>
        </div>
      </div>
      <div className="seg" role="radiogroup" aria-label={t("谁能浏览地图")}>
        <button role="radio" aria-checked={mode === "members"} className={mode === "members" ? "on" : ""} disabled={busy} onClick={() => set("members")}>
          {t("🔒 仅成员")}
        </button>
        <button role="radio" aria-checked={mode === "public"} className={mode === "public" ? "on" : ""} disabled={busy} onClick={() => set("public")}>
          {t("🌏 所有人")}
        </button>
      </div>
    </section>
  );
}
