/** The same as states.fixture.ts, for the states of the site's own pages. */
import { fillsOf } from '../workers/search/books.js';
import { paymentNews } from '../workers/search/news.js';
import { note } from '../workers/search/refunds.js';
import { checkCode, sendCode } from '../workers/search/signin.js';
import { answerSold } from '../workers/search/sold.js';
import type { CopyEdit } from '../workers/search/market.js';
import { added, filled } from '../workers/search/states.js';
import BookList from '../site/book-list.js';
import ShelfScan from '../site/shelf-scan.js';

const { after, Ocr, on } = ShelfScan;
declare const env: any;
declare const spine: 'pending' | 'done';

/* ---- a scan: what may happen, as EVENTS is held to it ---- */
after('view', { from: ['intro', 'busy', 'books', 'which', 'lost', 'strips'], to: 'busy' }, 'busy');
// @ts-expect-error one book is not turned into a shelf without a new photo
after('view', { from: ['which'], to: 'books' }, 'which');
// @ts-expect-error no such page
after('view', { from: ['busy'], to: 'found' }, 'busy');
after('ocr', { from: ['offered', 'failed'], to: 'loading' }, 'offered');
// @ts-expect-error an engine nobody offered cannot be loaded
after('ocr', { from: ['absent'], to: 'loading' }, 'absent');
// @ts-expect-error one that works does not fail afterwards
after('ocr', { from: ['loading', 'ready'], to: 'failed' }, 'loading');
after('strip', { from: ['done'], to: 'pending' }, 'done');
// @ts-expect-error only a spine with a book is undone
after('strip', { from: ['skipped'], to: 'pending' }, 'skipped');
// @ts-expect-error it happens to something
after('strip', { from: [], to: 'done' }, 'done');
after('book', { from: ['saving', 'looking'], to: 'looking' }, 'saving'); // looked for again while it is saved
after('book', { from: ['looking'], to: 'unsaved' }, 'looking'); // and the saving fails after that
// @ts-expect-error a book still looked for cannot be saved
after('book', { from: ['', 'looking'], to: 'saving' }, '');
after('cover', { from: ['ready', 'check'], to: 'saved' }, 'ready');
// @ts-expect-error a cover is not sent before anyone knows whose it is
after('cover', { from: ['look'], to: 'saved' }, 'look');
// @ts-expect-error one with its ISBN is not read
after('cover', { from: ['ready'], to: 'check' }, 'ready');
// @ts-expect-error the step is one, but the spine is not where it starts
after('strip', { from: ['done'], to: 'pending' }, 'skipped');
// @ts-expect-error nor may it be somewhere else
after('strip', { from: ['done'], to: 'pending' }, spine);
const undone: 'pending' = after('strip', { from: ['done'], to: 'pending' }, 'done');
declare const either: { from: readonly ['done'], to: 'pending' } | { from: readonly ['pending', 'done'], to: 'skipped' };
after('strip', either, 'done'); // both can happen
// @ts-expect-error only one of the two can
after('strip', either, 'pending');
declare const retrying: boolean;
const oneOf = retrying ? ['failed'] as const : ['offered'] as const;
// @ts-expect-error it may be the other list
after('ocr', { from: oneOf, to: 'loading' }, 'offered');
// @ts-expect-error and so it may here
after('ocr', { from: oneOf, to: 'loading' }, 'failed');
const shared = retrying ? ['failed', 'offered'] as const : ['offered'] as const;
after('ocr', { from: shared, to: 'loading' }, 'offered'); // in both lists
// @ts-expect-error only in one of the two
after('ocr', { from: shared, to: 'loading' }, 'failed');
declare const listed: 'offered' | 'failed';
// @ts-expect-error the one listed may be the other
after('ocr', { from: [listed], to: 'loading' }, 'offered');
after('ocr', { from: [listed, 'offered'], to: 'loading' }, 'offered'); // listed whatever the first is
// @ts-expect-error the first may not be it
after('ocr', { from: [listed, 'offered'], to: 'loading' }, 'failed');

/* ---- and saying that it did ---- */
// @ts-expect-error it may be loaded already, or not be offered
on('ocr', 'load', Ocr.state);
if (Ocr.state === 'offered' || Ocr.state === 'failed') Ocr.state = on('ocr', 'load', Ocr.state);
// @ts-expect-error no such state
Ocr.state = 'broken';
// @ts-expect-error a spine's state is not the engine's
Ocr.state = on('strip', 'take', 'pending');
// @ts-expect-error no such event
on('book', 'savd', '');
// @ts-expect-error nor for this
on('book', 'photo', '');
// @ts-expect-error nor such a state to be in
on('book', 'save', 'lost');
const saving: 'saving' = on('book', 'save', '');
// @ts-expect-error only a spine with a book is undone
on('strip', 'undo', 'pending');
// @ts-expect-error nor one that may have none
on('strip', 'undo', spine);
on('strip', 'skip', spine);
// @ts-expect-error a book still looked for cannot be saved
on('book', 'save', 'looking');
// @ts-expect-error an engine nobody loaded is not ready
on('ocr', 'loaded', 'absent');
// @ts-expect-error a cover that is being read has not been sent
on('cover', 'sent', 'look');
on('book', 'saved', 'looking'); // looked for again while it was saved
declare const saveOrFind: 'save' | 'find';
on('book', saveOrFind, 'failed'); // both can happen
// @ts-expect-error only one of the two can
on('book', saveOrFind, 'saving');

/* ---- what a seller changes of a copy ---- */
const withdrawn: CopyEdit = { price: null, status: 'gone' };
// @ts-expect-error misspelt
const relisted: CopyEdit = { status: 'availble' };
// @ts-expect-error not theirs to set
const reserved: CopyEdit = { status: 'reserved' };

/* ---- signing in ---- */
const mail = await sendCode(env, '');
// @ts-expect-error a code that was not sent has no id
mail.id;
if (mail.sent) mail.id;
const typed = await checkCode(env, '', '');
// @ts-expect-error it may have expired
'left' in typed;
if (typed && 'left' in typed) {
  typed.left;
  // @ts-expect-error a wrong code signs nobody in
  typed.oobCode;
}
if (typed && 'oobCode' in typed) typed.email;

/* ---- what became of a refund ---- */
note(env, 'p1', { refund: 'rf_1', status: 'SETTLED' }, null, '');
note(env, 'p1', { refund: null, status: 'unknown' }, 'no answer', '');
// @ts-expect-error a word of ours, misspelt
note(env, 'p1', { refund: null, status: 'unkown' }, 'no answer', '');

/* ---- filling in what a book lacks ---- */
const [fill] = await fillsOf(env, {}, [], []);
filled(fill.line);
// @ts-expect-error a book the catalogue has is not added again
added(fill.line, 'community:1');

/* ---- an uploaded list ---- */
BookList.settled({ state: 'waiting', sent: true });
// @ts-expect-error a line the API never answers
BookList.settled({ state: 'sent' });
// @ts-expect-error only a waiting line says it was sent
BookList.settled({ state: 'new', sent: true });

/* ---- the Worker's helpers that take a state ---- */
paymentNews(env, 'buyer', '', 'p1', 'refunded', 'settled_at');
// @ts-expect-error an order's status is not a payment's
paymentNews(env, 'buyer', '', 'p1', 'cancelled', 'updated_at');
answerSold(env, 'u1', 'r1', [], 'keep', '');
// @ts-expect-error to ask is no answer
answerSold(env, 'u1', 'r1', [], 'ask', '');
