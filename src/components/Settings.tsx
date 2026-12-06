import { useEffect, useState } from "react";
import { api, timeAgo, type Access, type Usage, type User } from "../api";
import { navigate } from "../router";
import { Avatar } from "./Ratings";
import { AccessBadge, Members, PendingNotice, SiteSettings } from "./Access";
import { t } from "../i18n";
import { LangSwitch } from "./LangSwitch";

type Token = { id: string; name: string; created_at: number; last_used_at: number | null };

interface Props {
  me: User;
  access: Access;
  note: string | null;
  onRefresh(): Promise<void>;
  onLogout(): void;
  toast(m: string): void;
}

export function Settings({ me, access, note, onRefresh, onLogout, toast }: Props) {
  return (
    <div className="settings">
      <div className="detail-top">
        <button className="icon-btn" onClick={() => navigate("/")} aria-label={t("返回")}>
          ←
        </button>
        <h2 className="grow">{t("设置")}</h2>
      </div>

      <div className="me-card">
        <Avatar user={me} size={48} />
        <div className="grow">
          <div className="name">{me.name}</div>
          {me.username && <div className="muted small">@{me.username}</div>}
          <AccessBadge access={access} />
        </div>
        <button className="btn ghost" onClick={onLogout}>
          {t("退出登录")}
        </button>
      </div>

      <section>
        <h3>{t("语言")}</h3>
        <LangSwitch />
      </section>

      {access.status !== "ok" && <PendingNotice access={access} note={note} onRefresh={onRefresh} toast={toast} />}
      {access.admin && <SiteSettings onChanged={onRefresh} toast={toast} />}
      {access.admin && <Members toast={toast} />}
      {access.status === "ok" && <McpTokens toast={toast} />}
    </div>
  );
}

function McpTokens({ toast }: { toast(m: string): void }) {
  const [tokens, setTokens] = useState<Token[]>([]);
  const [fresh, setFresh] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [usage, setUsage] = useState<Usage | null>(null);
  const load = () => api.tokens().then((r) => setTokens(r.tokens));
  useEffect(() => {
    load();
    api.usage().then(setUsage, () => {});
  }, []);

  const endpoint = `${location.origin}/mcp`;
  const tokenText = fresh ?? t("<你的 token>");
  const cli = `claude mcp add --transport http gohan ${endpoint} \\\n  --header "Authorization: Bearer ${tokenText}"`;
  const json = JSON.stringify(
    { mcpServers: { gohan: { type: "http", url: endpoint, headers: { Authorization: `Bearer ${tokenText}` } } } },
    null,
    2,
  );
  const copy = async (s: string) => {
    await navigator.clipboard.writeText(s);
    toast(t("已复制"));
  };

  return (
    <>
      <section>
        <h3>{t("MCP 接入")}</h3>
        <p className="muted small">
          {t("生成一个令牌，就可以让 Claude 等 AI 助手帮你搜店、加店、传图、写点评。令牌等同于你的账号，别外传。")}
        </p>
        {usage && (
          <div className="usage">
            <div className="small muted">{t("今天的用量（每天 09:00 JST 重置；网页上的操作不计）")}</div>
            <div className="usage-grid">
              {(
                [
                  ["calls", t("调用")],
                  ["writes", t("写入")],
                  ["photos", t("照片")],
                  ["lookups", t("评分查询")],
                ] as const
              ).map(([k, label]) => (
                <div key={k} className="usage-item">
                  <div className="usage-bar">
                    <span style={{ width: `${Math.min(100, (usage.used[k] / usage.limit[k]) * 100)}%` }} />
                  </div>
                  <div className="small">
                    {label} <b>{usage.used[k]}</b>
                    <span className="muted"> / {usage.limit[k]}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
        <form
          className="token-new"
          onSubmit={async (e) => {
            e.preventDefault();
            const r = await api.createToken(name || "MCP");
            setFresh(r.token);
            setName("");
            load();
          }}
        >
          <input placeholder={t("备注，例如 Claude Desktop")} value={name} onChange={(e) => setName(e.target.value)} />
          <button className="btn primary">{t("生成令牌")}</button>
        </form>
        {fresh && (
          <div className="fresh">
            <div className="small">{t("新令牌只显示这一次：")}</div>
            <code onClick={() => copy(fresh)}>{fresh}</code>
          </div>
        )}
        <div className="snippet">
          <div className="snippet-head">
            <span>Claude Code</span>
            <button className="link small" onClick={() => copy(cli.replace("\\\n  ", ""))}>
              {t("复制")}
            </button>
          </div>
          <pre>{cli}</pre>
        </div>
        <div className="snippet">
          <div className="snippet-head">
            <span>{t("其他客户端（JSON）")}</span>
            <button className="link small" onClick={() => copy(json)}>
              {t("复制")}
            </button>
          </div>
          <pre>{json}</pre>
        </div>
        <ul className="tokens">
          {tokens.map((tok) => (
            <li key={tok.id}>
              <div className="grow">
                <div>{tok.name}</div>
                <div className="muted small">
                  {t("创建于 {time}", { time: timeAgo(tok.created_at) })} · {tok.last_used_at ? t("上次使用 {time}", { time: timeAgo(tok.last_used_at) }) : t("从未使用")}
                </div>
              </div>
              <button
                className="link danger small"
                onClick={async () => {
                  if (!confirm(t("吊销「{name}」？", { name: tok.name }))) return;
                  await api.deleteToken(tok.id);
                  load();
                }}
              >
                {t("吊销")}
              </button>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
