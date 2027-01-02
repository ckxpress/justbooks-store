// @ts-check
/**
 * The marketplace API: people list the copies they have
 * and ask each other for books. Jimbocho holds no stock. When Airwallex is
 * configured (pay.js), a priced copy is paid for by FPS through Jimbocho: the
 * buyer pays once the seller accepts, the seller posts once paid, and the
 * seller is owed the money once the buyer confirms receipt. Without Airwallex,
 * or for a free copy, the two settle between themselves as before.
 *
 * Everything a person writes is live the moment it is saved: a book added
 * here is searchable at once, because it goes straight into the same `books`
 * and `books_fts` tables /api/search reads. Moderation happens afterwards,
 * from the `revisions` trail, rather than before.
 *
 * Every route but the public reads needs a Firebase ID token (auth.js).
 */
import { verifyIdToken, bearer, AuthError } from './auth.js';
import { BOOK_COLUMNS, COMMUNITY } from './record.js';
import { addBook, addList, bookToCorrect, correctBook, hideBooks, listed, undoCorrection, LIST_BODY } from './books.js';
import {
  addMemberList, decideList, hideList, listBooks, myLists, seenLists, waitingLists, withdrawList, SHELF_MAX,
} from './lists.js';
import { randomDisplayName } from './display-name.js';
import { COLUMNS, coversByBook, PAGE, sameBookIds, withPaths } from './book.js';
import SF_POINTS from '../../site/data/sf-points.json' with { type: 'json' };
import SF from '../../site/sf-points.js';
import UserUrl from '../../site/user-url.js';
import { recognize, PHOTO_CHARS } from './recognize.js';
import { coverRights, coversOf, dropCover, photoOf, putCover, putListCover, COVER_BODY, LIST_COVER, PAGE_COVER } from './covers.js';
import { raiseCap, waitingCaps } from './photo-cap.js';
import { lookup } from './lookup.js';
import { deleteAccount } from './delete-account.js';
import { addDevice, dropDevice, tell } from './push.js';
import { adminItems, OWED, sawAdmin, staleAt } from './admin-items.js';
import { countNews, news, otherNews, paymentNews, seen, seenInList } from './news.js';
import { afterSale, answerSold, chooseAfterSale, soldBook, SOLD } from './sold.js';
import { offensive, offensiveUsername } from './words.js';
import {
  TERMS, termsAccepted, mustAcceptTerms, acceptTerms, blockedList, blockedBetween, setBlock,
  addReport, listReports, closeReport,
} from './safety.js';
import {
  pageBooks, openPage, myPages, showAuthor, authorsOf, runsAny, addClaim, dropClaim, editPage, listClaims, decideClaim, seenClaim, LOGO_CHARS,
} from './page-admin.js';
import { paymentsEnabled, payoutsEnabled, createIntent, fpsQr, getIntent, verifyWebhook, createFpsTransfer, PayError, STATEMENT_NAME } from './pay.js';
import { autoRefund, catchUpRefunds, refundOrders, refundsEnabled, syncRefund } from './refunds.js';
import { sendCode, checkCode } from './signin.js';
import { askEmailChange, changeEmail } from './change-email.js';
import { connect, connectingApp, connections, disconnect } from './oauth.js';
import {
  always, change, changeRow, COPY_EDITS, copyEdit, copyPatch, decide, decision, inviteOf, listedStatus, orderAction, orderMove, paymentLanded, SETTLEMENTS, start, step, unguarded,
} from './states.js';

/* Writes one account may make in a rolling day. Generous for a person
 * listing a shelf, low enough that a stolen token or a script is a nuisance
 * rather than a flood. Admins are exempt. */
export const DAILY_WRITES = 400;

/* The steps taken below. */
const DECLINED = change('order', 'asked', 'declined');
const CANCELLED = change('order', 'accepted', 'cancelled');
const RESERVED = change('copy', 'available', 'reserved');
const RELEASED = change('copy', 'reserved', 'available');
const WITHDRAWN = change('copy', ['available', 'reserved'], 'gone');
const SUSPENDED = change('copy', ['available', 'reserved'], 'hidden');
const REFUND_DUE = change('payment', 'paid', 'refund_due');
const PAYOUT_DUE = change('payment', 'paid', 'payout_due');
const PAID_OUT = change('payment', 'payout_due', 'paid_out');

const CONDITIONS = new Set(['new', 'like-new', 'good', 'fair', 'poor']);
const SF_BY_CODE = new Map(SF_POINTS.points.map((p) => [p.code, p]));
const MAX_PRICE = 100000;
/* The site sends a 256 px JPEG, about 20 KB. */
const AVATAR_BYTES = 150 * 1024;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function nowIso() {
  return new Date().toISOString();
}

/** Time-ordered, unguessable ids: 10 chars of time, 16 of randomness. */
export function newId() {
  const t = Date.now().toString(36).padStart(10, '0');
  const r = new Uint8Array(10);
  crypto.getRandomValues(r);
  let s = '';
  for (const b of r) s += (b % 36).toString(36);
  return t + s;
}

/* ------------------------------------------------------------------ router */

/**
 * Returns a Response for /api/* routes this module owns, or null to let the
 * caller answer 404. `respond(body, status)` is index.js's json(), so CORS
 * headers are applied in one place. `later(promise)` keeps the Worker running
 * for work the answer does not wait for.
 */
export async function handleMarket(request, env, respond, later) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  const method = request.method;
  const seg = path.split('/').slice(2); // after '/api'

  /** @type {any} the member's row of `users` is set once they are known */
  const ctx = { env, url, request, later, user: null };
  try {
    // Public reads: no sign-in needed to see who has a book.
    if (method === 'GET' && path === '/api/copies') return respond(await listCopies(ctx), 200, noStore);
    if (method === 'GET' && path === '/api/book') return respond(await getBook(ctx), 200, noStore);
    if (method === 'GET' && seg[0] === 'users' && seg[1] && !seg[2]) return respond(await getUser(ctx, seg[1]), 200, noStore);
    if (method === 'GET' && seg[0] === 'usernames' && seg[1] && !seg[2]) return respond(await usernameFree(ctx, seg[1]), 200, noStore);
    if (method === 'GET' && seg[0] === 'users' && seg[1] && seg[2] === 'shelf' && !seg[3]) return respond(await userShelf(ctx, seg[1]), 200, noStore);
    // Airwallex's own call, signed with the webhook secret rather than a
    // Firebase token.
    if (method === 'POST' && path === '/api/airwallex/webhook') return respond(await webhook(ctx), 200, noStore);

    // Asked before the sign-in email is sent, so there is no token yet.
    if (method === 'POST' && path === '/api/signin-check') return respond(await signinCheck(ctx, await body(request)), 200, noStore);
    if (method === 'POST' && path === '/api/signin-email') return respond(await signinEmail(ctx, await body(request)), 200, noStore);
    if (method === 'POST' && path === '/api/signin-code') return respond(await signinCode(ctx, await body(request)), 200, noStore);

    const owned = ['me', 'books', 'copies', 'requests', 'recognize', 'lookup', 'reports', 'publisher', 'author', 'covers', 'lists', 'connect', 'admin'];
    if (!owned.includes(seg[0])) return null;

    ctx.user = await authenticate(ctx);
    let out;
    if (path === '/api/me' && method === 'GET') out = await getMe(ctx);
    else if (path === '/api/me' && method === 'PATCH') out = await patchMe(ctx, await body(request));
    else if (path === '/api/me' && method === 'DELETE') out = await deleteAccount(ctx, expireUnpaid);
    else if (path === '/api/me/email' && method === 'POST') out = await newEmail(ctx, await body(request));
    else if (path === '/api/me/email/code' && method === 'POST') out = await newEmailCode(ctx, await body(request));
    else if (path === '/api/me/terms' && method === 'POST') out = await acceptTerms(ctx, await body(request));
    else if (seg[0] === 'me' && seg[1] === 'blocks' && seg[2] && ['PUT', 'DELETE'].includes(method)) out = await setBlock(ctx, write, decodeURIComponent(seg[2]), method === 'PUT');
    else if (path === '/api/reports' && method === 'POST') out = await addReport(ctx, write, newId(), await body(request));
    else if (/^\/api\/(publisher|author)$/.test(path) && method === 'GET') out = await openPage(ctx, seg[0], url.searchParams.get('name') || '');
    else if (/^\/api\/(publisher|author)\/books$/.test(path) && method === 'GET') out = await pageBooks(ctx, seg[0], url.searchParams.get('name') || '');
    else if (/^\/api\/(publisher|author)$/.test(path) && method === 'PATCH') out = await editPage(ctx, write, seg[0], newId(), await body(request, LOGO_CHARS + 32 * 1024));
    else if (/^\/api\/(publisher|author)\/claim$/.test(path) && method === 'POST') out = await addClaim(ctx, write, seg[0], newId(), await body(request));
    else if (/^\/api\/(publisher|author)\/claim$/.test(path) && method === 'DELETE') out = await dropClaim(ctx, write, seg[0], await body(request));
    else if (path === '/api/me/publishers' && method === 'GET') out = await myPages(ctx, 'publisher');
    else if (path === '/api/me/authors' && method === 'GET') out = await myPages(ctx, 'author');
    else if (path === '/api/me/authors' && method === 'PUT') out = await showAuthor(ctx, await body(request));
    else if (path === '/api/me/claims/seen' && method === 'POST') { await seenClaim(ctx, await body(request)); out = await countNews(ctx); }
    else if (path === '/api/me/username' && method === 'POST') out = await changeUsername(ctx, await body(request));
    else if (path === '/api/me/avatar' && method === 'PUT') out = await putAvatar(ctx, await body(request, AVATAR_BYTES * 2));
    else if (path === '/api/me/avatar' && method === 'DELETE') out = await dropAvatar(ctx);
    else if (path === '/api/recognize' && method === 'POST') out = await recognize(ctx, await body(request, PHOTO_CHARS));
    else if (path === '/api/lookup' && method === 'GET') out = await lookup(ctx, env.__lookupFetch);
    else if (path === '/api/books' && method === 'POST') out = await addBook(ctx, write, newId, await body(request));
    else if (seg[0] === 'books' && seg[1] && !seg[2] && method === 'GET') out = await bookToCorrect(ctx, decodeURIComponent(seg[1]));
    else if (seg[0] === 'books' && seg[1] && !seg[2] && method === 'PATCH') out = await correctBook(ctx, write, decodeURIComponent(seg[1]), await body(request));
    else if (seg[0] === 'books' && seg[1] && seg[2] === 'cover' && !seg[3] && method === 'GET') out = await coverRights(ctx, decodeURIComponent(seg[1]));
    else if (seg[0] === 'books' && seg[1] && seg[2] === 'cover' && !seg[3] && method === 'PUT') out = await putCover(ctx, write, newId, decodeURIComponent(seg[1]), await body(request, COVER_BODY));
    else if (seg[0] === 'covers' && seg[1] && !seg[2] && method === 'DELETE') out = await dropCover(ctx, write, seg[1]);
    else if (path === '/api/publisher/books' && method === 'POST') out = await addList(ctx, write, newId, await body(request, LIST_BODY));
    else if (path === '/api/lists' && method === 'POST') out = await addMemberList(ctx, write, newId, await body(request, LIST_BODY));
    else if (path === '/api/lists/picture' && method === 'POST') out = await photoOf(ctx, await body(request));
    else if (seg[0] === 'lists' && seg[1] === 'covers' && seg[2] && method === 'PUT') out = await putListCover(ctx, write, newId, seg[2], await body(request, COVER_BODY));
    else if (path === '/api/me/lists' && method === 'GET') out = await myLists(ctx);
    else if (path === '/api/me/lists/seen' && method === 'POST') out = await seenLists(ctx);
    else if (seg[0] === 'me' && seg[1] === 'lists' && seg[2] && method === 'DELETE') out = await withdrawList(ctx, seg[2]);
    else if (path === '/api/copies' && method === 'POST') out = await addCopy(ctx, await body(request));
    else if (seg[0] === 'copies' && seg[1] && method === 'PATCH') out = await patchCopy(ctx, seg[1], await body(request));
    else if (seg[0] === 'copies' && seg[1] && method === 'DELETE') out = await patchCopy(ctx, seg[1], { status: 'gone' });
    else if (path === '/api/me/copies' && method === 'GET') out = await myCopies(ctx);
    else if (path === '/api/me/devices' && method === 'POST') out = await addDevice(ctx, await body(request));
    else if (path === '/api/me/devices' && method === 'DELETE') out = await dropDevice(ctx, await body(request));
    else if (path === '/api/me/news' && method === 'GET') out = await countNews(ctx);
    else if (path === '/api/me/invites' && method === 'GET') out = await myInvites(ctx);
    else if (path === '/api/me/invites' && method === 'POST') out = await addInvite(ctx);
    else if (seg[0] === 'me' && seg[1] === 'invites' && seg[2] && method === 'DELETE') out = await dropInvite(ctx, decodeURIComponent(seg[2]));
    else if (path === '/api/connect/app' && method === 'POST') out = await connectingApp(ctx, await body(request));
    else if (path === '/api/connect' && method === 'POST') out = await connect(ctx, newId, await body(request));
    else if (path === '/api/me/connections' && method === 'GET') out = await connections(ctx);
    else if (seg[0] === 'me' && seg[1] === 'connections' && seg[2] && method === 'DELETE') out = await disconnect(ctx, seg[2]);
    else if (path === '/api/me/shelf' && method === 'GET') out = await getShelf(ctx);
    else if (path === '/api/me/shelf/merge' && method === 'POST') out = await mergeShelf(ctx, await body(request, SHELF_BODY_MAX));
    else if (seg[0] === 'me' && seg[1] === 'shelf' && seg[2] && method === 'PUT') out = await putShelf(ctx, decodeURIComponent(seg[2]), await body(request));
    else if (seg[0] === 'me' && seg[1] === 'shelf' && seg[2] && method === 'DELETE') out = await dropShelf(ctx, decodeURIComponent(seg[2]));
    // The wish list is gone, but an app still open from before 29 Dec 2026
    // cannot draw 我的帳戶 without this answer.
    else if (path === '/api/me/wants' && method === 'GET') out = { wants: [] };
    else if (path === '/api/requests' && method === 'POST') out = await addRequest(ctx, await body(request));
    else if (path === '/api/requests/seen' && method === 'POST') out = await seenInList(ctx, await body(request));
    else if (path === '/api/requests' && method === 'GET') out = await myRequests(ctx);
    else if (seg[0] === 'requests' && seg[1] && !seg[2] && method === 'GET') out = await getRequest(ctx, seg[1]);
    else if (seg[0] === 'requests' && seg[1] && seg[2] === 'pay' && method === 'POST') out = await startPayment(ctx, seg[1]);
    else if (seg[0] === 'requests' && seg[1] && seg[2] === 'pay' && method === 'GET') out = await paymentStatus(ctx, seg[1]);
    else if (seg[0] === 'requests' && seg[1] && seg[2] === 'messages' && method === 'POST') out = await addMessage(ctx, seg[1], await body(request));
    else if (seg[0] === 'requests' && seg[1] && seg[2] === 'sold' && method === 'POST') out = await answerSoldBook(ctx, seg[1], await body(request));
    else if (seg[0] === 'requests' && seg[1] && seg[2] && method === 'POST') out = await moveRequest(ctx, seg[1], seg[2]);
    else if (path === '/api/admin/hide' && method === 'POST') out = await adminHide(ctx, await body(request));
    else if (path === '/api/admin/uncorrect' && method === 'POST') { adminOnly(ctx); out = await undoCorrection(ctx, write, String((await body(request)).id || '')); }
    else if (path === '/api/admin/seen' && method === 'POST') { adminOnly(ctx); await sawAdmin(env, ctx.user.uid, String((await body(request)).until || '')); out = await countNews(ctx); }
    else if (path === '/api/admin/recent' && method === 'GET') out = await adminRecent(ctx);
    else if (path === '/api/admin/reports' && method === 'GET') { adminOnly(ctx); out = await listReports(ctx); }
    else if (seg[0] === 'admin' && seg[1] === 'reports' && seg[2] && method === 'POST') { adminOnly(ctx); out = await closeReport(ctx, write, seg[2]); }
    else if (path === '/api/admin/photos' && method === 'GET') { adminOnly(ctx); out = await waitingCaps(ctx); }
    else if (seg[0] === 'admin' && seg[1] === 'photos' && seg[2] && method === 'POST') { adminOnly(ctx); out = await raiseCap(ctx, write, decodeURIComponent(seg[2])); }
    else if (path === '/api/admin/claims' && method === 'GET') { adminOnly(ctx); out = await listClaims(ctx); }
    else if (seg[0] === 'admin' && seg[1] === 'claims' && seg[2] && method === 'POST') { adminOnly(ctx); out = await decideClaim(ctx, write, seg[2], await body(request)); }
    else if (path === '/api/admin/lists' && method === 'GET') { adminOnly(ctx); out = await waitingLists(ctx); }
    else if (seg[0] === 'admin' && seg[1] === 'lists' && seg[2] && method === 'GET') { adminOnly(ctx); out = await listBooks(ctx, seg[2]); }
    else if (seg[0] === 'admin' && seg[1] === 'lists' && seg[2] && method === 'POST') { adminOnly(ctx); out = await decideList(ctx, write, newId, seg[2], await body(request)); }
    else if (path === '/api/admin/payouts' && method === 'GET') out = await adminPayouts(ctx);
    else if (seg[0] === 'admin' && seg[1] === 'payouts' && seg[2] && seg[3] === 'auto' && method === 'POST') out = await retryPayout(ctx, seg[2]);
    else if (seg[0] === 'admin' && seg[1] === 'payouts' && seg[2] && method === 'POST') out = await settlePayment(ctx, seg[2], await body(request));
    else if (path === '/api/me' && method === 'POST') out = await getMe(ctx);
    else throw new HttpError(404, 'not found');
    return respond(out, 200, noStore);
  } catch (err) {
    if (err instanceof PayError) console.error('airwallex', err.message);
    const status = err && err.status ? err.status : 500;
    return respond({ error: String((err && err.message) || err) }, status, noStore);
  }
}

// Nothing here is cacheable: it is per-person, or it changes the moment
// someone lists or reserves a copy.
const noStore = { 'cache-control': 'no-store' };

async function body(request, max = 32 * 1024) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > max) throw new HttpError(413, 'request too large');
  try {
    const text = await request.text();
    if (text.length > max) throw new HttpError(413, 'request too large');
    return text ? JSON.parse(text) : {};
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, 'body is not JSON');
  }
}

/* ------------------------------------------------------------------ people */

/**
 * Verifies the token and returns the users row, creating it on first sight.
 * A suspended account can still read its own data but cannot write; that is
 * enforced in write().
 */
async function authenticate(ctx) {
  const { env } = ctx;
  const claims = await verifyIdToken(bearer(ctx.request), env.FIREBASE_PROJECT_ID, env.__authOpts);
  if (!claims.email || !claims.emailVerified) {
    // Email-link sign-in proves the address, so this only trips on some
    // other provider being switched on without this code knowing.
    throw new AuthError('this account has no verified email address', 403);
  }
  const admins = String(env.ADMIN_UIDS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const role = admins.includes(claims.uid) ? 'admin' : 'user';
  let user = await env.DB.prepare('SELECT * FROM people WHERE uid = ?').bind(claims.uid).first();
  if (user && user.status === 'deleted') throw new AuthError('this account was deleted');
  if (user && user.role !== role) {
    // ADMIN_UIDS is the source of truth for who is an admin, and the uid to
    // put in it is only known after someone's first sign-in — so the row
    // already exists by the time the list names them. Follow the list on
    // every request, in both directions.
    await env.DB.prepare('UPDATE users SET role = ?, updated_at = ? WHERE uid = ?')
      .bind(role, nowIso(), claims.uid).run();
    user = { ...user, role };
  }
  if (!user) {
    const at = nowIso();
    const create = env.DB.prepare(
      'INSERT OR IGNORE INTO users (uid, email, name, role, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).bind(claims.uid, claims.email, randomDisplayName(), role, start('account', 'active'), at, at);
    if (role === 'admin' || String(env.OPEN_SIGNUP || '') === '1') {
      await create.run();
    } else {
      // Invite only. Anyone can get a Firebase sign-in for their own email;
      // what makes them a member here is an unused invite, spent on joining.
      const code = String(ctx.request.headers.get('x-invite') || '').trim().slice(0, 40);
      const invite = inviteOf(code, code && await env.DB.prepare('SELECT * FROM invites WHERE code = ?').bind(code).first());
      // Used by this very person is fine: another of the requests the page
      // opens with has just spent it.
      if (invite.state === 'none' || invite.state === 'unknown') throw new AuthError(INVITE_ONLY, 403);
      if (invite.state === 'used' && invite.by !== claims.uid) throw new AuthError(INVITE_ONLY + ': this invite has been used', 403);
      await env.DB.batch([
        env.DB.prepare('UPDATE invites SET used_by = ?, used_at = ? WHERE code = ? AND used_by IS NULL').bind(claims.uid, at, code),
        create,
      ]);
      // Two people joining on one code at once: only the one it names stays.
      const won = await env.DB.prepare('SELECT used_by FROM invites WHERE code = ?').bind(code).first('used_by');
      if (won !== claims.uid) {
        await env.DB.prepare('DELETE FROM users WHERE uid = ?').bind(claims.uid).run();
        throw new AuthError(INVITE_ONLY + ': this invite has been used', 403);
      }
    }
    user = await env.DB.prepare('SELECT * FROM people WHERE uid = ?').bind(claims.uid).first();
  }
  if (!user.username) {
    await giveUsername(env, user.uid);
    user = await env.DB.prepare('SELECT * FROM people WHERE uid = ?').bind(user.uid).first();
  }
  return user;
}

/** The random username everyone starts with, until they choose one: six
 * letters, as on 3ook.com. marketplace.sql makes the same for old members. */
const LETTERS = 'abcdefghjkmnpqrstuvwxyz';
async function giveUsername(env, uid) {
  for (let i = 0; i < 5; i++) {
    const name = [...crypto.getRandomValues(new Uint32Array(6))].map((n) => LETTERS[n % LETTERS.length]).join('');
    // Ignored if the name is taken, or if another request just gave one.
    await env.DB.prepare('INSERT OR IGNORE INTO usernames (username, uid, seq, created_at) VALUES (?, ?, 0, ?)')
      .bind(name, uid, nowIso()).run();
    if (await env.DB.prepare('SELECT uid FROM usernames WHERE uid = ?').bind(uid).first()) return;
  }
  throw new Error('could not find a free username');
}

export const INVITE_ONLY = 'invite only';
export const INVITES_EACH = 1;

/* How many addresses one connection may ask about in a clock hour. The answer
 * says whether an address is a member's, so nobody should be able to run a
 * list through it; a person signing in needs one or two. */
export const SIGNIN_CHECKS_HOURLY = 20;

/**
 * May this address sign in? Yes for a member, and for anyone holding an
 * unused invite; otherwise 403, and the site says so instead of sending an
 * email that leads nowhere. This only spares people the wait: what keeps
 * strangers out is authenticate().
 */
async function signinCheck(ctx, input) {
  if (String(ctx.env.OPEN_SIGNUP || '') === '1') return { ok: true };
  const email = signinAddress(input);
  await countSignin(ctx);
  await maySignIn(ctx, email, input);
  return { ok: true };
}

/**
 * The same question, and on a yes a 6-digit code is emailed
 * (signin.js). `{ sent: false }` means this server cannot send
 * one, and the site asks Firebase for its own email instead.
 */
async function signinEmail(ctx, input) {
  const email = wellFormed(signinAddress(input));
  await countSignin(ctx);
  if (String(ctx.env.OPEN_SIGNUP || '') !== '1') await maySignIn(ctx, email, input);
  return sendCode(ctx.env, email);
}

/** The code typed back, for a one-time Firebase code to sign in with. */
async function signinCode(ctx, input) {
  const code = sixDigits(input);
  const out = await checkCode(ctx.env, String(input.id || '').slice(0, 64), code).catch((err) => {
    console.error('sign-in code', (err && err.message) || err);
    throw new HttpError(502, 'could not sign in just now');
  });
  if (!out) throw new HttpError(410, 'this code has expired');
  if ('left' in out) throw new HttpError(out.left ? 403 : 410, out.left ? 'wrong code: ' + out.left + ' left' : 'this code has expired');
  return out;
}

/** A code to the address a member wants to sign in with from now on. Counted
 * with the sign-ins: it too tells whether an address is a member's. */
async function newEmail(ctx, input) {
  const email = wellFormed(signinAddress(input));
  await countSignin(ctx);
  return askEmailChange(ctx, email);
}

async function newEmailCode(ctx, input) {
  return changeEmail(ctx, String(input.id || '').slice(0, 64), sixDigits(input));
}

function sixDigits(input) {
  const code = String(input.code || '');
  if (!/^\d{6}$/.test(code)) throw new HttpError(400, 'a code is six digits');
  return code;
}

function wellFormed(email) {
  if (!/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(email)) throw new HttpError(400, 'invalid email');
  return email;
}

function signinAddress(input) {
  const email = String(input.email || '').trim().slice(0, 320);
  if (!email) throw new HttpError(400, 'email is required');
  return email;
}

/** One more sign-in attempt from this connection, or 429. */
async function countSignin({ env, request }) {
  const hour = nowIso().slice(0, 13);
  await env.DB.prepare('DELETE FROM signin_checks WHERE hour < ?').bind(hour).run();
  const n = await env.DB.prepare(
    'INSERT INTO signin_checks (ip, hour, n) VALUES (?, ?, 1) ON CONFLICT (ip, hour) DO UPDATE SET n = n + 1 RETURNING n'
  ).bind(network(request.headers.get('cf-connecting-ip') || ''), hour).first('n');
  if (n > SIGNIN_CHECKS_HOURLY) throw new HttpError(429, 'too many sign-in attempts');
}

/** Passes for a member or a good invite; otherwise throws the 403. */
async function maySignIn({ env }, email, input) {
  if (await env.DB.prepare('SELECT 1 AS yes FROM users WHERE email = ? COLLATE NOCASE').bind(email).first()) return;
  const code = String(input.invite || '').trim().slice(0, 40);
  const invite = inviteOf(code, code && await env.DB.prepare('SELECT used_by FROM invites WHERE code = ?').bind(code).first());
  if (invite.state === 'open') return;
  throw new HttpError(403, INVITE_ONLY + { none: '', unknown: ': no such invite', used: ': this invite has been used' }[invite.state]);
}

/** An IPv4 address as it is; an IPv6 one as its /64, since one home or phone
 * has a whole /64 to pick addresses from. */
function network(ip) {
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.split('::').map((s) => s.split(':').filter(Boolean));
  const gap = Math.max(0, 8 - head.length - (tail || []).length);
  return [...head, ...Array(gap).fill('0'), ...(tail || [])].slice(0, 4).join(':') + '::/64';
}

/* ------------------------------------------------------------------ invites */

async function myInvites(ctx) {
  const res = await ctx.env.DB.prepare(
    'SELECT i.code, i.created_at, i.used_at, u.uid AS used_uid, u.name AS used_name, u.username AS used_username' +
    ' FROM invites i LEFT JOIN people u ON u.uid = i.used_by WHERE i.inviter_uid = ? ORDER BY i.created_at'
  ).bind(ctx.user.uid).all();
  const invites = res.results || [];
  return { invites, left: isAdmin(ctx.user) ? null : Math.max(0, INVITES_EACH - invites.length) };
}

async function addInvite(ctx) {
  const { env, user } = ctx;
  if (user.status !== 'active') throw new HttpError(403, 'this account is suspended');
  if (!isAdmin(user)) {
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM invites WHERE inviter_uid = ?').bind(user.uid).first('n');
    if (n >= INVITES_EACH) throw new HttpError(409, 'you have no invites left');
  }
  const code = newId();
  await env.DB.prepare('INSERT INTO invites (code, inviter_uid, created_at) VALUES (?, ?, ?)').bind(code, user.uid, nowIso()).run();
  return myInvites(ctx);
}

async function dropInvite(ctx, code) {
  await ctx.env.DB.prepare('DELETE FROM invites WHERE code = ? AND inviter_uid = ? AND used_by IS NULL')
    .bind(code, ctx.user.uid).run();
  return myInvites(ctx);
}

function isAdmin(user) {
  return user && user.role === 'admin';
}

function adminOnly(ctx) {
  if (!isAdmin(ctx.user)) throw new HttpError(403, 'admins only');
}

/** What anyone may see about a person. Never email, phone or pickup point. */
function publicUser(u) {
  if (!u) return null;
  return {
    uid: u.uid, username: u.username || '', name: u.name, bio: u.bio || '', since: u.created_at,
    avatar: avatarPath(u.avatar), ...(u.status === 'deleted' ? { deleted: true } : {}),
  };
}

/** Where a picture is served, on this API, or '' for none. */
function avatarPath(id) {
  return id ? '/api/avatars/' + id : '';
}

async function getMe(ctx) {
  const { env, user: u } = ctx;
  const admin = isAdmin(u);
  const until = nowIso(); // see sawAdmin()
  // Asked together: one after another, each waits for the one before.
  const [payout, point, hidden, sale, blocked, agreed, runs, waiting] = await Promise.all([
    env.DB.prepare('SELECT fps_id, name FROM payout_accounts WHERE uid = ?').bind(u.uid).first(),
    sfPointOf(env, u.uid),
    shelfPrivate(env, u.uid),
    afterSale(env, u.uid),
    blockedList(env, u.uid),
    termsAccepted(env, u.uid),
    admin || runsAny(env, u.uid),
    admin && adminItems(env, u.uid),
  ]);
  return {
    user: {
      ...publicUser(u), email: u.email, phone: u.phone || '', role: u.role, status: u.status,
      payout: payout || null, sf_point: point, shelf_private: hidden,
      after_sale: sale, username_changed: u.renamed === 1,
      blocked,
      // The version still to agree to, or '' when that is done.
      terms_due: agreed ? '' : TERMS,
      // Whether to offer to correct books: any page they run, or all of them.
      corrects: runs,
      ...(admin ? { reports: waiting.reports.open, claims: waiting.claims.open, lists: waiting.lists.open, until } : {}),
    },
    payments: paymentsEnabled(env),
  };
}

async function patchMe(ctx, input) {
  const u = ctx.user;
  const next = {
    name: field(input, 'name', u.name, 40),
    bio: field(input, 'bio', u.bio, 500),
    phone: phoneField(input, u.phone),
  };
  if (!next.name) throw new HttpError(400, 'a display name is required');
  mustBeCivil(next.name, u.name);
  mustBeCivil(next.bio, u.bio);
  const statements = [
    ctx.env.DB.prepare('UPDATE users SET name = ?, bio = ?, phone = ?, updated_at = ? WHERE uid = ?')
      .bind(next.name, next.bio, next.phone, nowIso(), u.uid),
  ];
  const payout = payoutFields(input);
  if (payout === false) {
    statements.push(ctx.env.DB.prepare('DELETE FROM payout_accounts WHERE uid = ?').bind(u.uid));
  } else if (payout) {
    statements.push(ctx.env.DB.prepare(
      'INSERT INTO payout_accounts (uid, fps_id, name, updated_at) VALUES (?, ?, ?, ?)' +
      ' ON CONFLICT(uid) DO UPDATE SET fps_id = excluded.fps_id, name = excluded.name, updated_at = excluded.updated_at'
    ).bind(u.uid, payout.fps_id, payout.name, nowIso()));
  }
  const point = sfPointField(input);
  if (point === '') {
    statements.push(ctx.env.DB.prepare('DELETE FROM sf_points WHERE uid = ?').bind(u.uid));
  } else if (point) {
    statements.push(ctx.env.DB.prepare(
      'INSERT INTO sf_points (uid, code, updated_at) VALUES (?, ?, ?)' +
      ' ON CONFLICT(uid) DO UPDATE SET code = excluded.code, updated_at = excluded.updated_at'
    ).bind(u.uid, point, nowIso()));
  }
  let shelf;
  if ('shelf_private' in input) {
    if (typeof input.shelf_private !== 'boolean') throw new HttpError(400, 'shelf_private is true or false');
    shelf = { shelf_private: input.shelf_private };
    statements.push(input.shelf_private
      ? ctx.env.DB.prepare('INSERT OR IGNORE INTO private_shelves (uid, updated_at) VALUES (?, ?)').bind(u.uid, nowIso())
      : ctx.env.DB.prepare('DELETE FROM private_shelves WHERE uid = ?').bind(u.uid));
  }
  if ('after_sale' in input) {
    if (!['', 'remove', 'keep'].includes(input.after_sale)) throw new HttpError(400, 'after_sale is remove, keep or empty');
    shelf = { ...shelf, after_sale: input.after_sale };
    statements.push(chooseAfterSale(ctx.env, u.uid, input.after_sale, nowIso()));
  }
  // The revision records that payout details changed, not what they are.
  await write(ctx, 'user.update', 'user:' + u.uid, pick(u, Object.keys(next)),
    { ...next, ...shelf, ...(payout === undefined ? {} : { payout: payout ? 'set' : 'removed' }) }, statements);
  ctx.user = { ...u, ...next };
  return getMe(ctx);
}

/** Refuses new words only, so that old text never stops a phone number from being changed. */
function mustBeCivil(text, before) {
  if (text !== before && offensive(text)) throw new HttpError(400, 'offensive words');
}

function field(input, key, current, max) {
  if (!(key in input)) return current || '';
  const s = String(input[key] == null ? '' : input[key]).replace(/\s+/g, ' ').trim();
  if (s.length > max) throw new HttpError(400, key + ' is too long');
  return s;
}

/* The mobile a courier rings, and by default where the seller is paid by FPS.
 * Not verified: sign-in is email only for now. */
function phoneField(input, current) {
  if (!('phone' in input)) return current || '';
  const raw = String(input.phone || '').trim();
  if (!raw) return '';
  const s = mobile(raw);
  if (!s) throw new HttpError(400, 'the mobile number needs a country code');
  return s;
}

/* The number of an SF pickup point in Hong Kong. One missing from our copy of
 * SF's list is taken if it has the right shape, since the list lags new
 * lockers; it is then shown as unlisted, for both sides to check.
 * undefined = not in this request, '' = remove. */
function sfPointField(input) {
  if (!('sf_point' in input)) return undefined;
  const code = SF.sfCode(input.sf_point);
  if (!code && String(input.sf_point || '').trim()) throw new HttpError(400, 'no such SF pickup point in Hong Kong');
  return code;
}

/** A reader's pickup point with its address, or null. `unlisted`
 * means it is not on our copy of SF's list, so there is no address to show. */
async function sfPointOf(env, uid) {
  const code = await env.DB.prepare('SELECT code FROM sf_points WHERE uid = ?').bind(uid).first('code');
  if (!code) return null;
  return SF_BY_CODE.get(code) || { code, unlisted: true };
}

/* Where the seller is paid: an FPS proxy (mobile, email or FPS ID) and the
 * account holder's name. undefined = not in this request, false = remove.
 * A mobile is kept as +<country code>-<number>, the form Airwallex takes. */
function payoutFields(input) {
  if (!('payout_fps' in input)) return undefined;
  const fps = fpsProxy(String(input.payout_fps || '').trim());
  const name = String(input.payout_name || '').replace(/\s+/g, ' ').trim();
  if (!fps) return false;
  if (!name || name.length > 80) throw new HttpError(400, 'give the name on the receiving account');
  return { fps_id: fps, name };
}

function fpsProxy(raw) {
  if (!raw) return '';
  if (raw.length <= 120 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(raw)) return raw;
  const digits = raw.replace(/[\s\-()]/g, '');
  // An FPS ID has 7 or 9 digits and no country code.
  if (/^\d{7}$|^\d{9}$/.test(digits)) return digits;
  const phone = mobile(raw);
  if (phone) return phone;
  throw new HttpError(400, 'the FPS ID should be a mobile number, an email or an FPS ID');
}

/* A mobile as +<country code>-<number>, or '' for something else. */
function mobile(raw) {
  const s = raw.replace(/[\s()]/g, '');
  const digits = s.replace(/-/g, '');
  // +852, or eight digits with no code: a Hong Kong mobile, which starts 4-9.
  if (/^\+?852/.test(s) || /^\d{8}$/.test(digits)) {
    const hk = digits.match(/^(?:\+?852)?([4-9]\d{7})$/);
    if (!hk) throw new HttpError(400, 'that is not a valid Hong Kong mobile');
    return '+852-' + hk[1];
  }
  const abroad = s.match(/^\+([1-9]\d{0,2})-([\d-]+)$/);
  const local = abroad ? abroad[2].replace(/-/g, '') : '';
  if (/^\d{4,14}$/.test(local)) return '+' + abroad[1] + '-' + local;
  return '';
}

/**
 * A person by username, including the one they had before choosing their own,
 * or by uid, which is what addresses held until Dec 2026.
 */
export async function findPerson(env, key) {
  const uid = await env.DB.prepare('SELECT uid FROM usernames WHERE username = ?').bind(UserUrl.clean(key)).first('uid');
  return env.DB.prepare("SELECT * FROM people WHERE uid = ? AND status = 'active'").bind(uid || key).first();
}

async function getUser(ctx, key) {
  try { key = decodeURIComponent(key); } catch (err) { /* no such person */ }
  const u = await findPerson(ctx.env, key);
  if (!u) throw new HttpError(404, 'no such person');
  const page = await publicPage(ctx.env, u);
  if (!page.copies.length) return { ...page, unlisted: page.shelf };
  const { rows, ids } = await listedBooks(ctx.env, u.uid);
  const books = new Map((await withPaths(ctx.env, rows)).map((r) => [r.id, r]));
  return {
    ...page,
    copies: page.copies.map((c) => ({ ...c, book: books.get(c.book_id) })),
    // How many of the shelf's books are not among those copies.
    unlisted: page.shelf === null ? null : await shelfCount(ctx.env, u.uid, ids),
  };
}

/** The records someone has copies of for sale, and the ids of every record of
 * those books: the shelf may hold the same book by another one. */
async function listedBooks(env, uid) {
  const res = await env.DB.prepare(
    'SELECT ' + COLUMNS + " FROM books b WHERE b.id IN (SELECT book_id FROM copies WHERE uid = ? AND status = 'available')"
  ).bind(uid).all();
  const rows = res.results || [];
  return { rows, ids: rows.length ? [...(await sameBookIds(env, rows.map((r) => r.id))).values()].flat() : [] };
}

/** What a person's public page shows. */
export async function publicPage(env, u) {
  const [copies, authors] = await Promise.all([
    env.DB.prepare(
      "SELECT c.*, b.title_display AS title, b.authors, b.isbn FROM copies c LEFT JOIN books b ON b.id = c.book_id" +
      " WHERE c.uid = ? AND c.status = 'available' ORDER BY c.created_at DESC LIMIT 200"
    ).bind(u.uid).all(),
    authorsOf(env, u.uid),
  ]);
  return {
    user: publicUser(u),
    authors, // the pages of theirs as an author that they chose to show
    copies: (copies.results || []).map(publicCopy),
    // How many books, or null when the member keeps their shelf private.
    shelf: (await shelfPrivate(env, u.uid)) ? null : await shelfCount(env, u.uid),
  };
}

async function shelfPrivate(env, uid) {
  return !!(await env.DB.prepare('SELECT 1 AS n FROM private_shelves WHERE uid = ?').bind(uid).first());
}

// One parameter however many ids there are; D1 allows a hundred.
const NOT_THESE = ' AND s.book_id NOT IN (SELECT value FROM json_each(?))';

function shelfCount(env, uid, except = []) {
  return env.DB.prepare('SELECT COUNT(*) AS n FROM shelves s JOIN books b ON b.id = s.book_id WHERE s.uid = ?' + NOT_THESE)
    .bind(uid, JSON.stringify(except)).first('n');
}

/** The books on someone's shelf, newest first, a page at a time. The price
 * they noted beside a book is for themselves and is never sent. With
 * ?unlisted=1, less the books they have for sale, which their page shows first. */
async function userShelf(ctx, key) {
  const { env, url } = ctx;
  try { key = decodeURIComponent(key); } catch (err) { /* no such person */ }
  const u = await findPerson(env, key);
  if (!u) throw new HttpError(404, 'no such person');
  if (await shelfPrivate(env, u.uid)) throw new HttpError(403, 'this shelf is private');
  const offset = Math.min(SHELF_MAX, Math.max(0, Math.floor(Number(url.searchParams.get('offset'))) || 0));
  const except = url.searchParams.get('unlisted') ? (await listedBooks(env, u.uid)).ids : [];
  const res = await env.DB.prepare(
    'SELECT ' + COLUMNS + ' FROM shelves s JOIN books b ON b.id = s.book_id WHERE s.uid = ?' + NOT_THESE +
    ' ORDER BY s.added_at DESC, s.book_id LIMIT ? OFFSET ?'
  ).bind(u.uid, JSON.stringify(except), PAGE, offset).all();
  return { rows: await withPaths(env, res.results || []), total: await shelfCount(env, u.uid, except) };
}

/* ------------------------------------------------------ username, picture */

/** For the form to say so while someone types. changeUsername() decides. */
async function usernameFree(ctx, key) {
  try { key = decodeURIComponent(key); } catch (err) { /* not valid either */ }
  const name = UserUrl.clean(key);
  const ok = UserUrl.valid(name) && !UserUrl.reserved(name) &&
    !(await ctx.env.DB.prepare('SELECT uid FROM usernames WHERE username = ?').bind(name).first());
  return { username: name, available: ok };
}

/** The one change each member has. The first username stays theirs. */
async function changeUsername(ctx, input) {
  const { env, user } = ctx;
  const name = UserUrl.clean(input.username);
  if (!UserUrl.valid(name)) throw new HttpError(400, 'invalid username');
  if (UserUrl.reserved(name)) throw new HttpError(409, 'username is taken');
  if (offensiveUsername(name)) throw new HttpError(400, 'offensive words');
  if (user.renamed === 1) throw new HttpError(409, 'username was already changed');
  const taken = () => env.DB.prepare('SELECT uid FROM usernames WHERE username = ?').bind(name).first();
  if (await taken()) throw new HttpError(409, 'username is taken');
  try {
    await write(ctx, 'user.username', 'user:' + user.uid, { username: user.username }, { username: name }, [
      env.DB.prepare('INSERT INTO usernames (username, uid, seq, created_at) VALUES (?, ?, 1, ?)')
        .bind(name, user.uid, nowIso()),
    ]);
  } catch (err) {
    // Lost to another request between the checks and here.
    if (!/UNIQUE/i.test(String(err && err.message))) throw err;
    throw new HttpError(409, (await taken()) ? 'username is taken' : 'username was already changed');
  }
  return refreshMe(ctx);
}

/** `image` is a JPEG in base64: the site crops, shrinks and converts it,
 * which also drops the location a phone writes into its photos. */
async function putAvatar(ctx, input) {
  const { env, user } = ctx;
  const image = String(input.image || '');
  let head = '';
  try { head = atob(image).slice(0, 3); } catch (err) { /* not base64 */ }
  if (head !== '\xff\xd8\xff') throw new HttpError(400, 'the picture should be a JPEG');
  if (image.length * 3 / 4 > AVATAR_BYTES) throw new HttpError(413, 'the picture is too large');
  const id = newId();
  await write(ctx, 'user.avatar', 'user:' + user.uid, null, { avatar: id }, [
    env.DB.prepare(
      'INSERT INTO avatars (uid, id, jpeg, updated_at) VALUES (?, ?, ?, ?)' +
      ' ON CONFLICT(uid) DO UPDATE SET id = excluded.id, jpeg = excluded.jpeg, updated_at = excluded.updated_at'
    ).bind(user.uid, id, image, nowIso()),
  ]);
  return refreshMe(ctx);
}

async function dropAvatar(ctx) {
  await write(ctx, 'user.avatar', 'user:' + ctx.user.uid, null, { avatar: '' }, [
    ctx.env.DB.prepare('DELETE FROM avatars WHERE uid = ?').bind(ctx.user.uid),
  ]);
  return refreshMe(ctx);
}

async function refreshMe(ctx) {
  ctx.user = await ctx.env.DB.prepare('SELECT * FROM people WHERE uid = ?').bind(ctx.user.uid).first();
  return getMe(ctx);
}

/** GET /api/avatars/<id>: the picture itself. */
export async function avatarImage(env, id) {
  const jpeg = await env.DB.prepare(
    "SELECT a.jpeg FROM avatars a JOIN users u ON u.uid = a.uid WHERE a.id = ? AND u.status = 'active'"
  ).bind(id).first('jpeg');
  if (!jpeg) return new Response(null, { status: 404, headers: noStore });
  return new Response(Uint8Array.from(atob(jpeg), (c) => c.charCodeAt(0)), {
    headers: {
      'content-type': 'image/jpeg',
      'x-content-type-options': 'nosniff',
      'cache-control': 'public, max-age=31536000, immutable',
    },
  });
}

/* ------------------------------------------------------------------ writes */

/**
 * Runs `statements` and one revisions row in a single D1 batch, so a change
 * and its record land together or not at all. Also the rate limit, the terms
 * and the suspension check, so no write path can forget them.
 */
export async function write(ctx, action, target, before, after, statements) {
  const { env, user } = ctx;
  if (user.status !== 'active') throw new HttpError(403, 'this account is suspended');
  const since = new Date(Date.now() - 86400000).toISOString();
  const [, n] = await Promise.all([
    mustAcceptTerms(env, user.uid),
    isAdmin(user) || action === PAGE_COVER || action === LIST_COVER ? 0
      : env.DB.prepare('SELECT COUNT(*) AS n FROM revisions WHERE uid = ? AND at > ? AND action NOT IN (?, ?)')
        .bind(user.uid, since, PAGE_COVER, LIST_COVER).first('n'),
  ]);
  if (n >= DAILY_WRITES) throw new HttpError(429, 'daily limit reached; try again tomorrow');
  const rev = env.DB.prepare('INSERT INTO revisions (uid, action, target, before, after, at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(user.uid, action, target, before == null ? null : JSON.stringify(before),
      after == null ? null : JSON.stringify(after), nowIso());
  return env.DB.batch([...statements, rev]);
}

function pick(obj, keys) {
  const out = {};
  for (const k of keys) out[k] = obj ? obj[k] : null;
  return out;
}

/* ------------------------------------------------------------------ books */

/**
 * One book, for the book page. Registry records are read from R2 by the
 * browser as before; this answers for community records, which are not in
 * R2 until the nightly export, and for everyone it adds who has a copy.
 */
async function getBook(ctx) {
  const id = ctx.url.searchParams.get('id') || '';
  if (!id) throw new HttpError(400, 'id is required');
  const { env } = ctx;
  const row = await env.DB.prepare('SELECT ' + BOOK_COLUMNS.join(', ') + ' FROM books WHERE id = ?').bind(id).first();
  let doc = null;
  if (id.startsWith(COMMUNITY + ':')) {
    const d = await env.DB.prepare("SELECT doc, status FROM community_docs WHERE id = ?").bind(id).first();
    if (!d || d.status !== 'live') throw new HttpError(404, 'no such book');
    doc = JSON.parse(d.doc);
  } else if (!row) {
    throw new HttpError(404, 'no such book');
  }
  const ids = await recordsOf(env, id);
  for (const one of ids) await expireUnpaid(env, one);
  const copies = await copiesFor(env, ids);
  return { book: row, doc, copies };
}

/* ------------------------------------------------------------------ copies */

const holes = (list) => list.map(() => '?').join(',');

/* A book page combines the records of one book, and a copy may be filed
 * under any of them. Capped under D1's 100-binding limit. */
async function recordsOf(env, id) {
  return (await sameBookIds(env, [id])).get(id).slice(0, 90);
}

export async function copiesFor(env, ids) {
  const res = await env.DB.prepare(
    'SELECT c.*, u.name AS owner_name, u.username AS owner_username, u.avatar AS owner_avatar FROM copies c JOIN people u ON u.uid = c.uid' +
    ' WHERE c.book_id IN (' + holes(ids) + ") AND c.status IN ('available', 'reserved') AND u.status = 'active'" +
    ' ORDER BY c.status, c.price IS NULL, c.price, c.created_at LIMIT 100'
  ).bind(...ids).all();
  return (res.results || []).map(publicCopy);
}

function publicCopy(c) {
  return {
    id: c.id,
    book_id: c.book_id,
    uid: c.uid,
    owner: c.owner_name !== undefined
      ? { uid: c.uid, username: c.owner_username || '', name: c.owner_name, avatar: avatarPath(c.owner_avatar) }
      : undefined,
    title: c.title,
    authors: c.authors,
    isbn: c.isbn,
    condition: c.condition || '',
    price: c.price,
    currency: c.currency,
    note: c.note || '',
    status: c.status,
    created_at: c.created_at,
  };
}

async function listCopies(ctx) {
  const book = ctx.url.searchParams.get('book') || '';
  if (!book) throw new HttpError(400, 'book is required');
  return { copies: await copiesFor(ctx.env, await recordsOf(ctx.env, book)) };
}

/** @typedef {{ condition?: string, price?: number | null, note?: string }} CopyFields what a seller writes of a copy */
/** @typedef {CopyFields & { status?: ListedStatus }} CopyEdit the same, and whether it stays on sale */
/** @typedef {import('./states.js').ListedStatus} ListedStatus */

/**
 * Those of the fields `input` has, or all of them for a new copy.
 * @param {any} input @param {any} current the row, or null for a new one
 * @returns {CopyFields}
 */
function copyFields(input, current) {
  /** @type {CopyFields} */
  const out = {};
  if (!current || 'condition' in input) {
    const v = String(input.condition || '').trim();
    if (v && !CONDITIONS.has(v)) throw new HttpError(400, 'unknown condition');
    out.condition = v;
  }
  if (!current || 'price' in input) {
    if (input.price === null || input.price === undefined || input.price === '') out.price = null;
    else {
      const p = Number(input.price);
      if (!Number.isFinite(p) || p < 0 || p > MAX_PRICE) throw new HttpError(400, 'price should be between 0 and ' + MAX_PRICE);
      out.price = Math.round(p * 100) / 100;
    }
  }
  if (!current || 'note' in input) {
    const n = String(input.note || '').trim();
    if (n.length > 1000) throw new HttpError(400, 'note is too long');
    mustBeCivil(n, current && current.note);
    out.note = n;
  }
  return out;
}

async function addCopy(ctx, input) {
  const { env, user } = ctx;
  const bookId = String(input.book_id || '');
  const book = await env.DB.prepare('SELECT id FROM books WHERE id = ?').bind(bookId).first();
  if (!book) throw new HttpError(404, 'no such book in the catalogue');
  const f = copyFields(input, null);
  await mustTakeOrders(env, user, f.price);
  const id = newId();
  const at = nowIso();
  await write(ctx, 'copy.add', 'copy:' + id, null, { book_id: bookId, ...f }, [
    env.DB.prepare(
      'INSERT INTO copies (id, book_id, uid, condition, price, currency, delivery, note, status, created_at, updated_at)' +
      " VALUES (?, ?, ?, ?, ?, 'HKD', 'post', ?, '" + start('copy', 'available') + "', ?, ?)"
    ).bind(id, bookId, user.uid, f.condition, f.price, f.note, at, at),
  ]);
  return { copy: { id, book_id: bookId, uid: user.uid, ...f, status: start('copy', 'available'), created_at: at } };
}

/** Why a copy cannot be changed, by what copyPatch() says. */
const UNPATCHED = {
  hidden: 'this copy was hidden by a moderator',
  ordered: 'this copy has been ordered; you can only mark it gone',
  unlisted: 'this copy is no longer listed',
};

/**
 * Owners edit their copy, or withdraw it (status 'gone'). 'reserved' is set
 * by an accepted request, not by hand, and a reserved copy cannot be edited
 * out from under the buyer — cancel the request first.
 */
async function patchCopy(ctx, id, input) {
  const { env, user } = ctx;
  const c = await env.DB.prepare('SELECT * FROM copies WHERE id = ?').bind(id).first();
  if (!c || c.uid !== user.uid) throw new HttpError(404, 'no such copy of yours');
  // Before anything of `input` is read: the answer is the same whatever it says.
  if (c.status === 'hidden') throw new HttpError(409, UNPATCHED.hidden);
  // Taken off sale by a seller who still has the book, so it stays on their
  // shelf. Never cancels an order: that takes 'gone' without this.
  const keep = input.status === 'gone' && input.keep === true;
  const patch = copyPatch(c.status, input.status, keep);
  if (!patch.ok) throw new HttpError(409, UNPATCHED[patch.why]);
  if (patch.how === 'cancel') {
    // Sold but not yet sent: the only change left is "the book is gone",
    // which cancels the order and takes the copy off the shelf.
    await copyGone(ctx, c);
    return { copy: publicCopy({ ...c, status: step('copy', 'reserved', 'gone') }) };
  }
  // Sold or withdrawn already. The order's page reads the price from here, so
  // it stays as it was sold.
  if (patch.how === 'nothing') return { copy: publicCopy(c) };
  /** @type {CopyEdit} */
  const f = copyFields(input, c);
  if ('price' in f && f.price && f.price > 0) await mustTakeOrders(env, user, f.price);
  if ('status' in input) {
    const wanted = listedStatus(input.status);
    if (!wanted) throw new HttpError(400, 'status is available or gone');
    f.status = wanted;
  }
  // Only these names are ever put in the SQL. The status is not one of them:
  // it is set by changeRow(), and one that stays 'available' is not set at all.
  const edits = COPY_EDITS.filter((k) => k in f);
  const keys = [...edits, ...('status' in f ? ['status'] : [])];
  if (!keys.length) return { copy: publicCopy(c) };
  // Only while still listed: an order placed since the read above keeps the
  // price and condition it was placed at.
  const at = nowIso();
  const sets = edits.map((k) => copyEdit(k));
  const statements = [
    f.status === 'gone'
      ? changeRow(env.DB, 'copy', { from: 'available', to: 'gone' },
        [...sets, 'updated_at = ?'], [...edits.map((k) => f[k]), at], 'id = ? AND ', [id])
      : env.DB.prepare('UPDATE copies SET ' + [...sets, 'updated_at = ?'].join(', ') + " WHERE id = ? AND status = 'available'")
        .bind(...edits.map((k) => f[k]), at, id),
  ];
  if (f.status === 'gone') {
    // Withdrawing a copy closes the open asks on it.
    statements.push(env.DB.prepare(DECLINED.sql(['updated_at = ?'], 'copy_id = ? AND ',
      " AND EXISTS (SELECT 1 FROM copies WHERE id = requests.copy_id AND status = 'gone')"
    )).bind(at, id), declinedNews(env, id, at));
  }
  let shelf;
  if (keep) {
    // Their shelf may have it under another record of the same book. The
    // price is only for them, and fills in the form if they list it again.
    if (!(await onShelf(env, user.uid, await recordsOf(env, c.book_id)))) {
      shelf = { id: c.book_id, p: c.price, at };
      statements.push(env.DB.prepare(
        "INSERT OR IGNORE INTO shelves (uid, book_id, price, added_at) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM copies WHERE id = ? AND status = 'gone')"
      ).bind(user.uid, shelf.id, shelf.p, shelf.at, id));
    }
  }
  await write(ctx, 'copy.update', 'copy:' + id, pick(c, keys), f, statements);
  const now = await env.DB.prepare('SELECT status FROM copies WHERE id = ?').bind(id).first('status');
  if (now === 'reserved') throw new HttpError(409, UNPATCHED.ordered);
  return { copy: publicCopy({ ...c, ...f }), shelf };
}

/**
 * Listing a copy means anyone may buy it on the spot, so the seller must be
 * reachable (a phone for the courier) and, for a priced copy paid through
 * the site, payable (an FPS ID).
 */
async function mustTakeOrders(env, seller, price) {
  if (!seller.phone) throw new HttpError(409, 'add a phone number to your profile first, so the courier can reach you');
  if (paymentsEnabled(env) && price > 0) {
    const payout = await env.DB.prepare('SELECT 1 FROM payout_accounts WHERE uid = ?').bind(seller.uid).first();
    if (!payout) throw new HttpError(409, 'add an FPS ID to your profile first, so you can be paid');
  }
}

/** A buyer needs somewhere for the book to go, and a phone SF can notify. */
async function mustReceive(env, buyer) {
  const point = await sfPointOf(env, buyer.uid);
  if (!buyer.phone && !point) throw new HttpError(409, 'add a phone number and an SF pickup point to your profile first');
  if (!buyer.phone) throw new HttpError(409, 'add a phone number to your profile first, so the courier can reach you');
  if (!point) throw new HttpError(409, 'add an SF pickup point to your profile first');
}

/**
 * The seller no longer has the book: the copy leaves the listing, its open
 * order is cancelled and anyone still asking is told no. Money already paid
 * is refunded. Refused once the book is on its way.
 */
async function copyGone(ctx, c) {
  const { env } = ctx;
  const sent = await env.DB.prepare("SELECT id FROM requests WHERE copy_id = ? AND status IN ('posted', 'received')")
    .bind(c.id).first();
  if (sent) throw new HttpError(409, 'this copy has already been sent');
  const orders = await env.DB.prepare("SELECT id, buyer_uid FROM requests WHERE copy_id = ? AND status = 'accepted'").bind(c.id).all();
  const at = nowIso();
  // Order matters: the payments look for the order while it is still open.
  await write(ctx, 'copy.gone', 'copy:' + c.id, { status: c.status }, { status: 'gone' }, [
    env.DB.prepare(REFUND_DUE.sql(['updated_at = ?'], '',
      " AND request_id IN (SELECT id FROM requests WHERE copy_id = ? AND status = 'accepted')"
    )).bind(at, c.id),
    env.DB.prepare(CANCELLED.sql(['updated_at = ?'], 'copy_id = ? AND ')).bind(at, c.id),
    env.DB.prepare(DECLINED.sql(['updated_at = ?'], 'copy_id = ? AND ')).bind(at, c.id),
    env.DB.prepare(WITHDRAWN.sql(['updated_at = ?'], 'id = ? AND ')).bind(at, c.id),
    news(env, 'buyer', at, "copy_id = ? AND status IN ('cancelled', 'declined') AND updated_at = ?", c.id, at),
  ]);
  for (const r of orders.results || []) tell(ctx, r.buyer_uid, 'cancelled', r.id);
  await refundOrders(env, (orders.results || []).map((r) => r.id));
}

/** Tells everyone whose ask for this copy was just declined. */
function declinedNews(env, copyId, at) {
  return news(env, 'buyer', at, "copy_id = ? AND status = 'declined' AND updated_at = ?", copyId, at);
}

/** An order for a priced copy that is not paid within this long lapses. */
const UNPAID_MINUTES = 30;

/**
 * Frees copies held by unpaid orders that have lapsed. Run lazily, when
 * someone looks at the book or tries to buy it, so no timer is needed. A
 * payment that lands after this is owed back (see markPaid).
 */
async function expireUnpaid(env, bookId) {
  if (!paymentsEnabled(env)) return;
  const cutoff = new Date(Date.now() - UNPAID_MINUTES * 60000).toISOString();
  const res = await env.DB.prepare(
    'SELECT r.id, r.copy_id FROM requests r JOIN copies c ON c.id = r.copy_id LEFT JOIN payments p ON p.request_id = r.id' +
    " WHERE r.book_id = ? AND r.status = 'accepted' AND c.status = 'reserved' AND c.price > 0 AND r.updated_at < ?" +
    " AND (p.id IS NULL OR p.status = 'pending')"
  ).bind(bookId, cutoff).all();
  const at = nowIso();
  const statements = [];
  for (const r of res.results || []) {
    statements.push(
      env.DB.prepare(CANCELLED.sql(['updated_at = ?'], 'id = ? AND ')).bind(at, r.id),
      env.DB.prepare(RELEASED.sql(['updated_at = ?'], 'id = ? AND ')).bind(at, r.copy_id),
      env.DB.prepare('INSERT INTO messages (id, request_id, sender_uid, body, created_at) VALUES (?, ?, ?, ?, ?)')
        .bind(newId(), r.id, 'system', '未在 ' + UNPAID_MINUTES + ' 分鐘內付款，訂單已自動取消。', at),
      env.DB.prepare('INSERT INTO revisions (uid, action, target, before, after, at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind('system', 'request.expire', 'request:' + r.id, '{"status":"accepted"}', '{"status":"cancelled"}', at),
      news(env, 'buyer', at, "id = ? AND status = 'cancelled' AND updated_at = ?", r.id, at)
    );
  }
  if (statements.length) await env.DB.batch(statements);
}

async function myCopies(ctx) {
  const res = await ctx.env.DB.prepare(
    'SELECT c.*, b.title_display AS title, b.authors, b.isbn FROM copies c LEFT JOIN books b ON b.id = c.book_id' +
    " WHERE c.uid = ? AND c.status <> 'gone' ORDER BY c.updated_at DESC LIMIT 500"
  ).bind(ctx.user.uid).all();
  return { copies: (res.results || []).map(publicCopy) };
}

/* ------------------------------------------------------------------ shelf */

/*
 * 我的書架, kept on the account once the reader signs in, so it follows them
 * across devices and counts toward "readers who hold this book". No
 * revisions and no daily write cap: it is the reader's own list, and every
 * tap on ＋ 我有 writes it.
 */
const SHELF_BODY_MAX = 512 * 1024;

function shelfId(id) {
  id = String(id || '');
  if (!id || id.length > 120) throw new HttpError(400, 'bad book id');
  return id;
}

function shelfPrice(p) {
  if (p === undefined || p === null || p === '') return null;
  const n = Number(p);
  if (!Number.isFinite(n) || n < 0 || n > MAX_PRICE) throw new HttpError(400, 'bad price');
  return n;
}

/** Whether they have the book, under any of its records, which are `ids`. */
async function onShelf(env, uid, ids) {
  return !!(await env.DB.prepare('SELECT 1 FROM shelves WHERE uid = ? AND book_id IN (' + holes(ids) + ')').bind(uid, ...ids).first());
}

/** Whether a book, whose records are `ids`, is still to be added to a shelf, and fits. */
async function roomOnShelf(env, uid, ids) {
  const [has, n] = await Promise.all([onShelf(env, uid, ids), shelfCount(env, uid)]);
  return !has && n < SHELF_MAX;
}

function activeOnly(user) {
  if (user.status !== 'active') throw new HttpError(403, 'this account is suspended');
}

async function getShelf(ctx) {
  const res = await ctx.env.DB.prepare('SELECT book_id, price, added_at FROM shelves WHERE uid = ?')
    .bind(ctx.user.uid).all();
  const items = {};
  for (const r of res.results || []) items[r.book_id] = { p: r.price, at: r.added_at };
  return { items };
}

/* Adds what this device has and the account lacks; returns the whole shelf. */
async function mergeShelf(ctx, input) {
  const { env, user } = ctx;
  activeOnly(user);
  const given = input && typeof input.items === 'object' && input.items ? input.items : {};
  const ids = Object.keys(given);
  const rows = ids.slice(0, SHELF_MAX).map((id) => {
    const e = given[id] || {};
    return [shelfId(id), shelfPrice(e.p), typeof e.at === 'string' ? e.at.slice(0, 40) : nowIso()];
  });
  const stmts = [];
  for (let i = 0; i < rows.length; i += 25) {
    const chunk = rows.slice(i, i + 25);
    stmts.push(env.DB.prepare(
      'INSERT OR IGNORE INTO shelves (uid, book_id, price, added_at) VALUES ' + chunk.map(() => '(?, ?, ?, ?)').join(', ')
    ).bind(...chunk.flatMap((r) => [user.uid, ...r])));
  }
  if (stmts.length) await env.DB.batch(stmts);
  const after = await getShelf(ctx);
  if (Object.keys(after.items).length > SHELF_MAX) {
    // Over the cap after this merge: keep the oldest SHELF_MAX.
    await env.DB.prepare(
      'DELETE FROM shelves WHERE uid = ? AND book_id NOT IN (SELECT book_id FROM shelves WHERE uid = ? ORDER BY added_at LIMIT ?)'
    ).bind(user.uid, user.uid, SHELF_MAX).run();
    return getShelf(ctx);
  }
  return after;
}

async function putShelf(ctx, id, input) {
  const { env, user } = ctx;
  activeOnly(user);
  const bookId = shelfId(id);
  const price = shelfPrice(input && input.p);
  const exists = await env.DB.prepare('SELECT 1 FROM shelves WHERE uid = ? AND book_id = ?').bind(user.uid, bookId).first();
  if (!exists) {
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM shelves WHERE uid = ?').bind(user.uid).first('n');
    if (n >= SHELF_MAX) throw new HttpError(400, 'shelf is full');
  }
  await env.DB.prepare(
    'INSERT INTO shelves (uid, book_id, price, added_at) VALUES (?, ?, ?, ?)' +
    ' ON CONFLICT (uid, book_id) DO UPDATE SET price = excluded.price'
  ).bind(user.uid, bookId, price, nowIso()).run();
  return { ok: true };
}

async function dropShelf(ctx, id) {
  activeOnly(ctx.user);
  await ctx.env.DB.prepare('DELETE FROM shelves WHERE uid = ? AND book_id = ?').bind(ctx.user.uid, shelfId(id)).run();
  return { ok: true };
}

/* ------------------------------------------------------------------ requests */

const LISTING_CHANGED = 'the seller has just changed this listing';

/**
 * Buying is direct: the order is placed and the copy reserved for the buyer
 * at once, with no answer needed from the seller. A priced copy paid through
 * the site must be paid within UNPAID_MINUTES or the order lapses.
 */
async function addRequest(ctx, input) {
  const { env, user } = ctx;
  const copyId = String(input.copy_id || '');
  let copy = await env.DB.prepare('SELECT * FROM copies WHERE id = ?').bind(copyId).first();
  if (!copy || !['available', 'reserved'].includes(copy.status)) throw new HttpError(404, 'that copy is not available');
  if (copy.uid === user.uid) throw new HttpError(400, 'that copy is yours');
  if (await blockedBetween(env, user.uid, copy.uid)) throw new HttpError(403, 'you cannot order from this member');
  await mustReceive(env, user);
  const open = await env.DB.prepare(
    "SELECT id FROM requests WHERE copy_id = ? AND buyer_uid = ? AND status IN ('accepted', 'posted')"
  ).bind(copy.id, user.uid).first();
  if (open) return { request: { id: open.id }, existing: true };
  if (copy.status === 'reserved') {
    await expireUnpaid(env, copy.book_id);
    copy = await env.DB.prepare('SELECT * FROM copies WHERE id = ?').bind(copyId).first();
  }
  if (copy.status !== 'available') throw new HttpError(409, 'someone has just bought this copy');
  // The page sends what the buyer was looking at. The seller may have edited
  // it since, and nobody should owe a price they did not see.
  const shown = publicCopy(copy);
  const seen = input.seen;
  if (seen && ['price', 'condition', 'note'].some((k) => seen[k] !== shown[k])) throw new HttpError(409, LISTING_CHANGED);
  const seller = await env.DB.prepare('SELECT * FROM users WHERE uid = ?').bind(copy.uid).first();
  if (!seller || seller.status !== 'active') throw new HttpError(404, 'that copy is not available');
  try {
    await mustTakeOrders(env, seller, copy.price);
  } catch (e) {
    throw new HttpError(409, 'this seller cannot take orders yet');
  }

  const message = String(input.message || '').trim();
  if (message.length > 2000) throw new HttpError(400, 'message is too long');
  mustBeCivil(message);
  const id = newId();
  const at = nowIso();
  // One batch, so two buyers pressing at once cannot both get the copy:
  // the order is only written while the copy is still available, and still
  // as it was read above.
  const statements = [
    env.DB.prepare(
      'INSERT INTO requests (id, copy_id, book_id, buyer_uid, seller_uid, status, created_at, updated_at)' +
      " SELECT ?, ?, ?, ?, ?, '" + start('order', 'accepted') + "', ?, ? WHERE EXISTS (SELECT 1 FROM copies WHERE id = ? AND status = 'available'" +
      ' AND price IS ? AND condition IS ? AND note IS ?)'
    ).bind(id, copy.id, copy.book_id, user.uid, copy.uid, at, at, copy.id, copy.price, copy.condition, copy.note),
    env.DB.prepare(RESERVED.sql(['updated_at = ?'], 'id = ? AND ', ' AND EXISTS (SELECT 1 FROM requests WHERE id = ?)')).bind(at, copy.id, id),
    // Requests left over from before buying went direct are closed.
    env.DB.prepare(DECLINED.sql(['updated_at = ?'], 'copy_id = ? AND id <> ? AND ', ' AND EXISTS (SELECT 1 FROM requests WHERE id = ?)')).bind(at, copy.id, id, id),
    declinedNews(env, copy.id, at),
  ];
  // An order to be paid for here is news to the seller once it is paid.
  const payFirst = paymentsEnabled(env) && copy.price > 0;
  if (!payFirst) statements.push(news(env, 'seller', at, 'id = ?', id));
  if (message) {
    statements.push(env.DB.prepare('INSERT INTO messages (id, request_id, sender_uid, body, created_at)' +
      ' SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM requests WHERE id = ?)')
      .bind(newId(), id, user.uid, message, at, id));
  }
  await write(ctx, 'request.add', 'request:' + id, null, { copy_id: copy.id }, statements);
  const made = await env.DB.prepare('SELECT id FROM requests WHERE id = ?').bind(id).first();
  if (!made) {
    const now = await env.DB.prepare('SELECT status FROM copies WHERE id = ?').bind(copy.id).first('status');
    throw new HttpError(409, now === 'available' ? LISTING_CHANGED : 'someone has just bought this copy');
  }
  if (!payFirst) tell(ctx, copy.uid, 'order', id);
  return { request: { id, copy_id: copy.id, book_id: copy.book_id, status: start('order', 'accepted'), created_at: at }, existing: false };
}

async function loadRequest(ctx, id) {
  const r = await ctx.env.DB.prepare('SELECT * FROM requests WHERE id = ?').bind(id).first();
  const uid = ctx.user.uid;
  if (!r || (r.buyer_uid !== uid && r.seller_uid !== uid && !isAdmin(ctx.user))) {
    throw new HttpError(404, 'no such request');
  }
  return r;
}

/** Who may do what to an order, and when, is ORDER_ACTIONS in states.js. */
async function moveRequest(ctx, id, name) {
  const action = orderAction(name);
  if (!action) throw new HttpError(404, 'not found');
  const { env, user } = ctx;
  const r = await loadRequest(ctx, id);
  const role = r.buyer_uid === user.uid ? 'buyer' : r.seller_uid === user.uid ? 'seller' : null;
  const move = orderMove(action, role, r.status);
  if (!move.ok) {
    if (move.why === 'role') throw new HttpError(403, 'only the ' + move.by + ' can do that');
    throw new HttpError(409, 'this request is ' + r.status);
  }
  if (move.action === 'gone') {
    const c = await env.DB.prepare('SELECT * FROM copies WHERE id = ?').bind(r.copy_id).first();
    await copyGone(ctx, c);
    return getRequest(ctx, id);
  }

  const at = nowIso();
  // The status guard in the WHERE makes each move happen once even if two
  // tabs press the button together; the copy update is guarded the same way.
  const statements = [
    changeRow(env.DB, 'order', move, ['updated_at = ?'], [at], 'id = ? AND ', [id]),
  ];
  const [payment, payHere] = await Promise.all([
    env.DB.prepare('SELECT * FROM payments WHERE request_id = ?').bind(id).first(),
    needsPayment(env, r),
  ]);
  let shelf;
  if (move.action === 'accept') {
    const copy = await env.DB.prepare('SELECT status, price FROM copies WHERE id = ?').bind(r.copy_id).first();
    if (!copy || copy.status !== 'available') throw new HttpError(409, 'that copy is no longer available');
    if (!user.phone) throw new HttpError(409, 'add a phone number to your profile first, so the courier can reach you');
    if (paymentsEnabled(env) && copy.price > 0) {
      const payout = await env.DB.prepare('SELECT 1 FROM payout_accounts WHERE uid = ?').bind(user.uid).first();
      if (!payout) throw new HttpError(409, 'add an FPS ID to your profile first, so you can be paid');
    }
    statements.push(
      env.DB.prepare(RESERVED.sql(['updated_at = ?'], 'id = ? AND ')).bind(at, r.copy_id),
      // One copy, one buyer: the others asking for it are told no.
      env.DB.prepare(DECLINED.sql(['updated_at = ?'], 'copy_id = ? AND id <> ? AND '))
        .bind(at, r.copy_id, id),
      declinedNews(env, r.copy_id, at)
    );
  } else if (move.action === 'cancel' && move.from === 'accepted') {
    statements.push(env.DB.prepare(RELEASED.sql(['updated_at = ?'], 'id = ? AND '))
      .bind(at, r.copy_id));
    // Paid already: the buyer is owed the money back. Not if the seller posted
    // the book at this very moment, and so the order was not cancelled after all.
    if (payment && payment.status === 'paid') {
      statements.push(env.DB.prepare(REFUND_DUE.sql(['updated_at = ?'], 'id = ? AND ',
        " AND EXISTS (SELECT 1 FROM requests WHERE id = ? AND status = 'cancelled')"
      )).bind(at, payment.id, id));
    }
  } else if (move.action === 'posted') {
    if (payHere && !(payment && payment.status === 'paid')) {
      throw new HttpError(409, 'waiting for the buyer to pay');
    }
  } else if (move.action === 'received') {
    if (payHere && !(payment && payment.status === 'paid')) {
      throw new HttpError(409, 'pay for the book first');
    }
    statements.push(env.DB.prepare(always('copy', 'gone', ['updated_at = ?'], 'id = ?')).bind(at, r.copy_id));
    if (payment && payment.status === 'paid') {
      statements.push(env.DB.prepare(PAYOUT_DUE.sql(['released_at = ?', 'updated_at = ?'], 'id = ? AND ')).bind(at, at, payment.id));
    }
    // The book is the buyer's now. No price: what they paid is not an asking price.
    const ids = await recordsOf(env, r.book_id);
    const [room, sold] = await Promise.all([roomOnShelf(env, user.uid, ids), soldBook(env, r, ids, at)]);
    if (room) {
      shelf = { id: r.book_id, p: null, at };
      statements.push(env.DB.prepare(
        "INSERT OR IGNORE INTO shelves (uid, book_id, price, added_at) SELECT ?, ?, NULL, ? WHERE EXISTS (SELECT 1 FROM requests WHERE id = ? AND status = 'received')"
      ).bind(user.uid, r.book_id, at, id));
    }
    statements.push(...sold);
  }
  // The seller never heard of an order that was not paid.
  const heard = role === 'seller' || move.action !== 'cancel' || move.from !== 'accepted' ||
    (payment && payment.status === 'paid') || !payHere;
  if (heard) {
    statements.push(news(env, role === 'seller' ? 'buyer' : 'seller', at, 'id = ? AND status = ? AND updated_at = ?', id, move.to, at));
  }
  await write(ctx, 'request.' + move.action, 'request:' + id, { status: move.from }, { status: move.to }, statements);
  // The book has arrived: pay the seller straight away when that is on.
  // A failure leaves it owed, with the reason, on the admin's list.
  if (move.action === 'received' && payment && payment.status === 'paid' && payoutsEnabled(env)) {
    await autoPayout(env, payment.id);
  }
  if (move.action === 'cancel') await refundOrders(env, [id]);
  if (move.action === 'posted') tell(ctx, r.buyer_uid, 'posted', id);
  else if (move.action === 'received') tell(ctx, r.seller_uid, 'received', id);
  else if (move.action === 'cancel' && move.from === 'accepted' && heard) {
    tell(ctx, role === 'seller' ? r.buyer_uid : r.seller_uid, 'cancelled', id);
  }
  return { ...(await getRequest(ctx, id)), shelf };
}

/** The seller says whether a sold book leaves their shelf, now and from now on. */
async function answerSoldBook(ctx, id, input) {
  const { env, user } = ctx;
  activeOnly(user);
  const r = await loadRequest(ctx, id);
  if (r.seller_uid !== user.uid) throw new HttpError(403, 'only the seller can do that');
  if (!['remove', 'keep'].includes(input.choice)) throw new HttpError(400, 'choice is remove or keep');
  const ids = await recordsOf(env, r.book_id);
  return { sold: await answerSold(env, user.uid, id, ids, input.choice, nowIso()), ids };
}

/**
 * One request with its messages. The buyer's mobile appears to the seller
 * once the request is accepted, for the courier form. The seller's, which is
 * also where they are paid, is never sent to the buyer. The buyer's 順豐自提點
 * is shown to the seller only while the order is open, which is when the
 * parcel has to be addressed.
 */
async function getRequest(ctx, id) {
  const { env, user } = ctx;
  const r = await loadRequest(ctx, id);
  const shared = ['accepted', 'posted', 'received'].includes(r.status);
  const open = ['accepted', 'posted'].includes(r.status);
  const isParty = r.buyer_uid === user.uid || r.seller_uid === user.uid;
  const [copy, book, buyer, seller, msgs, payment, sold, shipTo] = await Promise.all([
    env.DB.prepare('SELECT * FROM copies WHERE id = ?').bind(r.copy_id).first(),
    env.DB.prepare('SELECT id, title_display AS title, authors, isbn, cover FROM books WHERE id = ?').bind(r.book_id).first(),
    env.DB.prepare('SELECT * FROM people WHERE uid = ?').bind(r.buyer_uid).first(),
    env.DB.prepare('SELECT * FROM people WHERE uid = ?').bind(r.seller_uid).first(),
    env.DB.prepare('SELECT id, sender_uid, body, created_at FROM messages WHERE request_id = ? ORDER BY created_at LIMIT 500')
      .bind(id).all(),
    env.DB.prepare('SELECT * FROM payments WHERE request_id = ?').bind(id).first(),
    env.DB.prepare('SELECT ' + SOLD + ' AS sold FROM requests r WHERE r.id = ?2').bind(user.uid, id).first('sold'),
    open && isParty ? sfPointOf(env, r.buyer_uid) : undefined,
    seen(ctx, id),
  ]);
  if (book && !book.cover) book.cover = (await coversByBook(env, [book.id])).get(book.id) || '';
  const buyerPhone = shared && buyer && r.buyer_uid !== user.uid ? buyer.phone || '' : undefined;
  // An admin settling a dispute may need to reach either.
  const sellerPhone = shared && seller && !isParty ? seller.phone || '' : undefined;
  return {
    request: {
      ...r,
      role: r.buyer_uid === user.uid ? 'buyer' : r.seller_uid === user.uid ? 'seller' : 'admin',
      copy: copy ? publicCopy(copy) : null,
      book,
      buyer: { ...publicUser(buyer), phone: buyerPhone },
      seller: { ...publicUser(seller), phone: sellerPhone },
      ship_to: shipTo,
      sold: sold || undefined,
      messages: msgs.results || [],
      payment: publicPayment(payment, r.buyer_uid === user.uid ? 'buyer' : 'seller'),
      pay_online: paymentsEnabled(env) && !!copy && copy.price > 0,
    },
  };
}

async function myRequests(ctx) {
  const until = nowIso(); // see seenInList()
  const res = await ctx.env.DB.prepare(
    'SELECT r.*, b.title_display AS title, b.isbn, b.cover, ub.name AS buyer_name, us.name AS seller_name,' +
    ' EXISTS (SELECT 1 FROM order_news n WHERE n.uid = ?1 AND n.request_id = r.id) AS news, ' + SOLD + ' AS sold,' +
    ' (SELECT status FROM payments p WHERE p.request_id = r.id) AS payment,' +
    ' (SELECT body FROM messages m WHERE m.request_id = r.id ORDER BY created_at DESC LIMIT 1) AS last_message' +
    ' FROM requests r LEFT JOIN books b ON b.id = r.book_id' +
    ' LEFT JOIN users ub ON ub.uid = r.buyer_uid LEFT JOIN users us ON us.uid = r.seller_uid' +
    // A payout leaves updated_at alone, so an old order with news would be far down.
    ' WHERE r.buyer_uid = ?1 OR r.seller_uid = ?1 ORDER BY news DESC, r.updated_at DESC LIMIT 200'
  ).bind(ctx.user.uid).all();
  const rows = res.results || [];
  const bare = rows.filter((r) => r.title && !r.cover).map((r) => r.book_id);
  const covers = bare.length ? await coversByBook(ctx.env, bare) : new Map();
  return {
    requests: rows.map((r) => ({ ...r, news: !!r.news, cover: r.cover || covers.get(r.book_id) || '', role: r.buyer_uid === ctx.user.uid ? 'buyer' : 'seller' })),
    until,
    ...await otherNews(ctx),
  };
}

async function addMessage(ctx, id, input) {
  const r = await loadRequest(ctx, id);
  if (ctx.user.uid !== r.buyer_uid && ctx.user.uid !== r.seller_uid) throw new HttpError(403, 'not your conversation');
  const text = String(input.body || '').trim();
  if (!text) throw new HttpError(400, 'message is empty');
  if (text.length > 2000) throw new HttpError(400, 'message is too long');
  mustBeCivil(text);
  // An order under way still has to be settled between them.
  if (!['accepted', 'posted'].includes(r.status) && await blockedBetween(ctx.env, r.buyer_uid, r.seller_uid)) {
    throw new HttpError(403, 'you cannot write to this member');
  }
  const at = nowIso();
  const mid = newId();
  await write(ctx, 'message.add', 'request:' + id, null, null, [
    ctx.env.DB.prepare('INSERT INTO messages (id, request_id, sender_uid, body, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(mid, id, ctx.user.uid, text, at),
    ctx.env.DB.prepare('UPDATE requests SET updated_at = ? WHERE id = ?').bind(at, id),
  ]);
  tell(ctx, r.buyer_uid === ctx.user.uid ? r.seller_uid : r.buyer_uid, 'message', id);
  return { message: { id: mid, sender_uid: ctx.user.uid, body: text, created_at: at } };
}

/* ------------------------------------------------------------------ payments */

/** A priced copy, with Airwallex configured, is paid for through Jimbocho. */
async function needsPayment(env, r) {
  if (!paymentsEnabled(env)) return false;
  const copy = await env.DB.prepare('SELECT price FROM copies WHERE id = ?').bind(r.copy_id).first();
  return !!copy && copy.price > 0;
}

function feeFor(env, amount) {
  const pct = Math.min(Math.max(Number(env.PLATFORM_FEE_PERCENT) || 0, 0), 50);
  return Math.round(amount * pct) / 100;
}

function publicPayment(p, role) {
  if (!p) return null;
  const out = { status: p.status, amount: p.amount, currency: p.currency, paid_at: p.paid_at };
  // The seller sees what they will receive; the buyer what they paid.
  if (role !== 'buyer') { out.fee = p.fee; out.payout = Math.round((p.amount - p.fee) * 100) / 100; }
  return out;
}

/**
 * The buyer asks to pay: makes (or reuses) the payment row and its
 * Airwallex intent, and returns a fresh FPS QR valid for ten minutes.
 */
async function startPayment(ctx, id) {
  const { env, user } = ctx;
  if (!paymentsEnabled(env)) throw new HttpError(503, 'payments are not set up');
  const r = await loadRequest(ctx, id);
  if (r.buyer_uid !== user.uid) throw new HttpError(403, 'only the buyer can pay');
  if (r.status !== 'accepted') throw new HttpError(409, 'this request is ' + r.status);
  if (user.status !== 'active') throw new HttpError(403, 'this account is suspended');
  const copy = await env.DB.prepare('SELECT * FROM copies WHERE id = ?').bind(r.copy_id).first();
  if (!copy || !(copy.price > 0)) throw new HttpError(409, 'this copy has no price to pay');

  let p = await env.DB.prepare('SELECT * FROM payments WHERE request_id = ?').bind(id).first();
  if (p && p.status !== 'pending') return { payment: publicPayment(p, 'buyer') };
  const at = nowIso();
  if (!p) {
    p = {
      id: newId(), request_id: id, buyer_uid: r.buyer_uid, seller_uid: r.seller_uid,
      amount: Math.round(copy.price * 100) / 100, currency: 'HKD', status: start('payment', 'pending'),
    };
    p.fee = feeFor(env, p.amount);
    await write(ctx, 'payment.start', 'request:' + id, null, { payment: p.id, amount: p.amount }, [
      env.DB.prepare(
        'INSERT INTO payments (id, request_id, buyer_uid, seller_uid, amount, currency, fee, status, created_at, updated_at)' +
        " VALUES (?, ?, ?, ?, ?, 'HKD', ?, '" + start('payment', 'pending') + "', ?, ?) ON CONFLICT(request_id) DO NOTHING"
      ).bind(p.id, id, p.buyer_uid, p.seller_uid, p.amount, p.fee, at, at),
    ]);
    // Two taps at once: whichever row won is the one to use.
    p = await env.DB.prepare('SELECT * FROM payments WHERE request_id = ?').bind(id).first();
  }
  if (!p.intent_id) {
    const book = await env.DB.prepare('SELECT title_display AS title FROM books WHERE id = ?').bind(r.book_id).first();
    const intent = await createIntent(env, {
      requestId: p.id, amount: p.amount, orderId: p.id, description: book && book.title,
    });
    await env.DB.prepare('UPDATE payments SET intent_id = ?, updated_at = ? WHERE id = ? AND intent_id IS NULL')
      .bind(intent.id, nowIso(), p.id).run();
    p.intent_id = intent.id;
  }
  // A fresh QR restarts the clock, so the order does not lapse while the
  // buyer is scanning it.
  await env.DB.prepare("UPDATE requests SET updated_at = ? WHERE id = ? AND status = 'accepted'").bind(nowIso(), id).run();
  const qr = await fpsQr(env, p.intent_id, newId());
  if (qr.status === 'SUCCEEDED') {
    await markPaid(ctx, p, nowIso());
  }
  return { payment: publicPayment(p, 'buyer'), qrcode: qr.qrcode, expires_in: 600 };
}

/**
 * Polled by the buyer's page while the QR is up. The webhook normally gets
 * there first; this asks Airwallex directly in case it has not.
 */
async function paymentStatus(ctx, id) {
  const { env } = ctx;
  const r = await loadRequest(ctx, id);
  const role = r.buyer_uid === ctx.user.uid ? 'buyer' : 'seller';
  const p = await env.DB.prepare('SELECT * FROM payments WHERE request_id = ?').bind(id).first();
  if (!p) return { payment: null };
  if (p.status === 'pending' && p.intent_id && paymentsEnabled(env)) {
    const intent = await getIntent(env, p.intent_id);
    if (intent.status === 'SUCCEEDED' && sameAmount(intent, p)) {
      await markPaid(ctx, p, nowIso());
    }
  }
  return { payment: publicPayment(p, role) };
}

function sameAmount(intent, p) {
  return Math.abs(Number(intent.amount) - p.amount) < 0.005 && String(intent.currency || 'HKD').toUpperCase() === 'HKD';
}

async function markPaid(ctx, p, at) {
  const { env } = ctx;
  // A QR scanned after the request was cancelled still takes the money:
  // then it is owed straight back.
  const r = await env.DB.prepare('SELECT status, seller_uid FROM requests WHERE id = ?').bind(p.request_id).first();
  const landed = paymentLanded(r ? r.status : undefined);
  const { to, tells } = landed;
  p.status = to;
  await env.DB.batch([
    changeRow(env.DB, 'payment', landed, ['paid_at = ?', 'updated_at = ?'], [at, at], 'id = ? AND ', [p.id]),
    env.DB.prepare('UPDATE requests SET updated_at = ? WHERE id = ?').bind(at, p.request_id),
    env.DB.prepare('INSERT INTO revisions (uid, action, target, before, after, at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind('airwallex', 'payment.paid', 'request:' + p.request_id, '{"status":"pending"}', JSON.stringify({ status: to }), at),
    // Paid is news to the seller; paid too late, so owed back, to the buyer.
    paymentNews(env, tells, at, p.id, to, 'paid_at'),
  ]);
  if (to === 'paid' && r) tell(ctx, r.seller_uid, 'order', p.request_id);
  if (to === 'refund_due') await refundOrders(env, [p.request_id]);
}

/** Airwallex tells us a payment went through, or how a refund went. Signed; answered 200 even for
 *  events we ignore, so Airwallex does not keep retrying them. */
async function webhook(ctx) {
  const { env, request } = ctx;
  const raw = await request.text();
  if (!(await verifyWebhook(env, request.headers, raw))) throw new HttpError(401, 'bad signature');
  let event;
  try { event = JSON.parse(raw); } catch (e) { throw new HttpError(400, 'body is not JSON'); }
  if (/^refund\./.test(event.name)) {
    const refund = (event.data && event.data.object) || {};
    const p = await env.DB.prepare("SELECT * FROM payments WHERE intent_id = ? AND status IN ('refund_due', 'refunded')")
      .bind(String(refund.payment_intent_id || '')).first();
    // Events can come late or out of order, so ask how it stands now.
    if (p) await syncRefund(env, p);
    return { ok: true, unknown: !p || undefined };
  }
  if (event.name !== 'payment_intent.succeeded') return { ok: true, ignored: event.name };
  const intent = (event.data && event.data.object) || {};
  const p = await env.DB.prepare('SELECT * FROM payments WHERE intent_id = ? OR id = ?')
    .bind(String(intent.id || ''), String(intent.merchant_order_id || '')).first();
  if (!p) return { ok: true, unknown: true };
  if (p.status === 'pending' && sameAmount(intent, p)) await markPaid(ctx, p, nowIso());
  return { ok: true };
}

/**
 * What Jimbocho owes: sellers whose buyers confirmed receipt, buyers whose
 * paid request was cancelled, and paid books posted over 14 days ago that
 * the buyer never confirmed (the admin decides those).
 */
async function adminPayouts(ctx) {
  if (!isAdmin(ctx.user)) throw new HttpError(403, 'admins only');
  await catchUpRefunds(ctx.env);
  const res = await ctx.env.DB.prepare(
    'SELECT p.*, r.book_id, r.status AS request_status, r.updated_at AS request_updated, b.title_display AS title,' +
    ' us.name AS seller_name, us.email AS seller_email, ub.name AS buyer_name, ub.email AS buyer_email, ub.phone AS buyer_phone,' +
    ' pa.fps_id AS seller_fps, pa.name AS seller_account_name, pt.error AS auto_error, pt.at AS auto_at,' +
    ' ra.status AS refund_status, ra.error AS refund_error' +
    ' FROM payments p JOIN requests r ON r.id = p.request_id LEFT JOIN books b ON b.id = r.book_id' +
    ' LEFT JOIN payout_attempts pt ON pt.payment_id = p.id' +
    ' LEFT JOIN refund_attempts ra ON ra.payment_id = p.id' +
    ' LEFT JOIN users us ON us.uid = p.seller_uid LEFT JOIN users ub ON ub.uid = p.buyer_uid' +
    ' LEFT JOIN payout_accounts pa ON pa.uid = p.seller_uid' +
    ' WHERE ' + OWED + ' ORDER BY p.updated_at LIMIT 200'
  ).bind(staleAt()).all();
  return {
    auto: payoutsEnabled(ctx.env),
    auto_refund: refundsEnabled(ctx.env),
    payouts: (res.results || []).map((p) => ({
      ...p, payout: Math.round((p.amount - p.fee) * 100) / 100, overdue: p.status === 'paid',
    })),
  };
}

/** The admin made the transfer (or refund) and records it. */
/**
 * Pays what a payment owes the seller (amount less the fee) to their FPS
 * through an Airwallex transfer, and marks it paid out. Never throws: the
 * outcome is kept in payout_attempts, and a payment that could not be paid
 * stays payout_due for the admin.
 */
export async function autoPayout(env, paymentId, by) {
  const at = nowIso();
  const note = (transferId, status, error) => env.DB.prepare(
    'INSERT INTO payout_attempts (payment_id, transfer_id, status, error, at) VALUES (?, ?, ?, ?, ?)' +
    ' ON CONFLICT(payment_id) DO UPDATE SET transfer_id = excluded.transfer_id, status = excluded.status,' +
    ' error = excluded.error, at = excluded.at'
  ).bind(paymentId, transferId, status, error, at);
  try {
    const p = await env.DB.prepare('SELECT * FROM payments WHERE id = ?').bind(paymentId).first();
    if (!p || p.status !== 'payout_due') return { ok: false, error: 'not owed' };
    const pa = await env.DB.prepare('SELECT fps_id, name FROM payout_accounts WHERE uid = ?').bind(p.seller_uid).first();
    if (!pa) throw new PayError('the seller has no FPS ID', 409);
    const amount = Math.round((p.amount - (p.fee || 0)) * 100) / 100;
    if (amount <= 0) throw new PayError('nothing to pay after the fee', 409);
    const t = await createFpsTransfer(env, {
      requestId: 'payout-' + p.id,
      amount,
      fpsId: pa.fps_id,
      name: pa.name,
      reference: STATEMENT_NAME + ' ' + p.request_id,
    });
    await env.DB.batch([
      env.DB.prepare(PAID_OUT.sql(['settled_at = ?', 'settled_ref = ?', 'updated_at = ?'], 'id = ? AND '))
        .bind(at, 'airwallex:' + (t.id || ''), at, p.id),
      paymentNews(env, 'seller', at, p.id, 'paid_out', 'settled_at', by),
      note(t.id || null, t.status || null, null),
    ]);
    return { ok: true, transfer: t.id, status: t.status };
  } catch (err) {
    const msg = String((err && err.message) || err).slice(0, 300);
    console.error('auto payout', paymentId, msg);
    await note(null, 'error', msg).run().catch(() => {});
    return { ok: false, error: msg };
  }
}

async function retryPayout(ctx, id) {
  if (!isAdmin(ctx.user)) throw new HttpError(403, 'admins only');
  const p = await ctx.env.DB.prepare('SELECT status FROM payments WHERE id = ?').bind(id).first();
  const refund = p && p.status === 'refund_due';
  if (refund && !refundsEnabled(ctx.env)) throw new HttpError(503, 'automatic refunds are off');
  if (!refund && !payoutsEnabled(ctx.env)) throw new HttpError(503, 'automatic payouts are off');
  const out = await (refund ? autoRefund : autoPayout)(ctx.env, id, ctx.user.uid);
  if (!out.ok) throw new HttpError(502, out.error);
  return out;
}

async function settlePayment(ctx, id, input) {
  if (!isAdmin(ctx.user)) throw new HttpError(403, 'admins only');
  const { env } = ctx;
  const p = await env.DB.prepare('SELECT * FROM payments WHERE id = ?').bind(id).first();
  if (!p) throw new HttpError(404, 'no such payment');
  const done = decision(SETTLEMENTS, String(input.done || ''));
  if (!done) throw new HttpError(400, 'done is paid_out or refunded');
  const settled = decide(SETTLEMENTS, done, p.status);
  if (!settled) throw new HttpError(409, 'this payment is ' + p.status);
  // Airwallex may be refunding it already: then there is nothing to do by hand.
  if (p.status === 'refund_due' && p.intent_id && paymentsEnabled(env)) {
    const { outcome } = await syncRefund(env, p, ctx.user.uid).catch((err) => {
      // A key that may not even look at refunds has not made one either.
      if (err.refused) return { outcome: null };
      throw err;
    });
    if (outcome && outcome.ok) {
      if (['ACCEPTED', 'SETTLED'].includes(outcome.status)) return { ok: true };
      throw new HttpError(409, 'Airwallex is already refunding this payment');
    }
  }
  const ref = String(input.ref || '').trim().slice(0, 200);
  const at = nowIso();
  await write(ctx, 'payment.' + settled.to, 'payment:' + id, { status: settled.from }, { status: settled.to, ref }, [
    changeRow(env.DB, 'payment', settled, ['settled_at = ?', 'settled_ref = ?', 'updated_at = ?'], [at, ref, at], 'id = ? AND ', [id]),
    paymentNews(env, settled.to === 'paid_out' ? 'seller' : 'buyer', at, id, settled.to, 'settled_at', ctx.user.uid),
  ]);
  return { ok: true };
}

/* ------------------------------------------------------------------ admin */

/**
 * Hide a community book, a list of them, a copy, or a whole account and everything it
 * listed. Hiding, not deleting: the revisions trail keeps what was there,
 * and a wrong call can be put back by hand.
 */
async function adminHide(ctx, input) {
  if (!isAdmin(ctx.user)) throw new HttpError(403, 'admins only');
  const { env } = ctx;
  const kind = String(input.kind || '');
  const id = String(input.id || '');
  const at = nowIso();
  if (kind === 'copy') {
    await write(ctx, 'admin.hide', 'copy:' + id, null, null, [
      env.DB.prepare(always('copy', 'hidden', ['updated_at = ?'], 'id = ?')).bind(at, id),
    ]);
  } else if (kind === 'book') {
    if (!id.startsWith(COMMUNITY + ':')) throw new HttpError(400, 'only community records can be hidden here');
    await write(ctx, 'admin.hide', 'book:' + id, null, null, await hideBooks(env, [id]));
  } else if (kind === 'list') {
    const ids = await listed(env, id);
    if (!ids.length) throw new HttpError(404, 'no such list');
    await write(ctx, 'admin.hide', 'list:' + id, null, null, [...await hideBooks(env, ids), ...hideList(env, id)]);
  } else if (kind === 'user') {
    await write(ctx, 'admin.suspend', 'user:' + id, null, null, [
      env.DB.prepare(unguarded('account', 'active', 'suspended', ['updated_at = ?'], 'uid = ?')).bind(at, id),
      env.DB.prepare(SUSPENDED.sql(['updated_at = ?'], 'uid = ? AND ')).bind(at, id),
      ...coversOf(env, id),
    ]);
  } else {
    throw new HttpError(400, 'kind is copy, book, list or user');
  }
  return { ok: true };
}

/** The review list: the latest writes, newest first. */
async function adminRecent(ctx) {
  if (!isAdmin(ctx.user)) throw new HttpError(403, 'admins only');
  const res = await ctx.env.DB.prepare(
    "SELECT r.seq, r.uid, u.name, u.username, r.action, r.target, r.after, r.at," +
    " CASE r.action WHEN 'book.correct' THEN r.before END AS before," +
    // A publisher's covers, and those with a list, come by the hundred: the latest speaks for its day.
    " CASE WHEN r.action IN ('cover.page', 'cover.list') THEN (SELECT COUNT(*) FROM revisions x WHERE x.uid = r.uid AND x.action = r.action AND substr(x.at, 1, 10) = substr(r.at, 1, 10))" +
    // A list comes 25 books at a time.
    " WHEN r.action = 'book.list' THEN (SELECT SUM(json_extract(x.after, '$.n')) FROM revisions x WHERE x.target = r.target AND x.action = r.action) END AS n," +
    " CASE WHEN r.action IN ('cover.add', 'cover.page', 'cover.list') THEN EXISTS (SELECT 1 FROM covers c WHERE c.id = json_extract(r.after, '$.cover') AND c.small <> '') END AS there" +
    ' FROM revisions r LEFT JOIN people u ON u.uid = r.uid' +
    " WHERE r.action IN ('book.add', 'book.correct', 'book.fill', 'copy.add', 'user.update', 'user.username', 'user.avatar', 'publisher.update', 'author.update', 'cover.add')" +
    " OR r.seq IN (SELECT MAX(seq) FROM revisions WHERE action IN ('cover.page', 'cover.list') GROUP BY uid, action, substr(at, 1, 10))" +
    " OR r.seq IN (SELECT MAX(seq) FROM revisions WHERE action = 'book.list' GROUP BY target) ORDER BY r.seq DESC LIMIT 200"
  ).all();
  return { recent: res.results || [] };
}
