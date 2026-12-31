/**
 * Which steps compile. Nothing here runs: `npm run typecheck` fails if a line
 * under @ts-expect-error compiles after all, or if any other line does not.
 */
import {
  added, always, change, changeRow, CLAIM_DECISIONS, copyEdit, copyPatch, decide, decision, filled, inviteOf, LIST_DECISIONS, listedStatus, orderMove, paymentLanded, refundTrouble, sent,
  SETTLEMENTS, start, step, unguarded,
} from '../workers/search/states.js';
import type { HaveLine, ListedStatus, Move, NewLine, Next, OrderMove, PaymentStatus, RefundAttempt } from '../workers/search/states.js';

type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
const same = <A, B>(_: Same<A, B>) => {};
declare const status: string;
declare const payment: PaymentStatus;
declare const db: { prepare(sql: string): { bind(...values: any[]): any } };

/* ---- orders ---- */
change('order', 'accepted', 'cancelled');
change('order', ['asked', 'accepted'], 'cancelled');
// @ts-expect-error a book in the post cannot be cancelled
change('order', 'posted', 'cancelled');
// @ts-expect-error nor can one of several states that cannot take the step
change('order', ['accepted', 'posted'], 'cancelled');
// @ts-expect-error a received order is over
change('order', 'received', 'posted');
// @ts-expect-error an order cannot be posted before it is accepted
step('order', 'asked', 'posted');
// @ts-expect-error no such state
step('order', 'accepted', 'shipped');
// @ts-expect-error not from every state, so it needs a guard
always('order', 'cancelled', [], 'id = ?');

/* ---- what each side may do ---- */
same<OrderMove<'accept'>, { ok: true, action: 'accept', role: 'seller', from: 'asked', to: 'accepted' }>(true);
same<OrderMove<'gone'>['to'], 'declined' | 'cancelled'>(true);
const gone = orderMove('gone', 'seller', status);
if (gone.ok && gone.from === 'asked') {
  const to: 'declined' = gone.to;
  // @ts-expect-error a request nobody accepted is declined, not cancelled
  const not: 'cancelled' = gone.to;
}
if (gone.ok && gone.from === 'accepted') {
  const to: 'cancelled' = gone.to;
}
// @ts-expect-error a move has to be asked about before it is made
gone.to;
if (!gone.ok && gone.why === 'role') gone.by;
// @ts-expect-error only a refusal for the role says whose it is
if (!gone.ok && gone.why === 'status') gone.by;
const received = orderMove('received', 'buyer', status);
if (received.ok) {
  const by: 'buyer' = received.role;
  // @ts-expect-error the seller cannot say it has arrived
  const not: 'seller' = received.role;
}
// @ts-expect-error no such action
orderMove('refund', 'seller', status);
// @ts-expect-error nor such a side
orderMove('cancel', 'admin', status);

/* ---- copies ---- */
always('copy', 'gone', [], 'id = ?');
always('copy', 'hidden', [], 'id = ?');
// @ts-expect-error a hidden or sold copy does not come back
always('copy', 'available', [], 'id = ?');
// @ts-expect-error
change('copy', 'hidden', 'available');
// @ts-expect-error
change('copy', 'gone', 'reserved');
const patch = copyPatch(status, 'gone', false);
// @ts-expect-error a copy that was refused has nothing to do
patch.how;
if (patch.ok) {
  // @ts-expect-error no such outcome
  if (patch.how === 'relist') patch;
}

const wanted = listedStatus(status);
if (wanted) {
  const listed: 'available' | 'gone' = wanted;
  // @ts-expect-error misspelt
  if (wanted === 'availble') wanted;
}
// @ts-expect-error misspelt
const misspelt: ListedStatus = 'availble';
// @ts-expect-error a seller does not reserve their own copy
const byOrder: ListedStatus = 'reserved';

/* ---- payments ---- */
change('payment', 'paid', 'payout_due');
change('payment', 'refunded', 'refund_due');
// @ts-expect-error money owed to the buyer is not paid to the seller
change('payment', 'refund_due', 'paid_out');
// @ts-expect-error nor is money that never came
change('payment', 'pending', 'payout_due');
// @ts-expect-error a payout is final
change('payment', 'paid_out', 'refund_due');
// @ts-expect-error where it may be in any state, all of them must allow it
step('payment', payment, 'refunded');
same<Next<'payment', 'paid_out'>, never>(true);

/* ---- one of several states ---- */
declare const eitherEnd: 'paid_out' | 'refunded';
step('payment', 'paid', eitherEnd); // both may follow
// @ts-expect-error money owed to the buyer may become only one of the two
step('payment', 'refund_due', eitherEnd);
// @ts-expect-error
change('payment', 'refund_due', eitherEnd);
// @ts-expect-error nor may a list of states hide the one that cannot
change('payment', ['paid', 'refund_due'], eitherEnd);
// @ts-expect-error a step comes from somewhere
change('order', [], 'cancelled');
declare const some: ('asked' | 'accepted')[];
// @ts-expect-error a list that may be empty
change('order', some, 'cancelled');

/* ---- as an UPDATE: both ends of one step ---- */
const PAID_OUT = change('payment', 'payout_due', 'paid_out');
PAID_OUT.sql(['updated_at = ?'], 'id = ? AND ');
// @ts-expect-error neither end can be taken from it, to be put beside another's
PAID_OUT.set;
// @ts-expect-error
PAID_OUT.was;
// @ts-expect-error the table comes from the machine
PAID_OUT.sql([], '', '', 'copies');
change('claim', 'open', 'refused').sql([], '', '', 'author_claims');
// @ts-expect-error claims are in two tables, so it has to be named
change('claim', 'open', 'refused').sql([], '', '');
// @ts-expect-error and be one of them
change('claim', 'open', 'refused').sql([], '', '', 'payments');
// @ts-expect-error lines are in no table
change('line', 'new', 'added');

/* ---- the same with the states bound ---- */
const at = '';
changeRow(db, 'payment', paymentLanded(status), ['paid_at = ?'], [at], 'id = ? AND ', ['p1']);
changeRow(db, 'payment', { from: 'pending', to: 'refund_due' }, [], [], '', []);
// @ts-expect-error a payment still pending is not paid out
changeRow(db, 'payment', { from: 'pending', to: 'paid_out' }, [], [], '', []);
// @ts-expect-error an order's move is not a payment's
changeRow(db, 'payment', { from: 'accepted', to: 'cancelled' }, [], [], '', []);
// @ts-expect-error nor is one made of two halves
changeRow(db, 'payment', { from: payment, to: 'refunded' }, [], [], '', []);
// @ts-expect-error each may be right, but not together
const mixed: Move<'payment'> = { from: 'refund_due', to: 'paid_out' };
const moved = orderMove('cancel', 'buyer', status);
// @ts-expect-error it may have been refused
changeRow(db, 'order', moved, [], [], '', []);
if (moved.ok) {
  changeRow(db, 'order', moved, [], [], '', []);
  // @ts-expect-error an order's move does not change its copy
  changeRow(db, 'copy', moved, [], [], '', []);
}
const byHand = decide(SETTLEMENTS, decision(SETTLEMENTS, status)!, status);
if (byHand) changeRow(db, 'payment', byHand, [], [], '', []);
const claimed = decide(CLAIM_DECISIONS, 'approved', status);
if (claimed) {
  changeRow(db, 'claim', claimed, [], [], '', [], 'publisher_claims');
  // @ts-expect-error which of the two tables
  changeRow(db, 'claim', claimed, [], [], '', []);
}

/* ---- what else it sets: never the state again ---- */
const edited = (['condition', 'price', 'note'] as const).map((k) => copyEdit(k));
changeRow(db, 'copy', { from: 'available', to: 'gone' }, [...edited, 'updated_at = ?'], ['good', 1, '', at], 'id = ? AND ', ['c1']);
// @ts-expect-error the status is not one of the fields a seller writes
copyEdit('status');
// @ts-expect-error
PAID_OUT.sql(["status = 'refunded'"], 'id = ? AND ');
// @ts-expect-error not after one that is right either
PAID_OUT.sql(['updated_at = ?', 'status = ?'], 'id = ? AND ');
// @ts-expect-error nor inside one
PAID_OUT.sql(["updated_at = ?, status = 'refunded'"], 'id = ? AND ');
// @ts-expect-error nor as text that nobody has read
PAID_OUT.sql([status], 'id = ? AND ');
// @ts-expect-error
PAID_OUT.sql(', updated_at = ?', 'id = ? AND ');
// @ts-expect-error
changeRow(db, 'payment', { from: 'paid', to: 'refunded' }, ['status = ?'], ['paid_out'], '', []);
// @ts-expect-error
changeRow(db, 'sold', { from: 'ask', to: 'keep' }, ['state = ?'], ['remove'], '', []);
// @ts-expect-error
always('copy', 'gone', ["status = 'available'"], 'id = ?');
// @ts-expect-error
unguarded('account', 'active', 'suspended', ["status = 'active'"], 'uid = ?');
// @ts-expect-error a column of another table
always('copy', 'gone', ['paid_at = ?'], 'id = ?');

/* ---- with no guard ---- */
unguarded('account', 'active', 'suspended', [], 'uid = ?');
// @ts-expect-error the step that is meant has to be one
unguarded('account', 'suspended', 'active', [], 'uid = ?');

/* ---- how a row starts ---- */
start('payment', 'pending');
start('list', status ? 'approved' : 'open');
// @ts-expect-error nothing is paid before it is asked for
start('payment', 'paid');
// @ts-expect-error buying is direct now
start('order', 'asked');
// @ts-expect-error a list is hidden only once approved
start('list', status ? 'approved' : 'hidden');

/* ---- what became of a refund ---- */
const theirs: RefundAttempt = { refund: 'rf_1', status: 'ANYTHING_AIRWALLEX_SAYS' };
const ours: RefundAttempt = { refund: null, status: refundTrouble(true) };
// @ts-expect-error without a refund the word is ours, and spelt so
const typo: RefundAttempt = { refund: null, status: 'unkown' };
// @ts-expect-error Airwallex's words go with a refund
const nameless: RefundAttempt = { refund: null, status: 'FAILED' };

/* ---- invites ---- */
const invite = inviteOf('code', { used_by: null });
if (invite.state === 'used') invite.by;
// @ts-expect-error only one that is used says by whom
invite.by;
// @ts-expect-error no such state
if (invite.state === 'spent') invite;

/* ---- what became of a payment ---- */
const landed = paymentLanded(status);
if (landed.to === 'refund_due') {
  const tells: 'buyer' = landed.tells;
  // @ts-expect-error the seller never hears of money that goes straight back
  const not: 'seller' = landed.tells;
}
const settled = decide(SETTLEMENTS, 'paid_out', status);
// @ts-expect-error it may be too late
settled.to;
if (settled) {
  const from: 'payout_due' | 'paid' = settled.from;
  // @ts-expect-error a payout is not settled from a refund
  const not: 'refund_due' = settled.from;
}
// @ts-expect-error not something an admin records
decide(SETTLEMENTS, 'pending', status);

/* ---- the shop's decisions ---- */
const to = decision(CLAIM_DECISIONS, status);
// @ts-expect-error the name may be none of them
decide(CLAIM_DECISIONS, to, status);
if (to) {
  const claim = decide(CLAIM_DECISIONS, to, status);
  if (claim && claim.to === 'ended') {
    const from: 'approved' = claim.from;
    // @ts-expect-error a claim still open is refused, not ended, by the shop
    const not: 'open' = claim.from;
  }
}
const list = decide(LIST_DECISIONS, 'refused', status);
if (list) {
  unguarded('list', list.from, list.to, [], 'id = ?');
  // @ts-expect-error a list whose books are in cannot be refused
  const not: 'approved' = list.from;
}
// @ts-expect-error a claim the shop refused stays refused
change('claim', 'refused', 'approved');
// @ts-expect-error a list is hidden only once approved
change('list', 'open', 'hidden');
// @ts-expect-error a deleted account does not come back
change('account', 'deleted', 'active');
// @ts-expect-error a suspended member cannot clear the evidence
change('account', 'suspended', 'deleted');
// @ts-expect-error a closed report stays closed
change('report', 'closed', 'open');
// @ts-expect-error a hidden record is put back by hand only
change('record', 'hidden', 'live');
// @ts-expect-error only the first answer about a sold book counts
step('sold', 'keep', 'remove');

/* ---- lines of a list ---- */
declare const fresh: NewLine;
declare const have: HaveLine;
const id: string = added(fresh, 'community:1').id;
sent(fresh).sent;
filled(have).book;
// @ts-expect-error a book the catalogue has is not added again
added(have, 'community:1');
// @ts-expect-error a new one has nothing to fill in
filled(fresh);
// @ts-expect-error once is enough
added(added(fresh, 'community:1'), 'community:2');
// @ts-expect-error one that waited before is not sent again
sent(sent(fresh));
