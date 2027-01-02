/**
 * Notifications to the iPhone app, sent straight to Apple (APNs): an order,
 * its progress, and a message in it; and to the shop's admins, a member who has
 * used up the day's photos. Only to phones whose owner turned them on.
 *
 * Off until the Worker has these secrets:
 *   APNS_KEY      the text of the .p8 file of a key for Apple Push Notifications
 *   APNS_KEY_ID   its ten characters
 *   APNS_TEAM_ID  the Apple team's ten characters
 *
 * A notification shows on a locked screen and passes through Apple, so it
 * names the book, and never says what a message says.
 *
 * Docs: https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns
 */
const APNS = 'https://api.push.apple.com/3/device/';
const TOPIC = 'store.justbooks.app';

/** Phones one member may have; the one unused longest makes way. */
const DEVICES = 10;

class PushError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function pushEnabled(env) {
  return !!(env.APNS_KEY && env.APNS_KEY_ID && env.APNS_TEAM_ID);
}

/* ---------------------------------------------------------------- phones */

function tokenOf(input) {
  const token = String(input.token || '').toLowerCase();
  if (!/^[0-9a-f]{64,200}$/.test(token)) throw new PushError(400, 'not a device token');
  return token;
}

/** A phone belongs to whoever signed in on it last. */
export async function addDevice(ctx, input) {
  const { env, user } = ctx;
  const token = tokenOf(input);
  await env.DB.batch([
    env.DB.prepare('INSERT INTO devices (token, uid, updated_at) VALUES (?1, ?2, ?3)' +
      ' ON CONFLICT(token) DO UPDATE SET uid = ?2, updated_at = ?3').bind(token, user.uid, new Date().toISOString()),
    env.DB.prepare('DELETE FROM devices WHERE uid = ?1 AND token NOT IN' +
      ' (SELECT token FROM devices WHERE uid = ?1 ORDER BY updated_at DESC LIMIT ' + DEVICES + ')').bind(user.uid),
  ]);
  return { ok: true };
}

export async function dropDevice(ctx, input) {
  await ctx.env.DB.prepare('DELETE FROM devices WHERE token = ? AND uid = ?').bind(tokenOf(input), ctx.user.uid).run();
  return { ok: true };
}

/* ---------------------------------------------------------------- Apple */

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const part = (value) => b64url(new TextEncoder().encode(JSON.stringify(value)));

/* Apple refuses a token over an hour old, and a new one more than every
 * twenty minutes. One per isolate. */
let cached = null;

async function appleToken(env) {
  const now = Math.floor(Date.now() / 1000);
  if (cached && cached.key === env.APNS_KEY_ID && now - cached.at < 45 * 60) return cached.token;
  const der = Uint8Array.from(atob(env.APNS_KEY.replace(/-----[^-]+-----|\s+/g, '')), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const head = part({ alg: 'ES256', kid: env.APNS_KEY_ID }) + '.' + part({ iss: env.APNS_TEAM_ID, iat: now });
  const signed = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(head));
  cached = { key: env.APNS_KEY_ID, at: now, token: head + '.' + b64url(signed) };
  return cached.token;
}

async function send(env, device, notice) {
  const res = await (env.__pushFetch || fetch)(APNS + device, {
    method: 'POST',
    headers: {
      authorization: 'bearer ' + await appleToken(env),
      'apns-topic': TOPIC,
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'apns-expiration': String(Math.floor(Date.now() / 1000) + 3 * 86400),
      // Said twice, such as by Airwallex and the buyer's own page: shown once.
      'apns-collapse-id': notice.id,
    },
    body: JSON.stringify({
      aps: { alert: { title: notice.title, body: notice.body }, sound: 'default', 'thread-id': notice.path },
      path: notice.path,
    }),
  });
  if (res.ok) return;
  let reason = '';
  try { reason = (await res.json()).reason || ''; } catch (err) { /* no body */ }
  // The app was removed from the phone, or the token was made up.
  if (res.status === 410 || reason === 'BadDeviceToken') {
    await env.DB.prepare('DELETE FROM devices WHERE token = ?').bind(device).run();
  } else {
    console.error('push', res.status, reason);
  }
}

/* ---------------------------------------------------------------- what is said */

const SAYS = {
  order: (book) => ['有人選了你的書', book + '。請寄到對方的順豐自提點。'],
  posted: (book) => ['書已寄出', book + '。收到後，請在 app 按「確認收到」。'],
  received: (book) => ['對方已收到書', book],
  cancelled: (book) => ['交易已取消', book],
  message: (book, from) => [from + ' 傳來訊息', book],
};

/**
 * Sends a notice to a member's phones. `make` returns { id, title, body, path },
 * and is only called if they have any. Never fails the request that caused it,
 * and does not hold it up.
 */
export function notify(ctx, uid, make) {
  const { env } = ctx;
  if (!uid || !pushEnabled(env)) return;
  const work = (async () => {
    const found = await env.DB.prepare('SELECT token FROM devices WHERE uid = ?').bind(uid).all();
    const devices = (found.results || []).map((d) => d.token);
    if (!devices.length) return;
    const notice = await make();
    await Promise.all(devices.map((d) => send(env, d, notice).catch((err) => console.error('push', String(err && err.message)))));
  })().catch((err) => console.error('push', String(err && err.message)));
  if (ctx.later) ctx.later(work);
}

/** Tells a member about one of their orders. */
export function tell(ctx, uid, kind, requestId) {
  notify(ctx, uid, async () => {
    const r = await ctx.env.DB.prepare(
      'SELECT b.title_display AS title FROM requests r LEFT JOIN books b ON b.id = r.book_id WHERE r.id = ?'
    ).bind(requestId).first();
    const [title, body] = SAYS[kind]('《' + String((r && r.title) || '書').slice(0, 80) + '》', ctx.user ? ctx.user.name : '');
    return { id: kind + ':' + requestId, title, body, path: '/#/request/' + encodeURIComponent(requestId) };
  });
}
