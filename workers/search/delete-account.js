// @ts-check
/**
 * DELETE /api/me: a member deletes their own account, for good.
 *
 * What goes: the Firebase sign-in, the email, names, picture, phone, pickup
 * point, bank details, shelf, listings, the messages they wrote, the
 * name, photo and text they set on an author's page, and what `revisions` held of any of these. What stays: orders and payments, which
 * both sides and the accounts need, under a uid that no longer leads to
 * anyone; the books and covers they added or corrected in the catalogue, without their name; and their
 * usernames, held so that nobody can pose as them.
 *
 * site/privacy.html and site/delete-account.html promise exactly this, so
 * change them together. The app stores require it to be possible in the app.
 */
import { bearer } from './auth.js';
import { news } from './news.js';
import { always, change, unguarded } from './states.js';

const RELEASED = change('copy', 'reserved', 'available');
const CANCELLED = change('order', ['asked', 'accepted'], 'cancelled');

const FIREBASE = 'https://identitytoolkit.googleapis.com/v1/accounts:delete';

/** Shown to the other side of an order in place of the name. */
export const DELETED_NAME = '已刪除的書友';

class RefusedError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** An order on its way, money owed either way, or an FPS code (good for ten
 * minutes) that could still be paid after its order was cancelled. */
function unfinished(env, uid) {
  const lately = new Date(Date.now() - 15 * 60000).toISOString();
  return env.DB.prepare(
    'SELECT r.id FROM requests r LEFT JOIN payments p ON p.request_id = r.id' +
    ' WHERE (r.buyer_uid = ?1 OR r.seller_uid = ?1) AND (' +
    "r.status IN ('accepted', 'posted') OR p.status IN ('paid', 'payout_due', 'refund_due')" +
    " OR (p.status = 'pending' AND r.updated_at > ?2)) LIMIT 1"
  ).bind(uid, lately).first();
}

/** The sign-in itself. Firebase wants the member's own token for this, and
 * refuses one from a sign-in it considers too long ago. */
async function deleteSignIn(ctx) {
  const { env } = ctx;
  if (!env.FIREBASE_API_KEY) throw new RefusedError(503, 'deleting accounts is not set up');
  const send = (env.__authOpts && env.__authOpts.fetch) || fetch;
  let res;
  let data = {};
  try {
    res = await send(FIREBASE + '?key=' + encodeURIComponent(env.FIREBASE_API_KEY), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ idToken: bearer(ctx.request) }),
    });
    data = await res.json();
  } catch (err) {
    if (!res || !res.ok) throw new RefusedError(502, 'could not delete the sign-in');
  }
  if (res.ok) return;
  const why = String((data.error && data.error.message) || res.status);
  // Gone already: an earlier try got this far and no further.
  if (/USER_NOT_FOUND/.test(why)) return;
  if (/TOO_OLD|TOKEN_EXPIRED|INVALID_ID_TOKEN/.test(why)) throw new RefusedError(403, 'sign in again to delete the account');
  console.error('delete sign-in', why);
  throw new RefusedError(502, 'could not delete the sign-in');
}

export async function deleteAccount(ctx, expireUnpaid) {
  const { env, user } = ctx;
  const uid = user.uid;
  if (user.role === 'admin') throw new RefusedError(409, 'an admin account cannot be deleted here');
  // Someone suspended for cheating should not be able to clear the evidence.
  if (user.status !== 'active') throw new RefusedError(403, 'this account is suspended');

  // Unpaid orders past their time only lapse when someone looks at the book.
  const waiting = await env.DB.prepare(
    "SELECT DISTINCT book_id FROM requests WHERE (buyer_uid = ?1 OR seller_uid = ?1) AND status = 'accepted' LIMIT 50"
  ).bind(uid).all();
  for (const r of waiting.results || []) await expireUnpaid(env, r.book_id);
  if (await unfinished(env, uid)) throw new RefusedError(409, 'finish your open orders first');

  // First, as it is the step that can be refused. If the next one fails, the
  // same token still works here for up to an hour, to try again.
  await deleteSignIn(ctx);

  const at = new Date().toISOString();
  const run = (sql, ...values) => env.DB.prepare(sql).bind(...values);
  await env.DB.batch([
    // An order placed since the check above, with no time to be paid for.
    run(RELEASED.sql(['updated_at = ?2'], '',
      " AND id IN (SELECT copy_id FROM requests WHERE buyer_uid = ?1 AND status = 'accepted')"), uid, at),
    run(CANCELLED.sql(['updated_at = ?2'], '(buyer_uid = ?1 OR seller_uid = ?1) AND '), uid, at),
    news(env, 'buyer', at, "seller_uid = ? AND status = 'cancelled' AND updated_at = ?", uid, at),
    news(env, 'seller', at, "buyer_uid = ? AND status = 'cancelled' AND updated_at = ?", uid, at),

    // A copy someone once ordered is part of that order.
    run('DELETE FROM copies WHERE uid = ?1 AND id NOT IN (SELECT copy_id FROM requests WHERE seller_uid = ?1)', uid),
    run(always('copy', 'gone', ["note = ''", 'district = NULL', 'updated_at = ?2'], 'uid = ?1'), uid, at),
    run("UPDATE messages SET body = '（訊息已刪除）' WHERE sender_uid = ?", uid),
    ...['shelves', 'private_shelves', 'payout_accounts', 'sf_points', 'avatars', 'photo_reads', 'photo_caps', 'outside_lookups', 'blocks', 'accepted_terms', 'devices', 'order_news', 'admin_seen', 'daily_mail', 'after_sale', 'sold_books', 'publisher_claims', 'author_claims', 'shown_authors', 'claim_news', 'mcp_grants']
      .map((table) => run('DELETE FROM ' + table + ' WHERE uid = ?', uid)),
    ...(user.email ? [run('DELETE FROM signin_codes WHERE email = ?', user.email.toLowerCase())] : []),
    // Books of theirs still waiting to be added are not. Those added stay.
    run('DELETE FROM list_covers WHERE list IN (SELECT id FROM member_lists WHERE uid = ?)', uid),
    run('DELETE FROM list_books WHERE list IN (SELECT id FROM member_lists WHERE uid = ?)', uid),
    run('DELETE FROM member_lists WHERE uid = ?', uid),
    run('DELETE FROM blocks WHERE blocked_uid = ?', uid),
    // What they set on an author's page is about a person. A publisher's stays.
    run("UPDATE revisions SET before = NULL, after = NULL WHERE action = 'author.update' AND" +
      " (uid = ?1 OR target IN (SELECT 'author:' || author FROM author_pages WHERE uid = ?1))", uid),
    run('DELETE FROM author_addresses WHERE author IN (SELECT author FROM author_pages WHERE uid = ?)', uid),
    run('DELETE FROM author_profiles WHERE author IN (SELECT author FROM author_pages WHERE uid = ?)', uid),
    run('DELETE FROM author_pages WHERE uid = ?', uid),
    // A report stays on the admins' list, without what they wrote in it.
    run("UPDATE reports SET note = '' WHERE uid = ?", uid),
    run('DELETE FROM invites WHERE inviter_uid = ? AND used_by IS NULL', uid),
    run("UPDATE usernames SET uid = 'deleted:' || username WHERE uid = ?", uid),
    run("UPDATE corrections SET uid = 'deleted' WHERE uid = ?", uid),
    run("UPDATE covers SET uid = 'deleted' WHERE uid = ?", uid),
    run("UPDATE community_docs SET uid = 'deleted', doc = json_remove(doc, '$.contributor') WHERE uid = ?", uid),

    run('UPDATE revisions SET before = NULL, after = NULL WHERE target = ?', 'user:' + uid),
    run("UPDATE revisions SET before = NULL, after = NULL WHERE uid = ? AND action LIKE 'copy.%'", uid),
    run("UPDATE revisions SET after = json_remove(after, '$.contributor') WHERE uid = ? AND action = 'book.add'", uid),
    run("INSERT INTO revisions (uid, action, target, at) VALUES (?1, 'user.delete', 'user:' || ?1, ?2)", uid, at),

    // The row stays, empty: orders point to it, and it keeps a token that has
    // not run out yet from making the account again.
    run(unguarded('account', 'active', 'deleted', ['email = NULL', 'name = ?2', 'district = NULL', 'bio = NULL', 'phone = NULL',
      'updated_at = ?3'], 'uid = ?1'), uid, DELETED_NAME, at),
  ]);
  return { ok: true };
}
