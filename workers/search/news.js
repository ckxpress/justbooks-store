// @ts-check
/**
 * The dot on the site: an order's status changed, and not by the member's own
 * doing. One row in `order_news` for each such order until they open it or see
 * it in the list on the 交易 tab.
 *
 * Messages are not news here, only changes of status. Unlike push.js this is
 * written in the same batch as the change itself, so neither is there without
 * the other.
 */

import { adminNews } from './admin-items.js';
import { listNews } from './lists.js';
import { claimNews } from './page-admin.js';

const SIDES = { buyer: 'buyer_uid', seller: 'seller_uid' };

/**
 * A statement telling one side of the orders matching `where`. Put it after
 * the change in the batch and have `where` name the state and time that the
 * change wrote: then a change that lost a race to another tells nobody.
 */
export function news(env, side, at, where, ...params) {
  return env.DB.prepare(
    'INSERT OR REPLACE INTO order_news (uid, request_id, at)' +
    ' SELECT ' + SIDES[side] + ', id, ? FROM requests WHERE ' + where
  ).bind(at, ...params);
}

/** The same for a payment, whose changes leave the order as it was. `by` is the
 * admin who made the change, if one did: it is no news to them.
 * @param {any} env @param {'buyer' | 'seller'} side @param {string} at @param {string} paymentId
 * @param {import('./states.js').PaymentStatus} status
 * @param {'paid_at' | 'settled_at' | 'updated_at'} column @param {string} [by] */
export function paymentNews(env, side, at, paymentId, status, column, by) {
  return news(env, side, at,
    'id = (SELECT request_id FROM payments WHERE id = ? AND status = ? AND ' + column + ' = ?) AND ' + SIDES[side] + ' <> ?',
    paymentId, status, at, by || '');
}

/** What the dot counts besides orders: lists (lists.js), claims to pages
 * (page-admin.js), and for an admin 管理. */
export async function otherNews(ctx) {
  const [lists, pages, admin] = await Promise.all([listNews(ctx), claimNews(ctx), adminNews(ctx)]);
  return { ...lists, ...pages, ...admin };
}

/** GET /api/me/news: how many orders have something new, and the rest. */
export async function countNews(ctx) {
  const n = await ctx.env.DB.prepare('SELECT COUNT(*) AS n FROM order_news WHERE uid = ?').bind(ctx.user.uid).first('n');
  return { orders: n || 0, ...await otherNews(ctx) };
}

/** POST /api/requests/seen: these orders were just shown in the list, which was
 * read at `until`. What happened after that is still news. */
export async function seenInList(ctx, input) {
  const ids = (Array.isArray(input.ids) ? input.ids : []).map(String).slice(0, 200);
  await ctx.env.DB.prepare(
    'DELETE FROM order_news WHERE uid = ? AND at <= ? AND request_id IN (SELECT value FROM json_each(?))'
  ).bind(ctx.user.uid, String(input.until || ''), JSON.stringify(ids)).run();
  return countNews(ctx);
}

/** They are looking at it now. */
export function seen(ctx, requestId) {
  return ctx.env.DB.prepare('DELETE FROM order_news WHERE uid = ? AND request_id = ?').bind(ctx.user.uid, requestId).run();
}
