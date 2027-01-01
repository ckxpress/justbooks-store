/**
 * A member changes the email they sign in with, and keeps everything else:
 * the account is the Firebase uid, and only the address on it changes, in
 * Firebase and in `users`.
 *
 * What proves the new address is a 6-digit code sent to it (signin.js). The
 * old one is not asked for anything, since having lost it is a common reason
 * to change; it is told afterwards, so that nobody is moved off their account
 * without hearing of it, and `revisions` keeps it for putting things right.
 */
import { FROM, letter } from './letter.js';
import { adminCall, CODE_TRIES, oobCode, sendCode, triedCode } from './signin.js';

class RefusedError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function mayChange(user) {
  // Someone suspended should not be able to shake off the address we know.
  if (user.status !== 'active') throw new RefusedError(403, 'this account is suspended');
}

async function mustBeFree(env, uid, email) {
  const other = await env.DB.prepare('SELECT 1 AS yes FROM users WHERE email = ? COLLATE NOCASE AND uid <> ?').bind(email, uid).first();
  if (other) throw new RefusedError(409, 'this email has an account');
}

/** POST /api/me/email: sends the code. `email` is well-formed. */
export async function askEmailChange({ env, user }, email) {
  mayChange(user);
  if (email.toLowerCase() === String(user.email || '').toLowerCase()) throw new RefusedError(409, 'this is already your email');
  await mustBeFree(env, user.uid, email);
  const out = await sendCode(env, email, user.uid);
  // There is no other way to prove the address: Firebase's link only signs in.
  if (!out.sent) throw new RefusedError(503, 'could not send a code just now');
  return out;
}

/** The new address on the Firebase user. Safe to do twice. */
async function moveSignIn(env, uid, email) {
  const found = await adminCall(env, 'lookup', { email: [email] });
  for (const { localId } of found.users || []) {
    if (localId === uid) continue;
    // Whoever holds this address once signed in without an invite. Firebase
    // has a user for them, but there is no member: it makes way.
    const member = await env.DB.prepare("SELECT 1 AS yes FROM users WHERE uid = ? AND status <> 'deleted'").bind(localId).first();
    if (member) throw new RefusedError(409, 'this email has an account');
    await adminCall(env, 'delete', { localId });
  }
  await adminCall(env, 'update', { localId: uid, email, emailVerified: true });
}

/**
 * POST /api/me/email/code: the code typed back. Firebase ends every sign-in
 * of a user whose address changes, so the answer holds a one-time `oobCode`
 * for this page to sign in again with; '' if Firebase gave none, and then the
 * member signs in by hand.
 */
export async function changeEmail(ctx, id, code) {
  const { env, user } = ctx;
  mayChange(user);
  const row = await triedCode(env, id, code, user.uid);
  if (!row || (row.wrong && row.tries >= CODE_TRIES)) throw new RefusedError(410, 'this code has expired');
  if (row.wrong) throw new RefusedError(403, 'wrong code: ' + (CODE_TRIES - row.tries) + ' left');
  const { email } = row;
  await mustBeFree(env, user.uid, email);

  // Firebase first, as it is the step that can be refused. If the next one
  // fails the code is not spent, and trying again finishes the job.
  try {
    await moveSignIn(env, user.uid, email);
  } catch (err) {
    if (err instanceof RefusedError) throw err;
    console.error('change email', (err && err.message) || err);
    throw new RefusedError(502, 'could not change the email just now');
  }
  const at = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET email = ?, updated_at = ? WHERE uid = ?').bind(email, at, user.uid),
    env.DB.prepare('UPDATE signin_codes SET used_at = ? WHERE id_hash = ?').bind(at, row.id_hash),
    env.DB.prepare("INSERT INTO revisions (uid, action, target, before, after, at) VALUES (?, 'user.email', ?, ?, ?, ?)")
      .bind(user.uid, 'user:' + user.uid, JSON.stringify({ email: user.email }), JSON.stringify({ email }), at),
  ]);

  if (user.email) {
    const told = env.EMAIL.send({ to: user.email, from: FROM, ...notice() })
      .catch((err) => console.error('changed email notice', (err && err.code) || (err && err.message) || err)); // never the address
    if (ctx.later) ctx.later(told);
    else await told;
  }
  const oob = await oobCode(env, email).catch((err) => {
    console.error('change email', (err && err.message) || err);
    return '';
  });
  return { email, oobCode: oob };
}

/** To the old address. Not the new one in it: someone else may read this. */
function notice() {
  const what = '你的義守書店帳戶已改用另一個電郵地址登入，這個地址不能再登入該帳戶。';
  const help = '如果不是你更改的，請立即回覆這封電郵，我們會協助你取回帳戶。';
  return {
    subject: '你的義守書店登入電郵已更改',
    text: what + '\n\n' + help + '\n',
    ...letter('<p style="margin:0 0 20px">' + what + '</p><p style="margin:0">' + help + '</p>'),
  };
}
