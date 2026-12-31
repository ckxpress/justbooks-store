// @ts-check
/**
 * Paying a buyer back through Airwallex when a paid order is cancelled.
 *
 * A refund must never be sent twice, so three things each prevent it:
 *   - Airwallex is asked first what it has already refunded of the payment
 *     (also by hand, in its own web app), and a refund found is taken as ours;
 *   - the request id is the same until Airwallex says that refund FAILED, and
 *     Airwallex refuses a request id it has seen;
 *   - Airwallex does not refund more than was paid.
 *
 * What came of it is in `refund_attempts`. The payment stays refund_due, and so
 * on the admin's list, until Airwallex accepts the refund; one that fails
 * after that puts it back.
 *
 * Docs: https://www.airwallex.com/docs/payments/payment-operations/manage-payments/refunds
 */
import { paymentNews } from './news.js';
import { createRefund, listRefunds, paymentsEnabled } from './pay.js';
import { change, refundTrouble } from './states.js';

/** @typedef {{ ok: true, refund: string, status: string } | { ok: false, error: string, partial?: true }} Outcome */

const REFUNDED = change('payment', 'refund_due', 'refunded');
const OWED_AGAIN = change('payment', 'refunded', 'refund_due');

/** On wherever payments are; AUTO_REFUND "0" turns it off. */
export function refundsEnabled(env) {
  return paymentsEnabled(env) && String(env.AUTO_REFUND || '') !== '0';
}

const ACCEPTED = ['ACCEPTED', 'SETTLED'];

/** An outcome without a refund never replaces a refund that is under way.
 * Exported for types/site.fixture.ts.
 * @param {any} env @param {string} paymentId @param {import('./states.js').RefundAttempt} attempt
 * @param {string | null} error @param {string} at */
export function note(env, paymentId, attempt, error, at) {
  return env.DB.prepare(
    'INSERT INTO refund_attempts (payment_id, refund_id, status, error, at) VALUES (?, ?, ?, ?, ?)' +
    ' ON CONFLICT(payment_id) DO UPDATE SET refund_id = excluded.refund_id, status = excluded.status,' +
    ' error = excluded.error, at = excluded.at' +
    " WHERE excluded.refund_id IS NOT NULL OR refund_attempts.refund_id IS NULL OR refund_attempts.status = 'FAILED'"
  ).bind(paymentId, attempt.refund, attempt.status, error, at);
}

/** @param {any} env @param {string} action @param {any} p @param {{ status: import('./states.js').PaymentStatus, ref: string }} after
 * @param {string} at @param {import('./states.js').PaymentStatus} where */
function log(env, action, p, after, at, where) {
  return env.DB.prepare(
    'INSERT INTO revisions (uid, action, target, before, after, at) SELECT ?, ?, ?, NULL, ?, ?' +
    ' WHERE EXISTS (SELECT 1 FROM payments WHERE id = ? AND status = ? AND updated_at = ?)'
  ).bind('airwallex', action, 'payment:' + p.id, JSON.stringify(after), at, p.id, where, at);
}

/** Writes down where one refund stands, and moves the payment with it.
 * @returns {Promise<Outcome>} */
async function record(env, p, refund, by) {
  const at = new Date().toISOString();
  const ref = 'airwallex:' + refund.id;
  if (ACCEPTED.includes(refund.status)) {
    await env.DB.batch([
      env.DB.prepare(REFUNDED.sql(['settled_at = ?', 'settled_ref = ?', 'updated_at = ?'], 'id = ? AND '))
        .bind(at, ref, at, p.id),
      paymentNews(env, 'buyer', at, p.id, 'refunded', 'settled_at', by),
      log(env, 'payment.refunded', p, { status: 'refunded', ref }, at, 'refunded'),
      note(env, p.id, { refund: refund.id, status: refund.status }, null, at),
    ]);
    return { ok: true, refund: refund.id, status: refund.status };
  }
  if (refund.status === 'FAILED') {
    const f = refund.failure_details || {};
    const error = String(f.message || f.code || 'refund failed').slice(0, 300);
    console.error('refund failed', p.id, error);
    await env.DB.batch([
      // Accepted before, and failed after all: owed again.
      env.DB.prepare(OWED_AGAIN.sql(['settled_at = NULL', 'settled_ref = NULL', 'updated_at = ?'], 'id = ? AND ', ' AND settled_ref = ?'))
        .bind(at, p.id, ref),
      paymentNews(env, 'buyer', at, p.id, 'refund_due', 'updated_at', by),
      log(env, 'payment.refund_failed', p, { status: 'refund_due', ref }, at, 'refund_due'),
      note(env, p.id, { refund: refund.id, status: 'FAILED' }, error, at),
    ]);
    return { ok: false, error };
  }
  await note(env, p.id, { refund: refund.id, status: refund.status || 'RECEIVED' }, null, at).run();
  return { ok: true, refund: refund.id, status: refund.status || 'RECEIVED' };
}

/**
 * Asks Airwallex what it has refunded of this payment and records it.
 * `outcome` is null when that is nothing.
 * @param {any} env @param {any} p @param {string} [by]
 */
export async function syncRefund(env, p, by) {
  const all = await listRefunds(env, p.intent_id);
  const failed = all.filter((r) => r.status === 'FAILED');
  const live = all.filter((r) => r.status !== 'FAILED');
  const whole = live.find((r) => Number(r.amount) > p.amount - 0.005);
  /** @type {Outcome | null} */
  let outcome = null;
  if (whole) outcome = await record(env, p, whole, by);
  else if (live.length) outcome = { ok: false, partial: true, error: 'part of this payment is already refunded in Airwallex: settle the rest by hand' };
  else if (failed.length) {
    failed.sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
    outcome = await record(env, p, failed[failed.length - 1], by);
  }
  return { outcome, live: live.length, failed: failed.length };
}

/** Pays back what a cancelled order owes its buyer. Never throws.
 * @param {any} env @param {string} paymentId @param {string} [by]
 * @returns {Promise<Outcome>} */
export async function autoRefund(env, paymentId, by) {
  let asked = false;
  try {
    const p = await env.DB.prepare(
      'SELECT p.*, r.status AS order_status FROM payments p JOIN requests r ON r.id = p.request_id WHERE p.id = ?'
    ).bind(paymentId).first();
    if (!p || p.status !== 'refund_due') return { ok: false, error: 'not owed' };
    if (!['cancelled', 'declined'].includes(p.order_status)) return { ok: false, error: 'the order is not cancelled' };
    if (!p.intent_id) throw new Error('there is no Airwallex payment to refund');
    const before = await syncRefund(env, p, by);
    if (before.live && before.outcome) {
      if (!before.outcome.ok && before.outcome.partial) throw new Error(before.outcome.error);
      return before.outcome;
    }
    try {
      asked = true;
      return await record(env, p, await createRefund(env, {
        requestId: 'refund-' + p.id + '-' + before.failed, intentId: p.intent_id, amount: p.amount,
      }), by);
    } catch (err) {
      // It may have been made all the same: an answer lost on the way, or
      // someone else asking at the same moment.
      const after = await syncRefund(env, p, by);
      if (after.outcome && (after.live || after.failed > before.failed)) return after.outcome;
      // A plain no from Airwallex. Anything else leaves us not knowing.
      if (err.refused && err.code !== 'duplicate_request') asked = false;
      throw err;
    }
  } catch (err) {
    const msg = String((err && err.message) || err).slice(0, 300);
    console.error('auto refund', paymentId, msg);
    await note(env, paymentId, { refund: null, status: refundTrouble(asked) }, msg, new Date().toISOString()).run().catch(() => {});
    return { ok: false, error: msg };
  }
}

/** Refunds the orders just cancelled that turn out to be owed one. */
export async function refundOrders(env, requestIds) {
  if (!refundsEnabled(env)) return;
  for (const id of requestIds) {
    const p = await env.DB.prepare("SELECT id FROM payments WHERE request_id = ? AND status = 'refund_due'").bind(id).first();
    if (p) await autoRefund(env, p.id);
  }
}

/**
 * Catches up on refunds that were not final when last seen, in case a webhook
 * did not come: a few at a time, the longest unasked first.
 */
export async function catchUpRefunds(env) {
  if (!paymentsEnabled(env)) return;
  const lately = new Date(Date.now() - 14 * 86400000).toISOString();
  const res = await env.DB.prepare(
    'SELECT p.* FROM refund_attempts a JOIN payments p ON p.id = a.payment_id WHERE p.intent_id IS NOT NULL AND (' +
    "(p.status = 'refund_due' AND a.status NOT IN ('error', 'FAILED')) OR (p.status = 'refunded' AND a.status = 'ACCEPTED' AND p.settled_at > ?))" +
    ' ORDER BY a.at LIMIT 10'
  ).bind(lately).all();
  await Promise.all((res.results || []).map((p) => syncRefund(env, p).catch((err) => console.error('refund check', p.id, err.message))));
}
