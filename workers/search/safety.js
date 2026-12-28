/**
 * What a place where strangers write to each other needs, and both app stores
 * ask for: terms to accept before posting, reporting, and blocking.
 *
 * Reports go to the admins' list on 我的帳戶, and hide nothing by themselves,
 * so nobody can take a listing down by complaining about it.
 */

/** The version of site/member-terms.html. Change both when the terms change in a way
 * members should agree to again. */
export const TERMS = '2026-12-27';

export const REASONS = ['abuse', 'scam', 'illegal', 'impersonation', 'other'];
const KINDS = ['user', 'copy', 'book', 'cover', 'request'];

/** Reports one member may have waiting. */
export const OPEN_REPORTS = 30;

class SafetyError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/* ------------------------------------------------------------------ terms */

export async function termsAccepted(env, uid) {
  return !!(await env.DB.prepare('SELECT 1 AS yes FROM accepted_terms WHERE uid = ? AND version = ?').bind(uid, TERMS).first());
}

export async function mustAcceptTerms(env, uid) {
  if (!(await termsAccepted(env, uid))) throw new SafetyError(403, 'accept the terms first');
}

export async function acceptTerms(ctx, input) {
  // What they were shown, so that an old page cannot agree to a newer text.
  if (input.version !== TERMS) throw new SafetyError(409, 'the terms have changed; reload the page');
  await ctx.env.DB.prepare('INSERT OR IGNORE INTO accepted_terms (uid, version, at) VALUES (?, ?, ?)')
    .bind(ctx.user.uid, TERMS, new Date().toISOString()).run();
  return { ok: true };
}

/* ------------------------------------------------------------------ blocks */

export async function blockedList(env, uid) {
  const res = await env.DB.prepare(
    'SELECT p.uid, p.username, p.name FROM blocks b JOIN people p ON p.uid = b.blocked_uid WHERE b.uid = ? ORDER BY b.created_at DESC'
  ).bind(uid).all();
  return res.results || [];
}

/** Whether either has blocked the other. */
export async function blockedBetween(env, a, b) {
  return !!(await env.DB.prepare(
    'SELECT 1 AS yes FROM blocks WHERE (uid = ?1 AND blocked_uid = ?2) OR (uid = ?2 AND blocked_uid = ?1)'
  ).bind(a, b).first());
}

export async function setBlock(ctx, write, uid, on) {
  const { env, user } = ctx;
  if (uid === user.uid) throw new SafetyError(400, 'that is you');
  if (on && !(await env.DB.prepare("SELECT uid FROM users WHERE uid = ? AND status <> 'deleted'").bind(uid).first())) {
    throw new SafetyError(404, 'no such person');
  }
  await write(ctx, on ? 'user.block' : 'user.unblock', 'block:' + uid, null, null, [
    on
      ? env.DB.prepare('INSERT OR IGNORE INTO blocks (uid, blocked_uid, created_at) VALUES (?, ?, ?)').bind(user.uid, uid, new Date().toISOString())
      : env.DB.prepare('DELETE FROM blocks WHERE uid = ? AND blocked_uid = ?').bind(user.uid, uid),
  ]);
  return { blocked: await blockedList(env, user.uid) };
}

/* ------------------------------------------------------------------ reports */

/** The account behind what is reported, or a 404 if there is no such thing. */
async function ownerOf(ctx, kind, id) {
  const { env, user } = ctx;
  if (kind === 'user') return env.DB.prepare('SELECT uid FROM users WHERE uid = ?').bind(id).first('uid');
  if (kind === 'copy') return env.DB.prepare('SELECT uid FROM copies WHERE id = ?').bind(id).first('uid');
  if (kind === 'book') return env.DB.prepare('SELECT uid FROM community_docs WHERE id = ?').bind(id).first('uid');
  if (kind === 'cover') return env.DB.prepare("SELECT uid FROM covers WHERE id = ? AND small <> ''").bind(id).first('uid');
  const r = await env.DB.prepare('SELECT buyer_uid, seller_uid FROM requests WHERE id = ?').bind(id).first();
  if (!r || (r.buyer_uid !== user.uid && r.seller_uid !== user.uid)) return null;
  return r.buyer_uid === user.uid ? r.seller_uid : r.buyer_uid;
}

export async function addReport(ctx, write, id, input) {
  const { env, user } = ctx;
  const kind = String(input.kind || '');
  const target = String(input.id || '');
  const reason = String(input.reason || '');
  const note = String(input.note || '').trim();
  if (!KINDS.includes(kind)) throw new SafetyError(400, 'kind is one of ' + KINDS.join(', '));
  if (!REASONS.includes(reason)) throw new SafetyError(400, 'reason is one of ' + REASONS.join(', '));
  if (note.length > 1000) throw new SafetyError(400, 'note is too long');
  const about = await ownerOf(ctx, kind, target);
  if (!about) throw new SafetyError(404, 'nothing there to report');
  if (about === user.uid) throw new SafetyError(400, 'that is yours');
  const open = await env.DB.prepare(
    "SELECT COUNT(*) AS n, MAX(kind = ?2 AND target = ?3) AS same FROM reports WHERE uid = ?1 AND status = 'open'"
  ).bind(user.uid, kind, target).first();
  if (open.same) return { ok: true, existing: true };
  if (open.n >= OPEN_REPORTS) throw new SafetyError(429, 'daily limit reached; try again tomorrow');
  await write(ctx, 'report.add', 'report:' + id, null, { kind, target, reason }, [
    env.DB.prepare(
      'INSERT INTO reports (id, uid, kind, target, about_uid, reason, note, status, created_at)' +
      " VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)"
    ).bind(id, user.uid, kind, target, about, reason, note, new Date().toISOString()),
  ]);
  return { ok: true, existing: false };
}

export function openReports(env) {
  return env.DB.prepare("SELECT COUNT(*) AS n FROM reports WHERE status = 'open'").first('n');
}

/** For the admins: what is waiting, oldest first, with what it is about. */
export async function listReports(ctx) {
  const res = await ctx.env.DB.prepare(
    'SELECT r.*, w.name AS by_name, w.username AS by_username, a.name AS about_name, a.username AS about_username,' +
    ' a.status AS about_status, a.bio AS about_bio, c.note AS copy_note, c.book_id, c.status AS copy_status,' +
    ' b.title_display AS title, v.book AS cover_book,' +
    " (SELECT COUNT(DISTINCT x.uid) FROM reports x WHERE x.about_uid = r.about_uid) AS reporters" +
    ' FROM reports r LEFT JOIN people w ON w.uid = r.uid LEFT JOIN people a ON a.uid = r.about_uid' +
    " LEFT JOIN copies c ON r.kind = 'copy' AND c.id = r.target" +
    " LEFT JOIN requests q ON r.kind = 'request' AND q.id = r.target" +
    " LEFT JOIN covers v ON r.kind = 'cover' AND v.id = r.target" +
    " LEFT JOIN books b ON b.id = CASE r.kind WHEN 'book' THEN r.target WHEN 'copy' THEN c.book_id WHEN 'cover' THEN v.book ELSE q.book_id END" +
    " WHERE r.status = 'open' ORDER BY r.created_at LIMIT 100"
  ).all();
  return { reports: res.results || [] };
}

export async function closeReport(ctx, write, id) {
  const { env, user } = ctx;
  await write(ctx, 'report.close', 'report:' + id, null, null, [
    env.DB.prepare("UPDATE reports SET status = 'closed', closed_at = ?, closed_by = ? WHERE id = ? AND status = 'open'")
      .bind(new Date().toISOString(), user.uid, id),
  ]);
  return { ok: true };
}
