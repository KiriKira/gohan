import { useEffect, useState } from "react";
import { api, timeAgo, type Access, type GoogleKeyTest, type GoogleUsage as GoogleUsageData, type Usage, type User } from "../api";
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
      {access.admin && <GoogleUsage />}
      {access.status === "ok" && <McpTokens toast={toast} />}
    </div>
  );
}

/** Admin: today's Google Places calls against the budget, by entry point and key; the last 7 days. */
function GoogleUsage() {
  const [u, setU] = useState<GoogleUsageData | null>(null);
  const [tests, setTests] = useState<GoogleKeyTest[] | "busy" | string | null>(null);
  useEffect(() => {
    api.googleUsage().then(setU, () => {});
  }, []);
  const test = () => {
    setTests("busy");
    api.testGoogleKeys().then(
      (r) => {
        setTests(r.results);
        api.googleUsage().then(setU, () => {});
      },
      (e) => setTests(e instanceof Error ? e.message : t("测试失败")),
    );
  };
  const keyName = (i: number) => (i === 0 ? t("主 key") : t("备用 key"));
  if (!u || !u.keys) return null;
  const src = u.today.by_src;
  const bars: [string, number, number][] = [
    [t("今天合计"), u.today.total, u.capacity],
    [t("网页"), src.web ?? 0, u.capacity],
    ["MCP / API", (src.mcp ?? 0) + (src.api ?? 0), u.capacity],
    [t("后台任务"), src.cron ?? 0, u.shares.cron],
    ...u.today.by_key.map(
      (n, i) =>
        [
          keyName(i) +
            (u.today.paused[i] === "day" ? t("（今天已停用）") : u.today.paused[i] === "short" ? t("（限流暂停中）") : ""),
          n,
          u.budgets[i] ?? 0,
        ] as [string, number, number],
    ),
  ];
  const days = new Map<string, { total: number; errors: number; ops: Map<string, number> }>();
  for (const r of u.rows) {
    const d = days.get(r.day) ?? { total: 0, errors: 0, ops: new Map() };
    d.total += r.calls;
    d.errors += r.errors;
    d.ops.set(r.op, (d.ops.get(r.op) ?? 0) + r.calls);
    days.set(r.day, d);
  }
  return (
    <section>
      <h3>{t("Google 查询额度")}</h3>
      <p className="muted small">
        {t("按 Google 的太平洋时间计，北京时间约 16:00 / 日本时间约 17:00 重置；主 key 用完再用备用 key。")}
      </p>
      <div className="usage">
        <div className="usage-grid">
          {bars.map(([label, n, max]) => (
            <div key={label} className="usage-item">
              <div className="usage-bar">
                <span style={{ width: `${Math.min(100, (n / Math.max(1, max)) * 100)}%` }} />
              </div>
              <div className="small">
                {label} <b>{n}</b>
                <span className="muted"> / {max}</span>
              </div>
            </div>
          ))}
        </div>
      </div>
      {days.size > 0 && (
        <div className="small">
          {[...days].map(([day, d]) => (
            <div key={day} className="muted">
              <b>{day}</b> {d.total}
              {d.errors ? ` (${t("失败 {n}", { n: d.errors })})` : ""} ·{" "}
              {[...d.ops].map(([op, n]) => `${op} ${n}`).join(" · ")}
            </div>
          ))}
        </div>
      )}
      <p>
        <button className="btn ghost" onClick={test} disabled={tests === "busy"}>
          {tests === "busy" ? t("测试中…") : t("测试 key")}
        </button>
      </p>
      {typeof tests === "string" && tests !== "busy" && <p className="small">{tests}</p>}
      {Array.isArray(tests) && (
        <div className="small">
          {tests.map((r) => (
            <div key={r.key}>
              <b>{keyName(r.key)}</b>{" "}
              {r.ok ? t("正常") : `${r.status || ""} ${r.reason ?? ""}`.trim()}
              <span className="muted">{t("（{ms} ms）", { ms: r.ms })}</span>
              {!r.ok && r.message && <div className="muted">{r.message}</div>}
            </div>
          ))}
        </div>
      )}
    </section>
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
            {usage.google && (
              <>
                <div className="small muted" style={{ marginTop: 12 }}>
                  {usage.google.limit === null
                    ? t("Google 查询（按太平洋时间，日本时间约 17:00 重置；管理员不设个人上限，和全站共用当天额度）")
                    : t("Google 查询（按太平洋时间，日本时间约 17:00 重置；只算真正调了 Google 的次数）")}
                </div>
                <div className="usage-grid">
                  <div className="usage-item">
                    <div className="usage-bar">
                      <span style={{ width: `${Math.min(100, (usage.google.used / Math.max(1, usage.google.used + usage.google.left)) * 100)}%` }} />
                    </div>
                    <div className="small">
                      {t("已用")} <b>{usage.google.used}</b>
                      <span className="muted"> · {t("还能用 {n} 次", { n: usage.google.left })}</span>
                    </div>
                  </div>
                </div>
              </>
            )}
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
