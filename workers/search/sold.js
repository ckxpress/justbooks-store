// @ts-check
/**
 * What happens to a sold book on the seller's own 我的書架 once the buyer has it.
 *
 * The copy itself always goes off sale. The first time, the order asks whether
 * the book should leave the shelf too; the answer is remembered (`after_sale`)
 * and later sales follow it without asking. `sold_books` says, for each order,
 * whether it still asks or what was done.
 */
import { changeRow, start } from './states.js';

/** @typedef {import('./states.js').SaleChoice} SaleChoice */

/** 'remove' or 'keep', or '' while they have not chosen. The column takes any
 * text, so what is neither counts as not chosen: they are asked, and the row
 * is left as it is until they answer.
 * @returns {Promise<SaleChoice | ''>} */
export async function afterSale(env, uid) {
  const choice = await env.DB.prepare('SELECT choice FROM after_sale WHERE uid = ?').bind(uid).first('choice');
  return choice === 'remove' || choice === 'keep' ? choice : '';
}

/** The statement that remembers a choice, or forgets it when it is ''. */
export function chooseAfterSale(env, uid, choice, at) {
  return choice
    ? env.DB.prepare('INSERT OR REPLACE INTO after_sale (uid, choice, updated_at) VALUES (?, ?, ?)').bind(uid, choice, at)
    : env.DB.prepare('DELETE FROM after_sale WHERE uid = ?').bind(uid);
}

const holes = (ids) => ids.map(() => '?').join(', ');

/**
 * The statements for an order `r` that was just received, to go after the
 * change in its batch: they do nothing unless that change, made `at`, won.
 * `ids` are the records of the book. A book not on the shelf asks nothing.
 */
export async function soldBook(env, r, ids, at) {
  const choice = await afterSale(env, r.seller_uid);
  const won = "EXISTS (SELECT 1 FROM requests WHERE id = ? AND status = 'received' AND updated_at = ?)";
  const out = [env.DB.prepare(
    'INSERT OR IGNORE INTO sold_books (request_id, uid, book_id, state, at)' +
    ' SELECT ?, uid, book_id, ?, ? FROM shelves WHERE uid = ? AND book_id IN (' + holes(ids) + ') AND ' + won + ' LIMIT 1'
  ).bind(r.id, start('sold', choice || 'ask'), at, r.seller_uid, ...ids, r.id, at)];
  if (choice === 'remove') {
    out.push(env.DB.prepare('DELETE FROM shelves WHERE uid = ? AND book_id IN (' + holes(ids) + ') AND ' + won)
      .bind(r.seller_uid, ...ids, r.id, at));
  }
  return out;
}

/**
 * SQL for what order `r` tells its seller, whose uid is bound as ?1: 'ask',
 * 'remove', 'keep' or NULL. A book they took off the shelf themselves since
 * is no longer asked about.
 */
export const SOLD = "(SELECT s.state FROM sold_books s WHERE s.request_id = r.id AND s.uid = ?1 AND (s.state <> 'ask'" +
  ' OR EXISTS (SELECT 1 FROM shelves h WHERE h.uid = s.uid AND h.book_id = s.book_id)))';

/** The seller's answer. Only the first one to an order counts. Returns the state now.
 * @param {any} env @param {string} uid @param {string} requestId @param {string[]} ids
 * @param {SaleChoice} choice @param {string} at */
export async function answerSold(env, uid, requestId, ids, choice, at) {
  const asking = "EXISTS (SELECT 1 FROM sold_books WHERE request_id = ? AND uid = ? AND state = 'ask')";
  const statements = [
    env.DB.prepare('INSERT OR REPLACE INTO after_sale (uid, choice, updated_at) SELECT ?, ?, ? WHERE ' + asking)
      .bind(uid, choice, at, requestId, uid),
  ];
  if (choice === 'remove') {
    statements.push(env.DB.prepare('DELETE FROM shelves WHERE uid = ? AND book_id IN (' + holes(ids) + ') AND ' + asking)
      .bind(uid, ...ids, requestId, uid));
  }
  statements.push(changeRow(env.DB, 'sold', { from: 'ask', to: choice },
    ['at = ?'], [at], 'request_id = ? AND uid = ? AND ', [requestId, uid]));
  await env.DB.batch(statements);
  return env.DB.prepare('SELECT state FROM sold_books WHERE request_id = ? AND uid = ?').bind(requestId, uid).first('state');
}
