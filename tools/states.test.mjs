/**
 * The steps between states: what states.js and shelf-scan.js do when they run.
 * Run: npm run test:states
 *
 * Which steps compile is `npm run typecheck`. The last part looks through the
 * text of files that are not checked, for a state set without either of them:
 * it finds the ways one is written today, not every way one could be.
 */
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import {
  added, always, change, changeRow, CLAIM_DECISIONS, COPY_EDITS, copyEdit, copyPatch, decide, decision, filled, inviteOf, LIST_DECISIONS, listedStatus, orderAction, orderMove, paymentLanded, refundTrouble,
  sent, SETTLEMENTS, start, step, unguarded,
} from '../workers/search/states.js';

const require = createRequire(import.meta.url);
const ShelfScan = require('../site/shelf-scan.js');
const BookList = require('../site/book-list.js');
const read = (path) => fs.readFileSync(new URL('../' + path, import.meta.url), 'utf8');

let failures = 0;
function check(name, ok, got) {
  if (!ok) failures++;
  console.log((ok ? 'PASS' : 'FAIL') + ' — ' + name + (ok ? '' : '\n       ' + JSON.stringify(got)));
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const throws = (run, why = /no step from/) => { try { run(); return false; } catch (e) { return why.test(e.message); } };

/* ---- as SQL ---- */
const is = (name, got, want) => check(name, same(got, want), got);
is('a step as SQL', change('order', 'accepted', 'cancelled').sql(['updated_at = ?'], 'id = ? AND '),
  "UPDATE requests SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'accepted'");
is('from several states, and with more to ask', change('copy', ['available', 'reserved'], 'gone').sql([], '', ' AND uid = ?'),
  "UPDATE copies SET status = 'gone' WHERE status IN ('available', 'reserved') AND uid = ?");
is('without a guard', [always('copy', 'hidden', [], 'id = ?'), unguarded('account', 'active', 'suspended', ['updated_at = ?'], 'uid = ?')],
  ["UPDATE copies SET status = 'hidden' WHERE id = ?", "UPDATE users SET status = 'suspended', updated_at = ? WHERE uid = ?"]);
is('in the table that is named', change('claim', 'open', 'ended').sql([], '', '', 'author_claims'), "UPDATE author_claims SET status = 'ended' WHERE status = 'open'");

const db = { prepare: (sql) => ({ bind: (...values) => [sql, values] }) };
is('with its states bound, in the order of the question marks',
  changeRow(db, 'payment', { from: 'paid', to: 'refunded' }, ['settled_at = ?', 'settled_ref = ?'], ['now', 'ref'], 'id = ? AND ', ['p1']),
  ['UPDATE payments SET status = ?, settled_at = ?, settled_ref = ? WHERE id = ? AND status = ?', ['refunded', 'now', 'ref', 'p1', 'paid']]);
is('a sold book has a state', changeRow(db, 'sold', { from: 'ask', to: 'keep' }, [], [], '', []), ['UPDATE sold_books SET state = ? WHERE state = ?', ['keep', 'ask']]);
is('and a claim its table', changeRow(db, 'claim', { from: 'open', to: 'approved' }, [], [], '', [], 'publisher_claims')[0], 'UPDATE publisher_claims SET status = ? WHERE status = ?');

check('a step that is not there throws, for code without types', throws(() => change('order', 'posted', 'cancelled')) &&
  throws(() => change('order', ['accepted', 'posted'], 'cancelled')) && throws(() => always('copy', 'available', [], '')) &&
  throws(() => unguarded('account', 'suspended', 'active', [], '')) && throws(() => changeRow(db, 'payment', { from: 'refund_due', to: 'paid_out' }, [], [], '', [])) &&
  throws(() => step('payment', 'refund_due', 'paid_out')) && throws(() => step('order', 'constructor', 'accepted')));
check('nor from no state at all', throws(() => change('order', [], 'cancelled')));
check('nor in a table without the state', [undefined, 'users'].every((t) => throws(() => change('claim', 'open', 'ended').sql([], '', '', t), /no table/)) &&
  throws(() => always('copy', 'hidden', [], '', 'users'), /no table/));
// SQLite keeps the last of two values for a column, so this would win.
const again = (column) => [[column + " = 'x'"], [column + ' = ?'], ['updated_at = ?', column + ' = ?'], ['updated_at = ?, ' + column + " = 'x'"], [column.toUpperCase() + ' = ?'], ', ' + column + ' = ?'];
const setters = [
  ['status', (set) => change('payment', 'payout_due', 'paid_out').sql(set, 'id = ?')],
  ['status', (set) => changeRow(db, 'payment', { from: 'paid', to: 'refunded' }, set, ['paid_out'], '', [])],
  ['state', (set) => changeRow(db, 'sold', { from: 'ask', to: 'keep' }, set, ['remove'], '', [])],
  ['status', (set) => always('copy', 'gone', set, 'id = ?')],
  ['status', (set) => unguarded('account', 'active', 'suspended', set, 'uid = ?')],
];
const passed = setters.flatMap(([column, run], i) => again(column).filter((set) => !throws(() => run(set), /no assignment/)).map((set) => [i, set]));
check('what else is set is never the state again', !passed.length, passed);
const allowed = [.../'([^']+ = [^']*(?:'')?)'|"([^"]+)"/g[Symbol.matchAll](/const ASSIGNMENTS = [\s\S]*?\n\}\)\);/.exec(read('workers/search/states.js'))[0])].map((m) => m[1] || m[2]);
check('nor is it among what may be set', allowed.length > 25 && !allowed.some((one) => /stat(e|us)|,/i.test(one)), allowed);
is('what a seller writes of a copy', changeRow(db, 'copy', { from: 'available', to: 'gone' }, [...COPY_EDITS.map(copyEdit), 'updated_at = ?'], ['good', 5, 'n', 'now'], 'id = ? AND ', ['c1']),
  ['UPDATE copies SET status = ?, condition = ?, price = ?, note = ?, updated_at = ? WHERE id = ? AND status = ?', ['gone', 'good', 5, 'n', 'now', 'c1', 'available']]);
is('and the two states they may ask for', ['available', 'gone', 'availble', 'reserved', 'hidden', '', null, ['gone']].map(listedStatus), ['available', 'gone', null, null, null, null, null, null]);
check('a new row has a state to start in', start('order', 'accepted') === 'accepted' && start('list', 'approved') === 'approved' &&
  throws(() => start('order', 'asked'), /none starts as/) && throws(() => start('payment', 'paid'), /none starts as/));

/* ---- orders ---- */
const STATUSES = ['asked', 'accepted', 'posted', 'received', 'declined', 'cancelled'];
// Written out, so that a change to the table has to be made here too.
const MOVES = {
  accept: { seller: { asked: 'accepted' } },
  decline: { seller: { asked: 'declined' } },
  cancel: { buyer: { asked: 'cancelled', accepted: 'cancelled' }, seller: { asked: 'cancelled', accepted: 'cancelled' } },
  gone: { seller: { asked: 'declined', accepted: 'cancelled' } },
  posted: { seller: { accepted: 'posted' } },
  received: { buyer: { accepted: 'received', posted: 'received' } },
};
const wrong = [];
for (const action of Object.keys(MOVES)) {
  for (const role of ['buyer', 'seller', null]) {
    for (const status of [...STATUSES, 'constructor', '']) {
      const may = MOVES[action][role];
      const want = !may ? 'role' : Object.hasOwn(may, status) ? may[status] : 'status';
      const got = orderMove(action, role, status);
      if ((got.ok ? got.to : got.why) !== want || (got.ok && (got.from !== status || got.role !== role || got.action !== action))) wrong.push([action, role, status, got]);
    }
  }
}
check('who may do what to an order, and when', !wrong.length, wrong);
check('only those actions', Object.keys(MOVES).every((a) => orderAction(a) === a) && !orderAction('refund') && !orderAction('constructor') && !orderAction(''));

/* ---- the rest of the Worker ---- */
const patches = ['available', 'reserved', 'gone', 'hidden'].map((s) => [undefined, 'available', 'gone', 'gone+keep'].map((w) => {
  const p = copyPatch(s, w === 'gone+keep' ? 'gone' : w, w === 'gone+keep');
  return p.ok ? p.how : p.why;
}).join());
check('changes to a copy', same(patches, ['edit,edit,edit,edit', 'ordered,ordered,cancel,ordered', 'unlisted,unlisted,nothing,nothing', 'hidden,hidden,hidden,hidden']), patches);
check('money for an order called off goes back', ['cancelled', 'declined'].every((s) => same(paymentLanded(s), { from: 'pending', to: 'refund_due', tells: 'buyer' })));
check('any other is the seller\'s', ['asked', 'accepted', 'posted', 'received', undefined].every((s) => same(paymentLanded(s), { from: 'pending', to: 'paid', tells: 'seller' })));
const decided = (table, states) => Object.fromEntries(Object.keys(table).map((to) => [to, states.filter((s) => decide(table, to, s)).join()]));
check('payments settled by hand', same(decided(SETTLEMENTS, ['pending', 'paid', 'payout_due', 'paid_out', 'refund_due', 'refunded']), { paid_out: 'paid,payout_due', refunded: 'paid,refund_due' }));
check('claims decided', same(decided(CLAIM_DECISIONS, ['open', 'approved', 'refused', 'ended']), { approved: 'open', refused: 'open', ended: 'approved' }));
check('lists decided', same(decided(LIST_DECISIONS, ['open', 'approved', 'refused', 'hidden']), { approved: 'open,approved', refused: 'open' }));
check('no other decision', !decision(SETTLEMENTS, 'pending') && !decision(CLAIM_DECISIONS, 'toString') && !decision(LIST_DECISIONS, ''));
check('lines of a list, as the site gets them', same([added({ state: 'new' }, 'x:1'), sent({ state: 'new' }), filled({ state: 'have', book: 1, guess: true })],
  [{ state: 'added', id: 'x:1' }, { state: 'waiting', sent: true }, { state: 'filled', book: 1, guess: true }]));
check('a line is not taken twice', throws(() => added({ state: 'have', book: 1 }, 'x:1')) && throws(() => sent(sent({ state: 'new' }))) && throws(() => filled({ state: 'new' })));

is('invites', [inviteOf('', null), inviteOf('x', null), inviteOf('x', { used_by: null }), inviteOf('x', { used_by: 'u1' })],
  [{ state: 'none' }, { state: 'unknown' }, { state: 'open' }, { state: 'used', by: 'u1' }]);
is('a refund that left nothing to name', [refundTrouble(false), refundTrouble(true)], ['error', 'unknown']);

/* ---- the site ---- */
const settled = ['new', 'have', 'similar', 'error', 'waiting', 'added', 'filled'].filter((state) => BookList.settled({ state }));
check('which lines are not sent again', same(settled, ['have', 'added', 'filled']) && BookList.settled({ state: 'waiting', sent: true }), settled);

const marketJs = read('site/market.js');
/** The object literal given to `name`, on its own. */
const table = (name) => vm.runInNewContext('(' + new RegExp('var ' + name + ' = (\\{[\\s\\S]*?\\n  \\});').exec(marketJs)[1] + ')');
const offered = Object.entries(table('NEXT')).flatMap(([role, by]) => Object.entries(by).flatMap(([status, actions]) => actions.map(([action]) => [action, role, status])));
const refused = offered.filter(([action, role, status]) => !orderAction(action) || !orderMove(action, role, status).ok);
check('every button on an order is a step the Worker allows', offered.length === 9 && !refused.length, [offered.length, refused]);
const source = read('workers/search/states.js');
const statesOf = (machine) => [...new RegExp('\\n  ' + machine + ': \\{([\\s\\S]*?)\\n  \\}').exec(source)[1].matchAll(/^ {4}(\w+): \[/gm)].map((m) => m[1]).sort();
check('every status has its words', same(Object.keys(table('REQUEST_STATUS')).sort(), statesOf('order')) && same(Object.keys(table('PAYMENT_STATUS')).sort(), statesOf('payment')));

/* ---- a scan ---- */
const { EVENTS, on, START, STEPS } = ShelfScan;
const logged = [];
/** on(), and whether it had anything to say. */
const hear = (kind, event, now) => {
  const before = console.error;
  let said = false;
  console.error = (text) => { said = true; logged.push(text); };
  try { return [on(kind, event, now), said]; } finally { console.error = before; }
};
const ANY = 'intro busy books which lost strips';
// Written out as well: what happens, from where, and to what. '-' is ''.
const HAPPENS = {
  view: { photo: [ANY, 'busy'], none: ['which', 'busy'], shelf: ['intro busy strips', 'books'], several: ['intro busy strips', 'which'], lost: [ANY, 'lost'], cut: [ANY, 'strips'], open: [ANY, 'intro'] },
  ocr: { offer: ['absent', 'offered'], load: ['offered failed', 'loading'], loaded: ['loading', 'ready'], broke: ['loading', 'failed'] },
  strip: { take: ['pending skipped done', 'done'], skip: ['pending skipped done', 'skipped'], undo: ['done', 'pending'] },
  book: {
    find: ['- failed unsaved saving looking', 'looking'], found: ['- failed unsaved saving looking', '-'], unfound: ['- failed unsaved saving looking', 'failed'],
    save: ['- failed unsaved', 'saving'], saved: ['- failed unsaved saving looking', '-'], unsaved: ['- failed unsaved saving looking', 'unsaved'],
  },
  cover: {
    unnumbered: ['ready', 'look'], repeated: ['ready', 'wrong'], read: ['look check saved wrong', 'check'], unreadable: ['look check saved wrong', 'wrong'],
    sent: ['ready check wrong', 'saved'], refused: ['ready check wrong', 'wrong'],
  },
};
const word = (s) => (s === '-' ? '' : s);
const off = [];
for (const [kind, events] of Object.entries(HAPPENS)) {
  if (!same(Object.keys(events).sort(), Object.keys(EVENTS[kind]).sort())) off.push(kind);
  for (const [event, [from, to]] of Object.entries(events)) {
    const listed = from.split(' ').map(word);
    for (const now of Object.keys(STEPS[kind])) {
      if (!same(hear(kind, event, now), [word(to), !listed.includes(now)])) off.push([kind, event, now]);
    }
  }
}
check('what happens in a scan, from every state', same(Object.keys(HAPPENS), Object.keys(STEPS)) && !off.length, off);
check('a step that is not listed is shown, and logged', same(hear('book', 'save', 'looking'), ['saving', true]) && logged.at(-1) === "scan: no book from 'looking' to 'saving'", logged.at(-1));
const idle = Object.entries(STEPS).flatMap(([kind, by]) => Object.entries(by).flatMap(([from, to]) => to.map((t) => [kind, from, t])))
  .filter(([kind, from, to]) => !Object.values(EVENTS[kind]).some((e) => e.to === to && e.from.includes(from)));
check('every step in the table can happen', !idle.length, idle);
is('what each starts as', START, { view: 'intro', ocr: 'absent', strip: 'pending', book: 'looking', cover: 'ready' });

/** The states a run of events goes through, or what was not expected. */
const run = (kind, now, ...events) => events.map((event) => { const [to, said] = hear(kind, event, now); now = to; return said ? 'not from there' : to; });
is('a book looked for again while it is saved, answered in either order',
  [run('book', '', 'save', 'find', 'saved', 'found'), run('book', '', 'save', 'find', 'unsaved', 'found'), run('book', '', 'save', 'find', 'found', 'unsaved')],
  [['saving', 'looking', '', ''], ['saving', 'looking', 'unsaved', ''], ['saving', 'looking', '', 'unsaved']]);
is('a photo cut into strips while it is read', run('view', 'intro', 'photo', 'cut', 'shelf', 'photo', 'lost', 'photo', 'several', 'none', 'open'),
  ['busy', 'strips', 'books', 'busy', 'lost', 'busy', 'which', 'busy', 'intro']);

/* ---- a state set some other way, in the text ---- */
const raw = [];
const said = [];
for (const file of ['site/app.js', 'site/market.js']) {
  const text = read(file);
  for (const [, kind, event, now] of text.matchAll(/\bscanStep\('(\w+)', '(\w+)', ([\w.]+)\)/g)) said.push([kind, event, now]);
  for (const [, event, now] of text.matchAll(/\bcoverStep\('(\w+)', ([\w.]+)\)/g)) said.push(['cover', event, now]);
  for (const [line] of text.matchAll(/^.*\b(\w+\.state|scan\.view) = (?!(scanStep|coverStep|scanStart)\().*$/gm)) raw.push(line.trim());
}
const unheard = said.filter(([kind, event]) => !EVENTS[kind] || !EVENTS[kind][event]);
check('app.js and market.js name events there are', said.length > 0 && !unheard.length, unheard);
const silent = ['view', 'strip', 'book', 'cover'].flatMap((kind) => Object.keys(EVENTS[kind]).filter((event) => !said.some((s) => s[0] === kind && s[1] === event)).map((event) => [kind, event]));
check('and every one of them', !silent.length, silent);
// Lines of a list: one whose ISBN is lost, and what the API answered.
is('no state of theirs is set otherwise', raw.sort(), ["row.state = 'error';", 'row.state = result.state;']);

/* ---- files of two versions at once ---- */
// The browser may hold an older shelf-scan.js or book-list.js than app.js and
// market.js. These run the helpers as they are written there, as plain scripts.
/** A function or a variable of a file's own, as text. */
const piece = (file, name) => new RegExp('\\n  (function ' + name + '\\([\\s\\S]*?\\n  \\}|var ' + name + ' = (.*;|\\{\\n[\\s\\S]*?\\n  \\};))(?=\\n)').exec(read(file))[0];
const APP = ['SCAN_START', 'SCAN_STEPS', 'scanStart', 'scanStep', 'cutStrips'];
const MARKET = ['COVER_START', 'COVER_STEPS', 'coverStart', 'coverStep', 'lineSettled'];
/** A page with these scripts, in this order, and then those helpers. */
function page(scripts, file, names) {
  const errors = [];
  const box = vm.createContext({ console: { error: (text) => errors.push(text) } });
  box.window = box;
  for (const script of scripts) vm.runInContext(script, box);
  vm.runInContext(names.map((name) => piece(file, name)).join('\n'), box);
  return { box, errors, run: (code) => JSON.parse(JSON.stringify(vm.runInContext(code, box))) };
}
const NOW = read('site/shelf-scan.js');
// What the one before had of this: no steps, and strips without a state.
const BEFORE = 'window.ShelfScan = { split: function () { return [{ index: 0 }, { index: 1 }]; } };';
const versions = { now: [NOW], before: [BEFORE], 'not loaded': [] };

const plain = page([NOW, read('site/book-list.js')], 'site/market.js', MARKET);
check('both files are plain scripts too', plain.run("[typeof ShelfScan.on, ShelfScan.START.strip, typeof BookList.settled, typeof module]").join() === 'function,pending,function,undefined');

const fallback = { ...page([], 'site/app.js', APP).run('SCAN_STEPS'), cover: page([], 'site/market.js', MARKET).run('COVER_STEPS') };
const leads = (kind) => Object.fromEntries(Object.entries(EVENTS[kind]).map(([event, e]) => [event, e.to]).sort());
const astray = Object.keys(fallback).filter((kind) => !same(Object.fromEntries(Object.entries(fallback[kind]).sort()), leads(kind)));
check('what app.js and market.js fall back on leads where EVENTS does', same(Object.keys(fallback).sort(), ['book', 'cover', 'strip', 'view']) && !astray.length, astray);
is('and starts where START does', [page([], 'site/app.js', APP).run('SCAN_START'), page([], 'site/market.js', MARKET).run('COVER_START')], [{ strip: START.strip, book: START.book }, START.cover]);

for (const [version, scripts] of Object.entries(versions)) {
  const app = page(scripts, 'site/app.js', APP);
  const market = page(scripts, 'site/market.js', MARKET);
  const got = [
    app.run("[scanStart('strip'), scanStart('book'), scanStep('book', 'save', ''), scanStep('book', 'found', 'saving'), scanStep('view', 'cut', 'busy'), scanStep('strip', 'undo', 'done')]"),
    market.run("[coverStart(), coverStep('unnumbered', 'ready'), coverStep('read', 'saved'), coverStep('sent', 'check')]"),
  ];
  check('a scan goes the same way with shelf-scan.js ' + version, same(got, [['pending', 'looking', 'saving', '', 'strips', 'pending'], ['ready', 'look', 'check', 'saved']]) &&
    !app.errors.length && !market.errors.length, [got, app.errors, market.errors]);
  // Two answers that cross, as above, each through the page's own helper.
  const crossed = app.run("['save', 'find', 'found', 'unsaved'].reduce(function (all, event) { return all.concat(scanStep('book', event, all[all.length - 1])); }, [''])");
  check('and so do two answers that cross', same(crossed, ['', 'saving', 'looking', '', 'unsaved']) && !app.errors.length, crossed);
}
const cut = (scripts) => {
  const app = page(scripts, 'site/app.js', APP);
  vm.runInContext("var drawn = 0; function renderScan() { drawn++; } var scan = { view: 'busy', prepared: { gray: [], width: 9, height: 9 }, sensitivity: 1 };", app.box);
  return app.run('cutStrips(); [scan.strips.map(function (s) { return [s.state, s.book, s.candidates]; }), scan.view, scan.current, drawn]');
};
const spines = [[['pending', null, null], ['pending', null, null]], 'strips', 0, 1];
is('a photo is cut into strips still to be answered, by an older shelf-scan.js', cut([BEFORE]), spines);
// This one's splitter and canvas are not here: a stand-in for each.
is('and by this one', cut(["function splitSpines() { return { strips: [{ x0: 0, x1: 4, width: 4 }, { x0: 4, x1: 9, width: 5 }] }; }" +
  " var pencil = { scale: function () {}, translate: function () {}, drawImage: function () {} };" +
  " var document = { createElement: function () { return { getContext: function () { return pencil; }, toDataURL: function () { return ''; } }; } };", NOW,
  "var realSplit = ShelfScan.split; ShelfScan.split = function (p, o) { p.canvas = { width: 9, height: 9 }; return realSplit(p, o); };"]), spines);

const answers = [...['new', 'have', 'similar', 'error', 'waiting', 'added', 'filled'].map((state) => ({ state })), { state: 'waiting', sent: true }];
const sentBy = (script) => page([script], 'site/market.js', MARKET).run('(' + JSON.stringify(answers) + ').map(lineSettled)');
is('a line is sent again or not, whichever book-list.js there is', [sentBy(read('site/book-list.js')), sentBy('var BookList = {};')],
  Array(2).fill([false, true, false, false, false, true, true, true]));

// Only the helpers may ask these of the other files.
const without = (file, names) => names.reduce((text, name) => text.replace(piece(file, name), ''), read(file));
check('nothing else asks for what an older file lacks', ![without('site/app.js', APP.slice(0, 4)), without('site/market.js', MARKET)]
  .some((text) => /ShelfScan\.(on|after|START|EVENTS|STEPS)\b|BookList\.settled/.test(text)));

/* ---- the OCR engine ---- */
{
  const { box, errors } = page([NOW], 'site/app.js', APP);
  const Ocr = box.ShelfScan.Ocr;
  const tags = [];
  box.document = { createElement: () => ({}), head: { appendChild: (tag) => tags.push(tag) } };
  const states = [Ocr.state];
  await Ocr.load().catch(() => states.push('no engine'));
  Ocr.configure({ script: 'ocr.js' });
  states.push(Ocr.state);
  const first = Ocr.load();
  check('asked for twice, the engine is loaded once', first === Ocr.load() && tags.length === 1);
  states.push(Ocr.state);
  tags[0].onload(); // with nothing usable in it
  await first.catch(() => states.push(Ocr.state));
  box.Tesseract = { createWorker: async () => 'worker' };
  const second = Ocr.load();
  states.push(Ocr.state);
  states.push(await second, Ocr.state);
  check('it loads, fails, and loads again', same(states, ['absent', 'no engine', 'offered', 'loading', 'failed', 'loading', 'worker', 'ready']) && !errors.length, [states, errors]);
}

/* ---- the Worker's SQL ---- */
// The Worker's SQL is in states.js. A status by any other name is a table's
// that is not there: what became of a transfer or a refund.
const files = fs.readdirSync(new URL('../workers/search/', import.meta.url)).filter((f) => /\.js$/.test(f) && f !== 'states.js');
const written = files.flatMap((f) => [...read('workers/search/' + f).matchAll(/UPDATE (\w+) SET ((?!WHERE)[^"'`])*\b(status|state) = ('|\?)/g)].map((m) => [f, m[1]]));
const TABLES = ['requests', 'copies', 'payments', 'publisher_claims', 'author_claims', 'member_lists', 'users', 'reports', 'community_docs', 'sold_books'];
check('nor is one in SQL outside states.js', files.length > 20 && !written.some(([, table]) => TABLES.includes(table)), written);

console.log(failures ? '\n' + failures + ' failed' : '\nall good');
process.exit(failures ? 1 : 0);
