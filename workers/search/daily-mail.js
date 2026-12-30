/**
 * The daily email, at 8 in the morning in Hong Kong (the cron trigger in
 * wrangler.toml): what waits for this member to do in their orders, and for an
 * admin what waits on 管理. Nobody with nothing to do gets one.
 *
 * Sent by Cloudflare Email Service through the EMAIL binding, which works once
 * justbooks.store is onboarded there (docs/marketplace.md). Until then every
 * send is refused, and the run fails with the reason in the Worker's logs.
 *
 * It passes through mail servers and shows on locked screens, so it names the
 * book and what to do, and nothing about the other person.
 */
import { adminItems } from './admin-items.js';
import { paymentsEnabled } from './pay.js';

const SITE = 'https://justbooks.store/';
const FROM = { email: 'staff@justbooks.store', name: '義守書店店員' };

const TO_DO = {
  asked: '有人想要這本書，請回覆',
  accepted: '請寄出，然後按「已寄出」',
  posted: '收到書後，請按「已收到」',
};
const ADMIN = { reports: '舉報', lists: '書友的書單', claims: '出版社及作者申請', payouts: '待轉賬／退款' };

/* Refused for a reason every other email would meet too. */
const HOPELESS = /^E_(SENDER_|DAILY_LIMIT|RATE_LIMIT)/;

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** Map of uid → the open orders whose next step is theirs, oldest first. An
 * order not paid yet is nobody's: it lapses within the hour. */
async function ordersToDo(env) {
  const res = await env.DB.prepare(
    "SELECT r.id, r.status, CASE r.status WHEN 'posted' THEN r.buyer_uid ELSE r.seller_uid END AS uid, b.title_display AS title" +
    ' FROM requests r LEFT JOIN books b ON b.id = r.book_id LEFT JOIN copies c ON c.id = r.copy_id' +
    ' LEFT JOIN payments p ON p.request_id = r.id' +
    " WHERE r.status IN ('asked', 'posted') OR (r.status = 'accepted' AND (? = 0 OR COALESCE(c.price, 0) <= 0 OR p.status = 'paid'))" +
    ' ORDER BY r.updated_at'
  ).bind(paymentsEnabled(env) ? 1 : 0).all();
  const byUid = new Map();
  for (const r of res.results || []) byUid.set(r.uid, [...(byUid.get(r.uid) || []), r]);
  return byUid;
}

/** The email itself. `admin` is what adminItems() answers, or null. */
export function compose(orders, admin) {
  const waits = Object.keys(ADMIN).filter((kind) => admin && admin[kind] && admin[kind].open);
  const n = orders.length + waits.reduce((sum, kind) => sum + admin[kind].open, 0);
  const parts = [];
  if (orders.length) {
    parts.push({ title: '交易', rows: orders.map((r) => ({
      name: '《' + (r.title || '書') + '》', says: TO_DO[r.status], href: SITE + '#/request/' + encodeURIComponent(r.id),
    })) });
  }
  if (waits.length) {
    parts.push({ title: '管理', rows: waits.map((kind) => ({
      name: ADMIN[kind], says: admin[kind].open + ' 項待處理', href: SITE + '#/admin',
    })) });
  }
  const why = '有待辦事項時，義守書店會在每天早上 8 時寄出這封電郵。處理好後便不會再收到。';
  return {
    subject: '你有 ' + n + ' 項待辦事項',
    text: parts.map((p) => p.title + '\n\n' + p.rows.map((r) => r.name + '：' + r.says + '\n' + r.href).join('\n\n')).join('\n\n\n') + '\n\n\n' + why + '\n',
    html: '<!doctype html><html lang="zh-Hant-HK"><meta charset="utf-8"><body style="margin:0;padding:24px;font:16px/1.6 sans-serif">' +
      '<div style="max-width:560px;margin:0 auto">' + parts.map((p) => '<h2 style="font-size:18px;margin:0 0 8px">' + p.title + '</h2>' +
        p.rows.map((r) => '<p style="margin:0 0 16px"><a href="' + esc(r.href) + '" style="color:inherit;font-weight:bold">' + esc(r.name) + '</a><br>' + esc(r.says) + '</p>').join('')).join('') +
      '<p style="margin:24px 0 0;font-size:13px;opacity:.7">' + why + '</p></div></body></html>',
  };
}

/** Sends today's emails. `at` is when the trigger was due. */
export async function sendDaily(env, at) {
  const day = new Date(at + 8 * 3600000).toISOString().slice(0, 10); // in Hong Kong
  const orders = await ordersToDo(env);
  const admins = String(env.ADMIN_UIDS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const items = admins.length ? await adminItems(env) : null;
  const busy = items && Object.values(items).some((item) => item.open);
  const failed = [];
  let sent = 0;
  for (const uid of new Set([...orders.keys(), ...(busy ? admins : [])])) {
    const to = await env.DB.prepare("SELECT email FROM users WHERE uid = ? AND status = 'active'").bind(uid).first('email');
    if (!to) continue;
    // Written down first: a trigger can fire twice, and an email cannot be taken back.
    const mine = await env.DB.prepare('INSERT INTO daily_mail (uid, day) VALUES (?, ?)' +
      ' ON CONFLICT(uid) DO UPDATE SET day = excluded.day WHERE day <> excluded.day').bind(uid, day).run();
    if (!mine.meta.changes) continue;
    try {
      await env.EMAIL.send({ to, from: FROM, ...compose(orders.get(uid) || [], admins.includes(uid) ? items : null) });
      sent++;
    } catch (err) {
      await env.DB.prepare('DELETE FROM daily_mail WHERE uid = ?').bind(uid).run();
      const why = String((err && err.code) || (err && err.message) || err);
      failed.push(uid + ' ' + why); // never the address
      if (HOPELESS.test(why)) break;
    }
  }
  console.log('daily mail', day, sent + ' sent');
  // Thrown so that the run shows as failed in Cloudflare.
  if (failed.length) throw new Error('daily mail not sent: ' + failed.join('; '));
  return sent;
}
