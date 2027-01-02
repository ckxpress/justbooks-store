/**
 * What waits for the shop's admins on 管理: how much there is, and how much of
 * it came since this admin last looked there, which is what the dot counts.
 * The daily email (daily-mail.js) counts the same things.
 */
import { paymentsEnabled } from './pay.js';

/** Payments that owe someone money, or posted books nobody has confirmed: SQL
 * over payments p and requests r, with staleAt() bound to its one `?`. */
export const OWED = "(p.status IN ('payout_due', 'refund_due') OR (p.status = 'paid' AND r.status = 'posted' AND r.updated_at < ?))";
export const staleAt = () => new Date(Date.now() - 14 * 86400000).toISOString();

/* Each lists when its items began to wait, as `at`. */
const WAITING = {
  photos: "SELECT reached_at AS at FROM photo_caps WHERE reached_at <> '' AND day = date('now')",
  reports: "SELECT created_at AS at FROM reports WHERE status = 'open'",
  lists: "SELECT created_at AS at FROM member_lists WHERE status = 'open'",
  claims: "SELECT created_at AS at FROM publisher_claims WHERE status = 'open'" +
    " UNION ALL SELECT created_at FROM author_claims WHERE status = 'open'",
};
/* An unconfirmed book waits from its 14th day. A refund Airwallex is busy with
 * needs nobody; one it then gives up on starts to wait at that moment. */
const PAYOUTS = "SELECT CASE WHEN p.status = 'paid' THEN strftime('%Y-%m-%dT%H:%M:%fZ', r.updated_at, '+14 days')" +
  " WHEN a.status = 'FAILED' THEN MAX(p.updated_at, a.at) ELSE p.updated_at END AS at" +
  ' FROM payments p JOIN requests r ON r.id = p.request_id' +
  " LEFT JOIN refund_attempts a ON a.payment_id = p.id AND p.status = 'refund_due'" +
  ' WHERE ' + OWED + " AND COALESCE(a.status, '') NOT IN ('RECEIVED', 'ACCEPTED', 'SETTLED')";

/** { photos, reports, lists, claims, payouts }, each { open, fresh }. */
export async function adminItems(env, uid) {
  const since = await env.DB.prepare('SELECT at FROM admin_seen WHERE uid = ?').bind(uid || '').first('at') || '';
  const count = (sql, ...params) => env.DB.prepare('SELECT COUNT(*) AS open, COALESCE(SUM(at > ?), 0) AS fresh FROM (' + sql + ')').bind(since, ...params);
  const kinds = Object.keys(WAITING);
  const statements = kinds.map((kind) => count(WAITING[kind]));
  if (paymentsEnabled(env)) { // 管理 does not show them otherwise
    kinds.push('payouts');
    statements.push(count(PAYOUTS, staleAt()));
  }
  const found = await env.DB.batch(statements);
  return Object.fromEntries(kinds.map((kind, i) => [kind, found[i].results[0]]));
}

/** For GET /api/me/news: { admin: { open, fresh } }, or nothing for a member. */
export async function adminNews({ env, user }) {
  if (user.role !== 'admin') return {};
  const items = Object.values(await adminItems(env, user.uid));
  const sum = (key) => items.reduce((n, item) => n + item[key], 0);
  return { admin: { open: sum('open'), fresh: sum('fresh') } };
}

/** This admin has just been shown 管理 as it was at `until`. */
export function sawAdmin(env, uid, until) {
  // Never into the future, which would hide what is still to come.
  const now = new Date().toISOString();
  const at = until && until < now ? until : now;
  return env.DB.prepare('INSERT INTO admin_seen (uid, at) VALUES (?, ?)' +
    ' ON CONFLICT(uid) DO UPDATE SET at = excluded.at WHERE excluded.at > at').bind(uid, at).run();
}
