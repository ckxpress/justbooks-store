/**
 * A member who has used up the day's photos (recognize.js): the shop's admins
 * are told at once, and one press on 管理 gives that member as many again.
 *
 * `photo_caps` has a row for each such member and day: how many photos were
 * added to their cap, and since when they wait, '' once an admin has added
 * some. If they use those up too, they wait again. The day ends at 00:00 UTC,
 * 8 in the morning in Hong Kong, and what waited then is gone.
 */
import { DAILY_PHOTOS } from './recognize.js';
import { FROM, letter, SITE } from './letter.js';
import { notify } from './push.js';

class CapError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const now = () => new Date().toISOString();
const today = () => now().slice(0, 10);

/** Photos added to this member's cap today. */
export async function addedToday(env, uid) {
  return await env.DB.prepare('SELECT extra FROM photo_caps WHERE uid = ? AND day = ?').bind(uid, today()).first('extra') || 0;
}

/** This member has used all of today's, `extra` added ones included. Tells the
 * admins once for each time the cap is reached. */
export async function capReached(ctx, extra) {
  const { env, user } = ctx;
  // Not if an admin has added some since `extra` was read.
  const fresh = await env.DB.prepare(
    "INSERT INTO photo_caps (uid, day, extra, reached_at) VALUES (?, ?, 0, ?)" +
    " ON CONFLICT (uid, day) DO UPDATE SET reached_at = excluded.reached_at WHERE reached_at = '' AND extra = ?"
  ).bind(user.uid, today(), now(), extra).run();
  if (!fresh.meta.changes) return;
  const used = DAILY_PHOTOS + extra;
  const admins = String(env.ADMIN_UIDS || '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const uid of admins) {
    notify(ctx, uid, async () => ({
      id: ('photos:' + user.uid).slice(0, 64), // the most Apple takes
      title: user.name + ' 今天的照片已用完',
      body: '已辨認 ' + used + ' 張。按這裏可以再加 ' + DAILY_PHOTOS + ' 張。',
      path: '/#/admin',
    }));
  }
  mail(ctx, admins, used);
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** With who they are, which goes by email only: the iPhone notice passes
 * through Apple and shows on a locked screen (site/privacy.html). */
export function capMail({ name, username, email }, used) {
  const who = (username ? '@' + username + ' · ' : '') + email;
  const says = name.replace(/\s+/g, ' ') + ' 今天已用完 ' + used + ' 張照片的辨認次數。';
  const more = '想讓這位書友今天繼續，請在「管理」按「再加 ' + DAILY_PHOTOS + ' 張」。不處理的話，早上 8 時會自動重設。';
  const href = SITE + '#/admin';
  return {
    subject: says.slice(0, -1),
    text: says + '\n' + who + '\n\n' + more + '\n\n' + href + '\n',
    ...letter('<p style="margin:0 0 8px">' + esc(says) + '<br>' + esc(who) + '</p><p style="margin:0 0 20px">' + more + '</p>' +
      '<p style="margin:0"><a href="' + href + '" style="display:inline-block;padding:10px 20px;border-radius:8px;background:#50E3C2;color:#131313;font-weight:bold;text-decoration:none">前往管理</a></p>'),
  };
}

/** Never fails or holds up the photo. */
function mail(ctx, admins, used) {
  const { env, user } = ctx;
  if (!env.EMAIL) return;
  const work = (async () => {
    for (const uid of admins) {
      try {
        const to = await env.DB.prepare("SELECT email FROM users WHERE uid = ? AND status = 'active'").bind(uid).first('email');
        if (to) await env.EMAIL.send({ to, from: FROM, ...capMail(user, used) });
      } catch (err) {
        console.error('cap email', (err && err.code) || (err && err.message) || err); // never the address
      }
    }
  })();
  if (ctx.later) ctx.later(work);
}

/** GET /api/admin/photos: who waits, longest first. */
export async function waitingCaps({ env }) {
  const res = await env.DB.prepare(
    'SELECT c.uid, c.extra, c.reached_at, p.name, p.username, p.email, p.status FROM photo_caps c JOIN people p ON p.uid = c.uid' +
    " WHERE c.reached_at <> '' AND c.day = ? ORDER BY c.reached_at LIMIT 100"
  ).bind(today()).all();
  return {
    more: DAILY_PHOTOS,
    members: (res.results || []).map(({ extra, ...m }) => ({ ...m, used: DAILY_PHOTOS + extra })),
  };
}

/** POST /api/admin/photos/<uid>: as many again for today. */
export async function raiseCap(ctx, write, uid) {
  const { env } = ctx;
  const day = today();
  const waits = await env.DB.prepare("SELECT extra, reached_at FROM photo_caps WHERE uid = ? AND day = ? AND reached_at <> ''").bind(uid, day).first();
  if (!waits) throw new CapError(409, 'this cap was already dealt with');
  const extra = waits.extra + DAILY_PHOTOS;
  await write(ctx, 'photos.raise', 'user:' + uid, { extra: waits.extra }, { extra }, [
    // Only from what was read: two admins at once add one lot, not two.
    env.DB.prepare("UPDATE photo_caps SET extra = ?, reached_at = '' WHERE uid = ? AND day = ? AND reached_at = ?").bind(extra, uid, day, waits.reached_at),
  ]);
  return waitingCaps(ctx);
}
