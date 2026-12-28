/**
 * The dot on the site: an order's status changed, and not by the member's own
 * doing. One row in `order_news` for each such order until they open it.
 *
 * Messages are not news here, only changes of status. Unlike push.js this is
 * written in the same batch as the change itself, so neither is there without
 * the other.
 */

import { listNews } from './lists.js';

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

/** The same for a payment, whose changes leave the order as it was. */
export function paymentNews(env, side, at, paymentId, status, column) {
  return news(env, side, at,
    'id = (SELECT request_id FROM payments WHERE id = ? AND status = ? AND ' + column + ' = ?)', paymentId, status, at);
}

/** GET /api/me/news: how many orders have something new, and lists (lists.js). */
export async function countNews(ctx) {
  const n = await ctx.env.DB.prepare('SELECT COUNT(*) AS n FROM order_news WHERE uid = ?').bind(ctx.user.uid).first('n');
  return { orders: n || 0, ...await listNews(ctx) };
}

/** They are looking at it now. */
export function seen(ctx, requestId) {
  return ctx.env.DB.prepare('DELETE FROM order_news WHERE uid = ? AND request_id = ?').bind(ctx.user.uid, requestId).run();
}
