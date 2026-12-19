import type { Env, User } from "./env";
import { HttpError } from "./util";
import { storePhotoFromUrl, touch } from "./service";

/*
 * Virtual accounts: restaurant lists collected from the web (a YouTuber's ramen shops…). Each is a
 * users row with a negative id (see migrations/0012). Admins create them over MCP and post as
 * them; their notes never count toward friends' verdicts.
 */

export interface VirtualAccount {
  id: number;
  name: string;
  avatar_url: string | null;
  bio: string | null;
  link: string | null;
}

export const isVirtual = (id: number | null | undefined) => id != null && id < 0;

const COLS = "id, name, avatar_url, bio, link";

export async function listAccounts(env: Env): Promise<VirtualAccount[]> {
  const { results } = await env.DB.prepare(`SELECT ${COLS} FROM users WHERE id < 0 ORDER BY id DESC`).all<VirtualAccount>();
  return results;
}

export async function getAccount(env: Env, id: number) {
  if (!isVirtual(id)) return null;
  return env.DB.prepare(`SELECT ${COLS} FROM users WHERE id = ?1`).bind(id).first<VirtualAccount>();
}

function str(v: unknown, max: number): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== "string") throw new HttpError(400, "格式不对");
  const t = v.trim();
  return t ? t.slice(0, max) : null;
}

/** An avatar: a photo uploaded with upload_photos (by id), or an image URL that is copied to our storage. */
async function avatarFrom(env: Env, by: User, photoId: unknown, url: unknown): Promise<string | undefined> {
  let id: string | undefined;
  if (typeof photoId === "string" && photoId) id = photoId;
  else if (typeof url === "string" && url.trim()) id = (await storePhotoFromUrl(env, by, url.trim())).id;
  if (!id) return undefined;
  const ph = await env.DB.prepare("SELECT r2_key FROM photos WHERE id = ?1 AND user_id = ?2 AND review_id IS NULL")
    .bind(id, by.id)
    .first<{ r2_key: string }>();
  if (!ph) throw new HttpError(400, "头像照片不存在、不是你上传的或已经用在点评里");
  // The image stays in storage; dropping the row keeps the unused-upload cleanup away from it
  await env.DB.prepare("DELETE FROM photos WHERE id = ?1").bind(id).run();
  return `/photos/${ph.r2_key}`;
}

export interface AccountInput {
  name?: unknown;
  bio?: unknown;
  link?: unknown;
  avatar_photo_id?: unknown;
  avatar_url?: unknown;
}

/** Creates a virtual account, or updates one when `id` is given. */
export async function saveAccount(env: Env, by: User, id: number | undefined, input: AccountInput) {
  const name = str(input.name, 40);
  const bio = str(input.bio, 300);
  const link = str(input.link, 500);
  if (link && !/^https?:\/\//i.test(link)) throw new HttpError(400, "链接必须以 http(s):// 开头");
  const avatar = await avatarFrom(env, by, input.avatar_photo_id, input.avatar_url);
  if (id === undefined) {
    if (!name) throw new HttpError(400, "请填写名字");
    const row = await env.DB.prepare("SELECT MIN(MIN(id), 0) - 1 AS next FROM users").first<{ next: number }>();
    const next = row?.next ?? -1;
    await env.DB.prepare("INSERT INTO users (id, name, avatar_url, bio, link) VALUES (?1, ?2, ?3, ?4, ?5)")
      .bind(next, name, avatar ?? null, bio ?? null, link ?? null)
      .run();
    await touch(env);
    return (await getAccount(env, next))!;
  }
  const cur = await getAccount(env, id);
  if (!cur) throw new HttpError(404, "虚拟账号不存在");
  if (name === null) throw new HttpError(400, "请填写名字");
  await env.DB.prepare("UPDATE users SET name = ?1, avatar_url = ?2, bio = ?3, link = ?4 WHERE id = ?5")
    .bind(
      name ?? cur.name,
      avatar ?? cur.avatar_url,
      bio === undefined ? cur.bio : bio,
      link === undefined ? cur.link : link,
      id,
    )
    .run();
  if (avatar && cur.avatar_url?.startsWith("/photos/")) await env.PHOTOS.delete(cur.avatar_url.slice("/photos/".length));
  await touch(env);
  return (await getAccount(env, id))!;
}

/** Only an empty account can be deleted: unlist its places first. */
export async function deleteAccount(env: Env, id: number) {
  const cur = await getAccount(env, id);
  if (!cur) throw new HttpError(404, "虚拟账号不存在");
  const used = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM reviews WHERE user_id = ?1) + (SELECT COUNT(*) FROM listings WHERE user_id = ?1)
          + (SELECT COUNT(*) FROM places WHERE created_by = ?1) AS n`,
  )
    .bind(id)
    .first<{ n: number }>();
  if (used?.n) throw new HttpError(409, "这个虚拟账号还收录着店或留着点评，先移除它们才能删除");
  await env.DB.batch([
    env.DB.prepare("DELETE FROM photos WHERE user_id = ?1").bind(id),
    env.DB.prepare("DELETE FROM users WHERE id = ?1").bind(id),
  ]);
  if (cur.avatar_url?.startsWith("/photos/")) await env.PHOTOS.delete(cur.avatar_url.slice("/photos/".length));
  await touch(env);
}

/** Who a write is made as: yourself, or (admins only) one of the virtual accounts. */
export async function actingAs(env: Env, user: User, admin: boolean, as: unknown): Promise<User> {
  if (as === undefined || as === null || as === "") return user;
  if (!admin) throw new HttpError(403, "只有管理员可以用虚拟账号发布");
  const acc = await getAccount(env, Number(as));
  if (!acc) throw new HttpError(404, "虚拟账号不存在");
  return { id: acc.id, name: acc.name, username: null, avatar_url: acc.avatar_url };
}

// ---------- admins (managed by the owner, see access.ts) ----------

export async function listAdmins(env: Env) {
  const { results } = await env.DB.prepare("SELECT id, name, username FROM users WHERE is_admin = 1 AND id > 0 ORDER BY name").all<{
    id: number;
    name: string;
    username: string | null;
  }>();
  const owners = (env.ADMIN_TELEGRAM_IDS ?? "").split(/[,\s]+/).filter(Boolean).map(Number);
  return { owners, admins: results };
}

/** user: a Telegram user id, or @username of someone who has logged in before. */
export async function setAdmin(env: Env, user: unknown, admin: boolean) {
  const key = String(user ?? "").trim().replace(/^@/, "");
  if (!key) throw new HttpError(400, "请指定用户（Telegram id 或 @用户名）");
  const row = /^\d+$/.test(key)
    ? await env.DB.prepare("SELECT id, name FROM users WHERE id = ?1").bind(Number(key)).first<{ id: number; name: string }>()
    : await env.DB.prepare("SELECT id, name FROM users WHERE id > 0 AND lower(username) = lower(?1)").bind(key).first<{ id: number; name: string }>();
  if (!row || row.id < 0) throw new HttpError(404, "找不到这个用户：对方需要先登录过一次");
  await env.DB.prepare("UPDATE users SET is_admin = ?1 WHERE id = ?2").bind(admin ? 1 : 0, row.id).run();
  return row;
}
