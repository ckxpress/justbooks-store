// @ts-check
/**
 * The states the marketplace's rows go through, and every step between them.
 *
 * Each step is written once, in STEPS, and the Worker takes the states it
 * writes from there. `npm run typecheck` reads the same tables as types, so a
 * step that is not in them, such as paying out a refunded payment, does not
 * compile. CONTRIBUTING.md says what is covered and how to add a step.
 *
 * Nothing here replaces a check at run time. What a request or a row holds is
 * only text until it has been compared, and the WHERE of each UPDATE is still
 * what settles two requests at the same moment.
 */

/** From each state, those it may become. An empty list is an end. */
const STEPS = /** @type {const} */ ({
  // requests.status. Orders have started at 'accepted' since buying went
  // direct; 'asked' is only in those from before.
  order: {
    asked: ['accepted', 'declined', 'cancelled'],
    accepted: ['posted', 'received', 'cancelled'],
    posted: ['received'],
    received: [],
    declined: [],
    cancelled: [],
  },
  // copies.status. A hidden copy still goes when its order is received or its
  // owner leaves, and the shop may hide one that is gone.
  copy: {
    available: ['reserved', 'gone', 'hidden'],
    reserved: ['available', 'gone', 'hidden'],
    gone: ['hidden'],
    hidden: ['gone'],
  },
  // payments.status. A pending one that lands after its order was cancelled is
  // owed straight back, and a refund the bank turns down is owed again. The
  // shop may settle a 'paid' one by hand, either way.
  payment: {
    pending: ['paid', 'refund_due'],
    paid: ['payout_due', 'refund_due', 'paid_out', 'refunded'],
    payout_due: ['paid_out'],
    refund_due: ['refunded'],
    refunded: ['refund_due'],
    paid_out: [],
  },
  // publisher_claims.status and author_claims.status.
  claim: { open: ['approved', 'refused', 'ended'], approved: ['ended'], refused: [], ended: [] },
  // member_lists.status. One taken back while open is deleted.
  list: { open: ['approved', 'refused'], approved: ['hidden'], refused: [], hidden: [] },
  // users.status. The shop lifts a suspension by hand.
  account: { active: ['suspended', 'deleted'], suspended: [], deleted: [] },
  // reports.status and community_docs.status.
  report: { open: ['closed'], closed: [] },
  record: { live: ['hidden'], hidden: [] },
  // sold_books.state: whether a sold book leaves the seller's shelf.
  sold: { ask: ['remove', 'keep'], remove: [], keep: [] },
  // A line of an uploaded list, as the API answers it (books.js, lists.js).
  line: { new: ['added', 'waiting'], have: ['filled'], similar: [], error: [], added: [], waiting: [], filled: [] },
});

/** The states a row may be made in now. */
const STARTS = /** @satisfies {{ [M in Machine]: readonly State<M>[] }} */ (/** @type {const} */ ({
  order: ['accepted'],
  copy: ['available'],
  payment: ['pending'],
  claim: ['open'],
  // Approved at once for a member the shop has approved before.
  list: ['open', 'approved'],
  account: ['active'],
  report: ['open'],
  record: ['live'],
  // Answered already by a seller who chose for every sale.
  sold: ['ask', 'remove', 'keep'],
  line: ['new', 'have', 'similar', 'error', 'waiting'],
}));

/** Where the rows are, and the column with the state. Lines are in no table. */
const TABLES = /** @type {const} */ ({
  order: ['requests'],
  copy: ['copies'],
  payment: ['payments'],
  claim: ['publisher_claims', 'author_claims'],
  list: ['member_lists'],
  account: ['users'],
  report: ['reports'],
  record: ['community_docs'],
  sold: ['sold_books'],
});
/**
 * What else an UPDATE of each may set, as it is written in the SQL. The state
 * is in none of them: SQLite keeps the last of two values for a column, so one
 * put in here would win over the step that was checked.
 */
const ASSIGNMENTS = /** @satisfies {Record<Row, readonly string[]>} */ (/** @type {const} */ ({
  order: ['updated_at = ?', 'updated_at = ?2'],
  copy: ['condition = ?', 'price = ?', 'note = ?', "note = ''", 'district = NULL', 'updated_at = ?', 'updated_at = ?2'],
  payment: [
    'paid_at = ?', 'released_at = ?', 'settled_at = ?', 'settled_ref = ?', 'settled_at = NULL', 'settled_ref = NULL', 'updated_at = ?',
  ],
  claim: ['decided_at = ?', 'decided_by = ?'],
  list: ['note = ?', 'news = 1', 'decided_at = ?', 'decided_by = ?'],
  account: ['email = NULL', 'name = ?2', 'district = NULL', 'bio = NULL', 'phone = NULL', 'updated_at = ?', 'updated_at = ?3'],
  report: ['closed_at = ?', 'closed_by = ?'],
  record: ['updated_at = ?'],
  sold: ['at = ?'],
}));
/** @param {Row} machine */
const columnOf = (machine) => (machine === 'sold' ? 'state' : 'status');

/** @typedef {typeof STEPS} Steps */
/** @typedef {keyof Steps} Machine */
/** @typedef {keyof typeof TABLES} Row a machine whose states are in a table */
/**
 * @template {Machine} M
 * @typedef {keyof Steps[M] & string} State
 */
/**
 * What F may become.
 * @template {Machine} M
 * @template {State<M>} F
 * @typedef {Steps[M][F] extends readonly (infer T extends string)[] ? T : never} Next
 */
/**
 * What may become T. If T is one of several, what may become every one of
 * them: the brackets keep TypeScript from asking about each on its own.
 * @template {Machine} M
 * @template {string} T
 * @typedef {{ [F in State<M>]: [T] extends [Next<M, F>] ? F : never }[State<M>]} Before
 */
/**
 * One or more of what may become T.
 * @template {Machine} M
 * @template {string} T
 * @typedef {readonly [Before<M, T>, ...Before<M, T>[]]} Sources
 */
/**
 * One step, with both its ends.
 * @template {Machine} M
 * @typedef {{ [T in State<M>]: { from: Before<M, T>, to: T } }[State<M>]} Move
 */
/**
 * What every other state may become, for a change that does not ask.
 * @template {Machine} M
 * @typedef {{ [T in State<M>]: [Exclude<State<M>, T>] extends [Before<M, T>] ? T : never }[State<M>]} Always
 */
/**
 * The state a row is made in.
 * @template {Machine} M
 * @typedef {(typeof STARTS)[M][number]} Start
 */
/**
 * The table, to be named only where there are two.
 * @template {Row} M
 * @typedef {(typeof TABLES)[M] extends readonly [string] ? [] : [table: (typeof TABLES)[M][number]]} Table
 */

/**
 * What else an UPDATE may set, in the order of its question marks.
 * @template {Row} M
 * @typedef {readonly (typeof ASSIGNMENTS)[M][number][]} Assignments
 */

/** @typedef {State<'order'>} OrderStatus */
/** @typedef {State<'copy'>} CopyStatus */
/** @typedef {State<'payment'>} PaymentStatus */
/** @typedef {Next<'sold', 'ask'>} SaleChoice */

/**
 * The state after a step, for a value bound to a statement. Throws on a step
 * that is not in STEPS, which only untyped code can ask for.
 * @template {Machine} M
 * @template {State<M>} T
 * @param {M} machine
 * @param {Before<M, T>} from where the row may be in several, all of them must allow it
 * @param {T} to
 * @returns {T}
 */
export function step(machine, from, to) {
  allow(machine, from, to);
  return to;
}

/**
 * The state a new row is made in, for a value or for SQL.
 * @template {Machine} M
 * @template {Start<M>} T
 * @param {M} machine
 * @param {T} state
 * @returns {T}
 */
export function start(machine, state) {
  if (!(/** @type {readonly string[]} */ (STARTS[machine])).includes(state)) throw new Error(machine + ': none starts as ' + state);
  return state;
}

/*
 * The UPDATEs. Each is written whole from one step, so that the state it sets
 * and the state it asks for cannot come from two different ones. `set` is what
 * else it sets, each one of ASSIGNMENTS, and `where` what else it asks.
 */

/**
 * A guarded step, `from` one state or several. Its sql() is
 * UPDATE <table> SET <to><set> WHERE <where><from><after>.
 * @template {Row} M
 * @template {State<M>} T
 * @param {M} machine
 * @param {Before<M, T> | Sources<M, T>} from
 * @param {T} to
 */
export function change(machine, from, to) {
  const all = /** @type {string[]} */ ([]).concat(/** @type {any} */ (from));
  if (!all.length) throw new Error(machine + ': no step from nothing to ' + to);
  for (const one of all) allow(machine, one, to);
  const column = columnOf(machine);
  const was = column + (all.length === 1 ? " = '" + all[0] + "'" : ' IN (' + all.map((s) => "'" + s + "'").join(', ') + ')');
  return {
    /** @param {Assignments<M>} set @param {string} where @param {string} [after] @param {Table<M>} table */
    sql: (set, where, after = '', ...table) =>
      'UPDATE ' + tableOf(machine, table) + ' SET ' + column + " = '" + to + "'" + setting(machine, set) + ' WHERE ' + where + was + after,
  };
}

/**
 * The same for a step known only once the row is read, with its states bound:
 * the new one first, then `values` for `set`, `ids` for `where`, and the old.
 * @template {Row} M
 * @param {{ prepare(sql: string): { bind(...values: any[]): any } }} db
 * @param {M} machine
 * @param {Move<M>} move
 * @param {Assignments<M>} set
 * @param {any[]} values
 * @param {string} where
 * @param {any[]} ids
 * @param {Table<M>} table
 */
export function changeRow(db, machine, move, set, values, where, ids, ...table) {
  const { from, to } = /** @type {{ from: string, to: string }} */ (move);
  allow(machine, from, to);
  const column = columnOf(machine);
  return db.prepare('UPDATE ' + tableOf(machine, table) + ' SET ' + column + ' = ?' + setting(machine, set) + ' WHERE ' + where + column + ' = ?')
    .bind(to, ...values, ...ids, from);
}

/**
 * An UPDATE with no guard on the state, to one that every other may become.
 * @template {Row} M
 * @template {Always<M>} T
 * @param {M} machine
 * @param {T} to
 * @param {Assignments<M>} set
 * @param {string} where
 * @param {Table<M>} table
 */
export function always(machine, to, set, where, ...table) {
  for (const from of Object.keys(STEPS[machine])) if (from !== to) allow(machine, from, to);
  return bare(machine, to, set, where, table);
}

/**
 * An UPDATE with no guard on the state, though not every state may become this
 * one. Only the step that is meant is checked: a row in some other state is
 * changed all the same. For those that were written so. A new one takes change().
 * @template {Row} M
 * @template {State<M>} T
 * @param {M} machine
 * @param {Before<M, T>} meant
 * @param {T} to
 * @param {Assignments<M>} set
 * @param {string} where
 * @param {Table<M>} table
 */
export function unguarded(machine, meant, to, set, where, ...table) {
  allow(machine, meant, to);
  return bare(machine, to, set, where, table);
}

/** @param {Row} machine @param {string} to @param {readonly string[]} set @param {string} where @param {readonly string[]} table */
function bare(machine, to, set, where, table) {
  return 'UPDATE ' + tableOf(machine, table) + ' SET ' + columnOf(machine) + " = '" + to + "'" + setting(machine, set) + ' WHERE ' + where;
}

/** @param {Row} machine @param {readonly string[]} set */
function setting(machine, set) {
  const allowed = /** @type {readonly string[]} */ (ASSIGNMENTS[machine]);
  let sql = '';
  for (const one of set) {
    if (!allowed.includes(one)) throw new Error(machine + ': no assignment ' + one);
    sql += ', ' + one;
  }
  return sql;
}

/** @param {Row} machine @param {readonly string[]} named */
function tableOf(machine, [named]) {
  const tables = /** @type {readonly string[]} */ (TABLES[machine]);
  const table = tables.length === 1 && named === undefined ? tables[0] : named;
  if (!tables.includes(table)) throw new Error(machine + ': no table ' + table);
  return table;
}

/** @param {Machine} machine @param {string} from @param {string} to */
function allow(machine, from, to) {
  const steps = /** @type {Record<string, readonly string[]>} */ (STEPS[machine]);
  if (!Object.hasOwn(steps, from) || !steps[from].includes(to)) throw new Error(machine + ': no step from ' + from + ' to ' + to);
}

/* ------------------------------------------------------------------ orders */

/**
 * What the two sides of an order may do: who, and what it does to an order in
 * each state it may be done in. accept and decline only answer requests made
 * before buying went direct. `gone` is written by copyGone() in market.js.
 */
const ORDER_ACTIONS = /** @satisfies {Record<string, { by: 'buyer' | 'seller' | 'either', to: { [F in OrderStatus]?: Next<'order', F> } }>} */ (/** @type {const} */ ({
  accept: { by: 'seller', to: { asked: 'accepted' } },
  decline: { by: 'seller', to: { asked: 'declined' } },
  cancel: { by: 'either', to: { asked: 'cancelled', accepted: 'cancelled' } },
  gone: { by: 'seller', to: { asked: 'declined', accepted: 'cancelled' } },
  posted: { by: 'seller', to: { accepted: 'posted' } },
  received: { by: 'buyer', to: { accepted: 'received', posted: 'received' } },
}));

/** @typedef {typeof ORDER_ACTIONS} OrderActions */
/** @typedef {keyof OrderActions} OrderAction */
/**
 * Whoever may do A.
 * @template {OrderAction} A
 * @typedef {OrderActions[A]['by'] extends 'either' ? 'buyer' | 'seller' : OrderActions[A]['by']} Actor
 */
/**
 * One move an order can make: who did what, from which state, to which.
 * @template {OrderAction} [A=OrderAction]
 * @typedef {{ [K in A]: { [F in keyof OrderActions[K]['to']]: { ok: true, action: K, role: Actor<K>, from: F, to: OrderActions[K]['to'][F] } }[keyof OrderActions[K]['to']] }[A]} OrderMove
 */
/** @typedef {{ ok: false, why: 'role', by: string } | { ok: false, why: 'status' }} OrderRefusal */

/**
 * The action with this name, or null.
 * @param {string} name
 * @returns {OrderAction | null}
 */
export function orderAction(name) {
  return Object.hasOwn(ORDER_ACTIONS, name) ? /** @type {OrderAction} */ (name) : null;
}

/**
 * What an action does to an order in this state, if this side may do it.
 * @template {OrderAction} A
 * @param {A} action
 * @param {'buyer' | 'seller' | null} role null for the shop's admins, who only look
 * @param {string} status as the row has it
 * @returns {OrderMove<A> | OrderRefusal}
 */
export function orderMove(action, role, status) {
  const { by, to } = ORDER_ACTIONS[action];
  if (!role || (by !== 'either' && by !== role)) return { ok: false, why: 'role', by };
  if (!Object.hasOwn(to, status)) return { ok: false, why: 'status' };
  const move = { ok: true, action, role, from: status, to: /** @type {Record<string, string>} */ (to)[status] };
  return /** @type {OrderMove<A>} */ (/** @type {unknown} */ (move));
}

/* ------------------------------------------------------------------ copies */

/** @typedef {{ ok: false, why: 'hidden' | 'ordered' | 'unlisted' }} CopyRefusal */
/** @typedef {{ ok: true, how: 'edit' | 'cancel' | 'nothing' }} CopyPatch */

/**
 * What a seller's change to a copy comes to. 'cancel' is a copy that was
 * ordered and is gone after all, which takes copyGone(). `keep` is one taken
 * off sale by a seller who still has it, which never cancels an order.
 * @param {string} status as the row has it
 * @param {unknown} wanted the status asked for, if any
 * @param {boolean} keep
 * @returns {CopyPatch | CopyRefusal}
 */
export function copyPatch(status, wanted, keep) {
  switch (/** @type {CopyStatus} */ (status)) {
    case 'hidden': return { ok: false, why: 'hidden' };
    case 'reserved': return wanted === 'gone' && !keep ? { ok: true, how: 'cancel' } : { ok: false, why: 'ordered' };
    case 'gone': return wanted === 'gone' ? { ok: true, how: 'nothing' } : { ok: false, why: 'unlisted' };
    default: return { ok: true, how: 'edit' };
  }
}

/** What a seller may write of a copy, each a column of `copies`. */
export const COPY_EDITS = /** @type {const} */ (['condition', 'price', 'note']);

/**
 * One of those as an assignment, with its value to be bound.
 * @template {typeof COPY_EDITS[number]} F
 * @param {F} field
 */
export function copyEdit(field) {
  return /** @type {const} */ (`${field} = ?`);
}

/** @typedef {'available' | 'gone'} ListedStatus what a seller may ask a copy of theirs to be */

/**
 * The status a seller asked for, or null if it is not theirs to set.
 * @param {unknown} wanted
 * @returns {ListedStatus | null}
 */
export function listedStatus(wanted) {
  return wanted === 'available' || wanted === 'gone' ? wanted : null;
}

/* ------------------------------------------------------------------ payments */

/**
 * What a payment that has just come in is, and whose news that is: owed back
 * to the buyer if its order was called off while the QR code was still good.
 * @param {string | undefined} orderStatus as the row has it
 * @returns {{ from: 'pending', to: 'paid', tells: 'seller' } | { from: 'pending', to: 'refund_due', tells: 'buyer' }}
 */
export function paymentLanded(orderStatus) {
  return orderStatus === 'cancelled' || orderStatus === 'declined'
    ? { from: 'pending', to: step('payment', 'pending', 'refund_due'), tells: 'buyer' }
    : { from: 'pending', to: step('payment', 'pending', 'paid'), tells: 'seller' };
}

/**
 * What refund_attempts.status says when a try left no refund to name: 'error'
 * if none was made, 'unknown' if one may have been. With a refund it is
 * Airwallex's own word, which may be one we have not seen.
 * @typedef {'error' | 'unknown'} RefundTrouble
 */
/** @typedef {{ refund: string, status: string } | { refund: null, status: RefundTrouble }} RefundAttempt */

/**
 * @param {boolean} asked whether Airwallex may have taken the request
 * @returns {RefundTrouble}
 */
export function refundTrouble(asked) {
  return asked ? 'unknown' : 'error';
}

/* ------------------------------------------------------------------ invites */

/**
 * What an invite code comes to: none was given, there is no such invite, or
 * it is there, open until someone joins with it. It is never open again.
 * @typedef {{ state: 'none' } | { state: 'unknown' } | { state: 'open' } | { state: 'used', by: string }} Invite
 */

/**
 * @param {string} code as given, or ''
 * @param {{ used_by: string | null } | null | '' | undefined} row the invite with that code, if there is one
 * @returns {Invite}
 */
export function inviteOf(code, row) {
  if (!code) return { state: 'none' };
  if (!row) return { state: 'unknown' };
  return row.used_by ? { state: 'used', by: row.used_by } : { state: 'open' };
}

/* ------------------------------------------------------------------ decisions of the shop */

/**
 * Tables of what the shop's admins may decide, each with the states it may be
 * decided in.
 * @template {Machine} M
 * @typedef {{ [T in State<M>]?: readonly Before<M, T>[] }} Decisions
 */

/** What an admin records of a payment settled by hand. */
export const SETTLEMENTS = /** @satisfies {Decisions<'payment'>} */ (/** @type {const} */ ({
  paid_out: ['payout_due', 'paid'],
  refunded: ['refund_due', 'paid'],
}));

export const CLAIM_DECISIONS = /** @satisfies {Decisions<'claim'>} */ (/** @type {const} */ ({
  approved: ['open'],
  refused: ['open'],
  ended: ['approved'],
}));

/** Approving again a list that is approved adds its next books. */
export const LIST_DECISIONS = /** @satisfies {{ approved: readonly (Before<'list', 'approved'> | 'approved')[], refused: readonly Before<'list', 'refused'>[] }} */ (/** @type {const} */ ({
  approved: ['open', 'approved'],
  refused: ['open'],
}));

/**
 * The decision with this name, or null.
 * @template {Record<string, readonly string[]>} D
 * @param {D} decisions
 * @param {string} name
 * @returns {(keyof D & string) | null}
 */
export function decision(decisions, name) {
  return Object.hasOwn(decisions, name) ? name : null;
}

/**
 * A decision on something in this state, or null if it is too late for it.
 * @template {Record<string, readonly string[]>} D
 * @template {keyof D & string} T
 * @param {D} decisions
 * @param {T} to
 * @param {string} from as the row has it
 * @returns {{ [K in T]: { to: K, from: D[K][number] } }[T] | null}
 */
export function decide(decisions, to, from) {
  return decisions[to].includes(from) ? { to, from } : null;
}

/* ------------------------------------------------------------------ lines of a list */

/** @typedef {{ state: 'new' }} NewLine */
/** @typedef {{ state: 'have', book: any, guess?: true, fills?: { description: boolean, contributors: string[] } }} HaveLine */
/** @typedef {{ state: 'similar', similar: any[], repeats?: number }} SimilarLine */
/** @typedef {{ state: 'error', error: string }} ErrorLine */
/** @typedef {{ state: 'waiting', sent?: true, cover?: string }} WaitingLine `cover` names the picture kept for it */
/** @typedef {{ state: 'added', id: string }} AddedLine */
/** @typedef {Omit<HaveLine, 'state'> & { state: 'filled' }} FilledLine */
/** @typedef {NewLine | HaveLine | SimilarLine | ErrorLine | WaitingLine | AddedLine | FilledLine} Line */

/**
 * A new line once its book is in the catalogue.
 * @param {NewLine} line
 * @param {string} id
 * @returns {AddedLine}
 */
export function added(line, id) {
  return { state: step('line', line.state, 'added'), id };
}

/**
 * A new line once this request put it with those waiting for the shop.
 * @param {NewLine} line
 * @returns {WaitingLine}
 */
export function sent(line) {
  return { state: step('line', line.state, 'waiting'), sent: true };
}

/**
 * A book the catalogue has, once what it lacked is filled in.
 * @param {HaveLine} line
 * @returns {FilledLine}
 */
export function filled(line) {
  return { ...line, state: step('line', line.state, 'filled') };
}
