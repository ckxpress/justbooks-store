// End-to-end test of the marketplace API against a real SQLite with the real
// D1 schema, and real RS256 tokens checked by the real verifier — only the
// key server is stubbed. Run: npm run test:market (Node 22+, for node:sqlite).
import { orderMove, start, step } from './states.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import worker from './index.js';
import { resetKeyCache, JWKS_URL } from './auth.js';
import { fpsRouting } from './pay.js';
import { COMMUNITY_ROWID_BASE } from './record.js';
import Corrections from '../../tools/lib/corrections.js';
import UserUrl from '../../site/user-url.js';
import Tokenize from '../../site/tokenize.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..');
globalThis.caches = { default: { match: async () => null, put: async () => {} } };

/* ------------------------------------------------ a D1 over node:sqlite */

// Whether it is the Worker that writes, and not a test setting something up.
let worked = false;
function d1(db) {
  const working = (run) => { worked = true; try { return run(); } finally { worked = false; } };
  const norm = (v) => (v === undefined ? null : v);
  const stmt = (sql, params) => ({
    sql,
    params,
    bind: (...p) => stmt(sql, p.map(norm)),
    async all() {
      const s = db.prepare(sql);
      const results = /^\s*(SELECT|WITH)/i.test(sql) ? s.all(...(params || [])) : (working(() => s.run(...(params || []))), []);
      return { results, meta: { rows_read: 0 } };
    },
    async first(col) {
      const row = db.prepare(sql).get(...(params || []));
      if (!row) return null;
      return col === undefined ? row : row[col];
    },
    async run() {
      const r = working(() => db.prepare(sql).run(...(params || [])));
      return { meta: { changes: r.changes } };
    },
    _exec() {
      const s = db.prepare(sql);
      if (/^\s*(SELECT|WITH)/i.test(sql)) return { results: s.all(...(params || [])) };
      working(() => s.run(...(params || [])));
      return { results: [] };
    },
  });
  return {
    prepare: (sql) => stmt(sql, []),
    async batch(list) {
      db.exec('BEGIN');
      try {
        const out = list.map((s) => s._exec());
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

const SF = JSON.parse(fs.readFileSync(path.join(root, 'site', 'data', 'sf-points.json'), 'utf8')).points;

const db = new DatabaseSync(':memory:');
for (const f of ['schema.sql', 'migrate.sql', 'indexes.sql', 'marketplace.sql']) {
  db.exec(fs.readFileSync(path.join(root, 'tools', 'd1', f), 'utf8'));
}
// Every state the Worker gives a row in these tests, by the step it was.
const stepped = new Map();
db.function('stepped', (machine, from, to) => {
  if (worked && from !== to) stepped.set([machine, from, to].join(' '), [machine, from, to]);
  return null;
});
for (const [machine, table, column = 'status'] of [
  ['order', 'requests'], ['copy', 'copies'], ['payment', 'payments'], ['claim', 'publisher_claims'], ['claim', 'author_claims'], ['list', 'member_lists'],
  ['account', 'users'], ['report', 'reports'], ['record', 'community_docs'], ['sold', 'sold_books', 'state'],
]) {
  db.exec(`CREATE TRIGGER made_${table} AFTER INSERT ON ${table} BEGIN SELECT stepped('${machine}', NULL, NEW.${column}); END;
    CREATE TRIGGER stepped_${table} AFTER UPDATE ON ${table} BEGIN SELECT stepped('${machine}', OLD.${column}, NEW.${column}); END`);
}
// One registry record, the way an import leaves it.
db.exec(`INSERT INTO books (rowid, id, dataset, title, title_display, zh_first, authors, publisher, year, isbn, language)
  VALUES (7, 'hkpl-2025:1', 'hkpl-2025', '香港文學史', '香港文學史', 0, '陳國球', '商務', 2025, '9789620701238', 'zh')`);
db.exec("INSERT INTO facet_counts VALUES ('', 'dataset', 'hkpl-2025', 1)");

/* ------------------------------------------------ tokens */

const PROJECT = 'jimbocho-test';
const { publicKey, privateKey } = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true, ['sign', 'verify']
);
const jwk = { ...(await crypto.subtle.exportKey('jwk', publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
let keyFetches = 0;
const fakeFetch = async (url) => {
  if (url !== JWKS_URL) throw new Error('unexpected fetch ' + url);
  keyFetches++;
  return new Response(JSON.stringify({ keys: [jwk] }), { headers: { 'cache-control': 'public, max-age=3600' } });
};

const b64u = (buf) => Buffer.from(buf).toString('base64url');
async function token(uid, email, over) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64u(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' }));
  const claims = b64u(JSON.stringify({
    iss: 'https://securetoken.google.com/' + PROJECT, aud: PROJECT, sub: uid, email, email_verified: true,
    iat: now - 10, exp: now + 3600, auth_time: now - 10, ...(over || {}),
  }));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(header + '.' + claims));
  return header + '.' + claims + '.' + b64u(sig);
}

const env = {
  DB: d1(db),
  FIREBASE_PROJECT_ID: PROJECT,
  ADMIN_UIDS: 'admin-k',
  OPEN_SIGNUP: '1', // the invite tests near the end switch it off
  __authOpts: { fetch: fakeFetch },
};
resetKeyCache();

async function call(method, p, tok, bodyObj) {
  const headers = { origin: 'https://justbooks.store' };
  if (tok) headers.authorization = 'Bearer ' + tok;
  if (bodyObj) headers['content-type'] = 'application/json';
  const res = await worker.fetch(
    new Request('https://api.test' + p, { method, headers, body: bodyObj ? JSON.stringify(bodyObj) : undefined }),
    env, { waitUntil: () => {} }
  );
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  return { status: res.status, json, headers: res.headers };
}

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? 'PASS' : 'FAIL') + ' — ' + name + (ok || detail === undefined ? '' : '\n       ' + JSON.stringify(detail)));
  if (!ok) failures++;
}

// Members here have agreed to the terms, except in the test about that.
const { TERMS } = await import('./safety.js');
const AGREE = "CREATE TRIGGER agree AFTER INSERT ON users BEGIN INSERT INTO accepted_terms VALUES (NEW.uid, '" + TERMS + "', '2026'); END";
db.exec(AGREE);

/* ------------------------------------------------ the flow */

const A = await token('seller-a', 'a@example.com');
const B = await token('buyer-b', 'b@example.com');
const K = await token('admin-k', 'k@example.com');

let r = await call('GET', '/api/me');
check('no token → 401', r.status === 401, r);

r = await call('GET', '/api/me', await token('x', 'x@example.com', { aud: 'someone-else' }));
check('token for another project → 401', r.status === 401, r);

r = await call('GET', '/api/me', await token('x', 'x@example.com', { exp: Math.floor(Date.now() / 1000) - 3600 }));
check('expired token → 401', r.status === 401, r);

r = await call('GET', '/api/me', A.slice(0, -4) + 'AAAA');
check('tampered signature → 401', r.status === 401, r);

r = await call('GET', '/api/me', A);
check('first sign-in creates the account', r.status === 200 && r.json.user.uid === 'seller-a' && r.json.user.email === 'a@example.com', r);
const nameA = r.json.user.name;
check('with a display name that is not from the email', /^[\u4e00-\u9fff]+的[\u4e00-\u9fff]+$/.test(nameA), nameA);
check('keys fetched once and cached', keyFetches === 1, keyFetches);

r = await call('OPTIONS', '/api/me');
check('preflight allows the auth header', r.status === 204 && /authorization/.test(r.headers.get('access-control-allow-headers')), r.status);

r = await call('POST', '/api/books', A, { title: '香港文學史', isbn: '978-962-07-0123-8' });
check('same ISBN and title → the existing record, not a duplicate', r.status === 200 && r.json.duplicate === true && r.json.book.id === 'hkpl-2025:1', r);

r = await call('POST', '/api/books', A, { title: '油麻地舊書店', isbn: '9789620701235' });
check('bad ISBN check digit → 400', r.status === 400, r);

r = await call('POST', '/api/books', A, { title: '油麻地舊書店', authors: '西西, 也斯', year: 1998, publisher: '素葉' });
check('add a book → live community record', r.status === 200 && r.json.duplicate === false && /^community:/.test(r.json.book.id), r);
const bookId = r.json.book.id;
const row = db.prepare('SELECT rowid, dataset FROM books WHERE id = ?').get(bookId);
check('community rowid is in its own range', row && row.rowid >= COMMUNITY_ROWID_BASE && row.dataset === 'community', row);

r = await call('GET', '/api/search?q=' + encodeURIComponent('"油麻" AND "麻地"') + '&facets=0');
check('it is searchable at once', r.status === 200 && r.json.rows.some((x) => x.id === bookId), r.json);
check('the catalogue total includes it', r.status === 200, r.json);
r = await call('GET', '/api/search?facets=0');
check('whole-catalogue total counts community records', r.json.total === 2, r.json.total);

r = await call('GET', '/api/book?id=' + encodeURIComponent(bookId));
check('book page reads the community doc', r.status === 200 && r.json.doc.title === '油麻地舊書店' && r.json.doc.contributor.uid === 'seller-a', r);

// The registry book page. `docs` waits for the paid plan, so both states count.
r = await call('GET', '/api/record?id=hkpl-2025:1');
check('book page answers without the docs table', r.status === 200 && r.json.row.title === '香港文學史' && r.json.doc === null, r);
db.exec(fs.readFileSync(path.join(root, 'tools', 'd1', 'docs.sql'), 'utf8'));
db.exec("INSERT INTO docs VALUES (7, 'h', X'0AFF')");
db.exec("INSERT INTO books (rowid, id, dataset, title, isbn) VALUES (8, 'ncl-2025:1', 'ncl-2025', '同書', '9789620701238')");
r = await call('GET', '/api/record?id=hkpl-2025:1');
check('book page has the detail and the same-ISBN record', r.json.doc === '0AFF' && r.json.siblings.length === 1 && r.json.siblings[0].id === 'ncl-2025:1', r);
r = await call('GET', '/api/record?id=nope');
check('an unknown book is null, not an error', r.status === 200 && r.json.row === null && r.json.siblings.length === 0, r);
db.exec("DELETE FROM books WHERE rowid = 8");

r = await call('POST', '/api/copies', A, { book_id: bookId, condition: 'good', price: 80 });
check('listing needs a phone number, since anyone may buy at once', r.status === 409 && /phone/.test(r.json.error), r);
await call('PATCH', '/api/me', A, { phone: '+85298765432' });
r = await call('POST', '/api/copies', A, { book_id: bookId, condition: 'good', price: 80 });
check('list a copy', r.status === 200 && r.json.copy.status === 'available', r);
const copyId = r.json.copy.id;

r = await call('POST', '/api/copies', A, { book_id: bookId, condition: 'mint' });
check('unknown condition → 400', r.status === 400, r);

r = await call('GET', '/api/copies?book=' + encodeURIComponent(bookId));
check('anyone sees who has a copy, without email or phone',
  r.status === 200 && r.json.copies.length === 1 && r.json.copies[0].owner.name === nameA &&
  !JSON.stringify(r.json).includes('a@example.com'), r);

r = await call('POST', '/api/requests', B, { copy_id: copyId, message: '想要！' });
check('request without a phone number → 409', r.status === 409, r);

await call('PATCH', '/api/me', B, { phone: '9123 4567' });
r = await call('POST', '/api/requests', B, { copy_id: copyId });
check('request without a 順豐自提點 → 409', r.status === 409 && /SF pickup point/.test(r.json.error), r);
r = await call('PATCH', '/api/me', B, { sf_point: 'NOSUCH1' });
check('something that is not an SF number → 400', r.status === 400, r);
r = await call('PATCH', '/api/me', B, { sf_point: '853A' });
check('a Macau number → 400: Hong Kong only', r.status === 400, r);
r = await call('PATCH', '/api/me', B, { sf_point: SF[0].code.toLowerCase() });
check('the pickup point is saved with its address', r.status === 200 && r.json.user.sf_point.address === SF[0].address, r);
r = await call('GET', '/api/users/buyer-b');
check('the public page does not show the pickup point', r.status === 200 && !JSON.stringify(r.json).includes(SF[0].code), r);
r = await call('POST', '/api/requests', B, { copy_id: copyId, message: '想要！' });
check('buying is direct: the order is placed at once', r.status === 200 && r.json.request.status === 'accepted', r);
const reqId = r.json.request.id;
check('buying reserves the copy', db.prepare('SELECT status FROM copies WHERE id = ?').get(copyId).status === 'reserved');
check('the message goes with the order', db.prepare('SELECT body FROM messages WHERE request_id = ?').get(reqId).body === '想要！');

r = await call('POST', '/api/requests', B, { copy_id: copyId });
check('buying again returns the same order', r.status === 200 && r.json.existing === true && r.json.request.id === reqId, r);

const C = await token('buyer-c', 'c@example.com');
await call('PATCH', '/api/me', C, { phone: '6123 4567', sf_point: SF[1].code });
r = await call('POST', '/api/requests', C, { copy_id: copyId });
check('a second buyer cannot buy a sold copy', r.status === 409, r);

r = await call('POST', '/api/requests', A, { copy_id: copyId });
check('cannot request your own copy', r.status === 400 || r.status === 409, r);

r = await call('POST', '/api/requests/' + reqId + '/accept', A);
check('nothing to accept any more', r.status === 409, r);

r = await call('GET', '/api/requests/' + reqId, B);
check('buyer is not sent the seller phone', !('phone' in r.json.request.seller) && !JSON.stringify(r.json).includes('98765432'), r.json.request);
{
  const s = await call('GET', '/api/requests/' + r.json.request.id, A);
  check('seller sees the buyer phone, for the parcel', s.json.request.buyer.phone === '+852-91234567', s.json.request.buyer);
}
check('buyer never sees the seller email', !JSON.stringify(r.json).includes('a@example.com'));
r = await call('GET', '/api/requests/' + reqId, A);
check('seller sees where to send the book', r.json.request.ship_to.code === SF[0].code, r.json.request.ship_to);
await call('PATCH', '/api/me', B, { sf_point: 'H852ZZ99P' });
r = await call('GET', '/api/requests/' + reqId, A);
check('a number not on our list is kept, and says so', r.json.request.ship_to.code === 'H852ZZ99P' && r.json.request.ship_to.unlisted === true, r.json.request.ship_to);
await call('PATCH', '/api/me', B, { sf_point: SF[0].code });

r = await call('PATCH', '/api/copies/' + copyId, A, { price: 1 });
check('an ordered copy cannot be edited', r.status === 409, r);

r = await call('POST', '/api/requests/' + reqId + '/messages', B, { body: '順豐到付，謝謝' });
check('message the seller', r.status === 200, r);

r = await call('POST', '/api/requests/' + reqId + '/received', A);
check('seller cannot mark received', r.status === 403, r);
r = await call('POST', '/api/requests/' + reqId + '/posted', A);
check('seller marks posted', r.status === 200 && r.json.request.status === 'posted', r);
r = await call('POST', '/api/requests/' + reqId + '/received', B);
const arrived = r;
check('buyer marks received', r.status === 200 && r.json.request.status === 'received', r);
r = await call('GET', '/api/requests/' + reqId, A);
check('once received, the seller no longer sees the pickup point', !r.json.request.ship_to, r.json.request.ship_to);
{
  const book = arrived.json.request.book_id;
  const shelf = async (tok) => (await call('GET', '/api/me/shelf', tok)).json.items;
  check('received, the book joins the buyer\'s shelf, without a price', arrived.json.shelf.id === book && (await shelf(B))[book].p === null, arrived.json.shelf);
  check('and not the seller\'s', !(await shelf(A))[book]);

  // Orders finished before that was built.
  const BOUGHT = fs.readFileSync(path.join(root, 'tools', 'd1', 'shelve-bought.sql'), 'utf8');
  const drop = () => call('DELETE', '/api/me/shelf/' + encodeURIComponent(book), B);
  const again = () => { db.exec("DELETE FROM revisions WHERE action = 'shelf.bought'"); db.exec(BOUGHT); };
  await drop();
  db.exec(BOUGHT);
  const at = db.prepare("SELECT at FROM revisions WHERE action = 'request.received' AND target = ?").get('request:' + reqId).at;
  check('an earlier purchase is put there, as of the day it came', (await shelf(B))[book].at === at && Object.keys(await shelf(A)).length === 0);
  await drop();
  db.exec(BOUGHT);
  check('only once: a book since removed stays removed', !(await shelf(B))[book]);
  db.exec("INSERT INTO copies (id, book_id, uid, status, created_at, updated_at) VALUES ('resold', '" + book + "', 'buyer-b', 'gone', '2999', '2999')");
  again();
  check('nor one they have sold on', !(await shelf(B))[book]);
  db.exec("DELETE FROM copies WHERE id = 'resold'");
  await call('PUT', '/api/me/shelf/' + encodeURIComponent(book), B, { p: 30 });
  again();
  check('one already there is left as it was', (await shelf(B))[book].p === 30);
  await drop();
}
check('received copy is gone', db.prepare('SELECT status FROM copies WHERE id = ?').get(copyId).status === 'gone');

r = await call('GET', '/api/requests', B);
check('buyer lists their requests', r.status === 200 && r.json.requests.length === 1 && r.json.requests[0].last_message === '順豐到付，謝謝', r);
{
  const bookId = r.json.requests[0].book_id;
  const before = db.prepare('SELECT cover FROM books WHERE id = ?').get(bookId).cover;
  db.prepare('UPDATE books SET cover = ? WHERE id = ?').run('https://example.com/cover.jpg', bookId);
  const s = await call('GET', '/api/requests', B);
  check('each request comes with the cover of its book', s.json.requests[0].cover === 'https://example.com/cover.jpg', s);
  const one = (await call('GET', '/api/requests/' + reqId, B)).json.request;
  check('and so does a request on its own', one.book.cover === 'https://example.com/cover.jpg', one.book);
  db.prepare('UPDATE books SET cover = ? WHERE id = ?').run(before, bookId);
  // The one bought has none, and another record of the same book does.
  db.prepare("UPDATE books SET isbn = '9789882000056' WHERE id = ?").run(bookId);
  db.exec("INSERT INTO books (rowid, id, dataset, title, isbn, cover) SELECT 9, '3ook:0xc0', '3ook', title, isbn, 'https://example.com/other.jpg' FROM books WHERE isbn = '9789882000056'");
  const o = (await call('GET', '/api/requests', B)).json.requests[0];
  check('or, if that record has none, of another record of the book', o.book_id === bookId && o.cover === 'https://example.com/other.jpg', o);
  const own = (await call('GET', '/api/requests/' + reqId, B)).json.request.book;
  check('on its own too', own.id === bookId && own.cover === 'https://example.com/other.jpg', own);
  db.exec('DELETE FROM books WHERE rowid = 9');
  db.prepare("UPDATE books SET isbn = '' WHERE id = ?").run(bookId);
}

/* ------------------------------------------------ paying by FPS through Airwallex */

const aw = { intents: {}, logins: 0, creates: 0 };
env.__fetch = async (url, init) => {
  const u = new URL(url);
  const bodyIn = init && init.body ? JSON.parse(init.body) : {};
  if (u.pathname === '/api/v1/authentication/login') {
    aw.logins++;
    if (init.headers['x-api-key'] !== 'key') return new Response('{"code":"unauthorized"}', { status: 401 });
    return Response.json({ token: 'tok', expires_at: new Date(Date.now() + 1800000).toISOString() });
  }
  if (init.headers.authorization !== 'Bearer tok') return new Response('{}', { status: 401 });
  if (u.pathname === '/api/v1/pa/payment_intents/create') {
    aw.creates++;
    aw.descriptor = bodyIn.descriptor;
    const id = 'int_' + bodyIn.request_id;
    aw.intents[id] = aw.intents[id] || { id, amount: bodyIn.amount, currency: bodyIn.currency, merchant_order_id: bodyIn.merchant_order_id, status: 'REQUIRES_PAYMENT_METHOD' };
    return Response.json(aw.intents[id]);
  }
  let m = u.pathname.match(/^\/api\/v1\/pa\/payment_intents\/([^/]+)\/confirm$/);
  if (m) {
    const it = aw.intents[m[1]];
    if (bodyIn.payment_method.type !== 'fps' || bodyIn.payment_method.fps.flow !== 'webqr') return new Response('{}', { status: 400 });
    it.status = it.status === 'SUCCEEDED' ? 'SUCCEEDED' : 'REQUIRES_CUSTOMER_ACTION';
    return Response.json({ ...it, next_action: { type: 'render_qrcode', qrcode: '00020101021226' + it.id } });
  }
  m = u.pathname.match(/^\/api\/v1\/pa\/payment_intents\/([^/]+)$/);
  if (m) return Response.json(aw.intents[m[1]]);
  if (u.pathname === '/api/v1/transfers/create') {
    aw.transfers = aw.transfers || [];
    if (aw.failTransfer) return Response.json({ code: 'insufficient_fund', message: 'Insufficient balance' }, { status: 400 });
    aw.transfers.push(bodyIn);
    return Response.json({ id: 'tr_' + bodyIn.request_id, status: 'PROCESSING' });
  }
  if (u.pathname === '/api/v1/pa/refunds') {
    if (aw.refundsDown) return new Response('{}', { status: 503 });
    const of = u.searchParams.get('payment_intent_id');
    return Response.json({ has_more: false, items: aw.refunds.filter((x) => x.payment_intent_id === of) });
  }
  if (u.pathname === '/api/v1/pa/refunds/create') {
    const no = (code, message) => Response.json({ code, message }, { status: 400 });
    aw.refundCalls.push(bodyIn);
    if (aw.refuseRefund) return no('operation_not_supported', 'Refunds are not supported');
    if (aw.refunds.some((x) => x.request_id === bodyIn.request_id)) return no('duplicate_request', 'Duplicate request');
    const taken = aw.refunds.filter((x) => x.payment_intent_id === bodyIn.payment_intent_id && x.status !== 'FAILED').reduce((n, x) => n + x.amount, 0);
    if (taken + bodyIn.amount > aw.intents[bodyIn.payment_intent_id].amount + 0.005) return no('amount_above_limit', 'Too much');
    const made = { id: 'rfd_' + (aw.refunds.length + 1), ...bodyIn, currency: 'HKD', status: aw.refundStatus || 'RECEIVED', created_at: new Date(Date.now() + aw.refunds.length).toISOString() };
    if (made.status === 'FAILED') made.failure_details = { code: 'insufficient_balance', message: 'Insufficient balance' };
    aw.refunds.push(made);
    if (aw.loseRefundAnswer) throw new TypeError('network connection lost');
    return Response.json(made, { status: 201 });
  }
  throw new Error('unexpected Airwallex call ' + url);
};
aw.refunds = [];
aw.refundCalls = [];
env.AUTO_REFUND = '0'; // until its own tests below

r = await call('GET', '/api/me', A);
check('payments off without Airwallex keys', r.json.payments === false, r.json);
Object.assign(env, { AIRWALLEX_CLIENT_ID: 'cid', AIRWALLEX_API_KEY: 'key', AIRWALLEX_WEBHOOK_SECRET: 'whsec', AIRWALLEX_BASE: 'https://aw.test', PLATFORM_FEE_PERCENT: '10' });

r = await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1', condition: 'good', price: 60, delivery: 'post' });
check('a priced copy cannot be listed without an FPS ID', r.status === 409 && /FPS ID/.test(r.json.error), r);
r = await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1', price: 0 });
check('a free copy can', r.status === 200, r);
const freeEarly = r.json.copy.id;
r = await call('PATCH', '/api/copies/' + freeEarly, A, { price: 20 });
check('nor priced later without one', r.status === 409 && /FPS ID/.test(r.json.error), r);

r = await call('PATCH', '/api/me', A, { payout_fps: 'not an id', payout_name: 'Chan Tai Man' });
check('bad FPS ID → 400', r.status === 400, r);
r = await call('PATCH', '/api/me', A, { payout_fps: '9876 5432', payout_name: 'CHAN TAI MAN' });
check('seller saves an FPS ID', r.status === 200 && r.json.user.payout.fps_id === '+852-98765432', r);
for (const bad of ['+852-21234567', '+852-9876543', '+852-987654321', '+85212345678', '21234567']) {
  r = await call('PATCH', '/api/me', A, { payout_fps: bad, payout_name: 'CHAN TAI MAN' });
  check('not a Hong Kong mobile: ' + bad, r.status === 400 && /valid Hong Kong mobile/.test(r.json.error), r);
}
for (const [typed, kept, type] of [
  ['+852-9876 5432', '+852-98765432', 'phone_number'], ['+86-138 1234 5678', '+86-13812345678', 'phone_number'],
  ['1234567', '1234567', 'fps_identifier'], ['123456789', '123456789', 'fps_identifier'],
  ['tai-man@example.com', 'tai-man@example.com', 'email_address'],
]) {
  r = await call('PATCH', '/api/me', A, { payout_fps: typed, payout_name: 'CHAN TAI MAN' });
  const route = fpsRouting(kept);
  check('FPS taken and routed: ' + typed, r.status === 200 && r.json.user.payout.fps_id === kept && route.type === type && route.value === kept, r);
}
check('an old bare number still routes', fpsRouting('98765432').value === '+852-98765432');
for (const bad of ['+852-21234567', '1234567', '+13812345678', 'a@b.co']) {
  r = await call('PATCH', '/api/me', A, { phone: bad });
  check('not a mobile for the profile: ' + bad, r.status === 400, r);
}
r = await call('PATCH', '/api/me', A, { phone: '+852-98765432' });
check('a new phone alone leaves the FPS as it was', r.json.user.payout.fps_id === 'tai-man@example.com', r);
r = await call('PATCH', '/api/me', A, { payout_fps: '+13812345678', payout_name: 'CHAN TAI MAN' });
check('a foreign number needs its code set apart', r.status === 400, r);
await call('PATCH', '/api/me', A, { payout_fps: '98765432', payout_name: 'CHAN TAI MAN' });
{
  // What the listing form sends with a seller's first priced book.
  const before = (await call('GET', '/api/me', A)).json.user;
  r = await call('PATCH', '/api/me', A, { payout_fps: before.phone, payout_name: 'CHAN TAI MAN' });
  check('payout details alone leave the rest of the profile', r.status === 200 && r.json.user.name === before.name &&
    r.json.user.phone === before.phone && r.json.user.payout.fps_id === before.phone, r);
}
r = await call('GET', '/api/users/seller-a');
check('the FPS ID is not public', !JSON.stringify(r.json).includes('98765432'), r.json);

r = await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1', condition: 'good', price: 60, delivery: 'post' });
const paidCopy = r.json.copy.id;
r = await call('POST', '/api/requests', B, { copy_id: paidCopy });
const payReq = r.json.request.id;
r = await call('GET', '/api/requests/' + payReq, B);
check('then a buyer orders it, to pay online', r.status === 200 && r.json.request.status === 'accepted' && r.json.request.pay_online === true && r.json.request.payment === null, r);

r = await call('POST', '/api/requests/' + payReq + '/posted', A);
check('cannot post before the buyer pays', r.status === 409 && /waiting/.test(r.json.error), r);
r = await call('POST', '/api/requests/' + payReq + '/received', B);
check('buyer cannot confirm receipt unpaid', r.status === 409, r);

r = await call('POST', '/api/requests/' + payReq + '/pay', A);
check('seller cannot pay', r.status === 403, r);

r = await call('POST', '/api/requests/' + payReq + '/pay', B);
check('buyer gets an FPS QR', r.status === 200 && /^000201/.test(r.json.qrcode) && r.json.payment.amount === 60 && r.json.payment.status === 'pending', r);
check('the payment is described as Just Books', aw.descriptor === 'Just Books', aw.descriptor);
check('buyer does not see the fee split', r.json.payment.fee === undefined, r.json.payment);
r = await call('POST', '/api/requests/' + payReq + '/pay', B);
check('a second QR reuses the same intent', r.status === 200 && aw.creates === 1 && Object.keys(aw.intents).length === 1, aw);
check('the Airwallex token is reused', aw.logins === 1, aw.logins);
const intentId = Object.keys(aw.intents)[0];

r = await call('GET', '/api/requests/' + payReq + '/pay', B);
check('still pending before the scan', r.json.payment.status === 'pending', r.json);

// Webhook: a bad signature is refused, a good one marks it paid.
async function hook(event, secret, ts) {
  const raw = JSON.stringify(event);
  ts = String(ts || Date.now());
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = Buffer.from(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(ts + raw))).toString('hex');
  const res = await worker.fetch(new Request('https://api.test/api/airwallex/webhook', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-timestamp': ts, 'x-signature': sig }, body: raw,
  }), env, { waitUntil: () => {} });
  return { status: res.status, json: await res.json() };
}
aw.intents[intentId].status = 'SUCCEEDED';
const ev = { name: 'payment_intent.succeeded', data: { object: aw.intents[intentId] } };
r = await hook(ev, 'wrong');
check('webhook with a bad signature → 401', r.status === 401, r);
r = await hook(ev, 'whsec', Date.now() - 3600000);
check('webhook too old → 401', r.status === 401, r);
r = await hook({ name: 'payment_intent.succeeded', data: { object: { ...aw.intents[intentId], amount: 1 } } }, 'whsec');
check('webhook with the wrong amount does not mark paid',
  db.prepare('SELECT status FROM payments WHERE request_id = ?').get(payReq).status === 'pending', r);
r = await hook(ev, 'whsec');
check('signed webhook marks it paid', r.status === 200 && db.prepare('SELECT status FROM payments WHERE request_id = ?').get(payReq).status === 'paid', r);
r = await hook(ev, 'whsec');
check('a repeated webhook is harmless', r.status === 200, r);

r = await call('GET', '/api/requests/' + payReq, A);
check('seller sees it paid, and what they will get', r.json.request.payment.status === 'paid' && r.json.request.payment.payout === 54, r.json.request.payment);

r = await call('POST', '/api/requests/' + payReq + '/posted', A);
check('seller posts once paid', r.status === 200, r);
r = await call('POST', '/api/requests/' + payReq + '/received', B);
check('buyer confirms receipt', r.status === 200, r);
check('the seller is now owed', db.prepare('SELECT status FROM payments WHERE request_id = ?').get(payReq).status === 'payout_due');

r = await call('GET', '/api/admin/payouts', A);
check('non-admin cannot see payouts', r.status === 403, r);
r = await call('GET', '/api/admin/payouts', K);
const owed = r.json.payouts && r.json.payouts[0];
check('admin sees what to pay and where', owed && owed.payout === 54 && owed.seller_fps === '+852-98765432' && owed.seller_account_name === 'CHAN TAI MAN' && !!owed.book_id, r.json);
r = await call('POST', '/api/admin/payouts/' + owed.id, K, { done: 'refunded' });
check('cannot refund a payout that is due', r.status === 409, r);
r = await call('POST', '/api/admin/payouts/' + owed.id, K, { done: 'paid_out', ref: 'AWX-123' });
check('admin records the payout', r.status === 200 && db.prepare('SELECT status, settled_ref FROM payments WHERE id = ?').get(owed.id).settled_ref === 'AWX-123', r);
r = await call('GET', '/api/admin/payouts', K);
check('and it leaves the list', r.json.payouts.length === 0, r.json);

// Automatic payout once the book arrives (AUTO_PAYOUT=1).
async function paidSale(price) {
  let x = await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1', condition: 'good', price, delivery: 'post' });
  x = await call('POST', '/api/requests', B, { copy_id: x.json.copy.id });
  const rid = x.json.request.id;
  await call('POST', '/api/requests/' + rid + '/pay', B);
  const pay = db.prepare('SELECT * FROM payments WHERE request_id = ?').get(rid);
  aw.intents[pay.intent_id].status = 'SUCCEEDED';
  await call('GET', '/api/requests/' + rid + '/pay', B);
  await call('POST', '/api/requests/' + rid + '/posted', A);
  return { rid, pid: pay.id };
}
env.AUTO_PAYOUT = '1';
{
  const { rid, pid } = await paidSale(50);
  r = await call('POST', '/api/requests/' + rid + '/received', B);
  const row = db.prepare('SELECT status, settled_ref FROM payments WHERE id = ?').get(pid);
  const t = aw.transfers && aw.transfers[aw.transfers.length - 1];
  check('receipt pays the seller automatically', r.status === 200 && row.status === 'paid_out' && row.settled_ref === 'airwallex:tr_payout-' + pid, row);
  check('the payout reference is Just Books and the whole order id', t && t.reference === 'Just Books ' + rid && t.reference.length <= 35, t && t.reference);
  check('the transfer is the payout, by FPS to the seller', t && t.transfer_amount === 45 && t.transfer_currency === 'HKD' && t.transfer_method === 'LOCAL' &&
    t.beneficiary.bank_details.local_clearing_system === 'FPS' && t.beneficiary.bank_details.account_routing_type1 === 'phone_number' &&
    t.beneficiary.bank_details.account_routing_value1 === '+852-98765432' && t.beneficiary.bank_details.account_name === 'CHAN TAI MAN', t);
}
{
  aw.failTransfer = true;
  const { rid, pid } = await paidSale(20);
  r = await call('POST', '/api/requests/' + rid + '/received', B);
  check('a failed payout does not fail the receipt', r.status === 200 && db.prepare('SELECT status FROM payments WHERE id = ?').get(pid).status === 'payout_due', r);
  r = await call('GET', '/api/admin/payouts', K);
  const item = r.json.payouts.find((x) => x.id === pid);
  check('admin sees why it failed', r.json.auto === true && item && /Insufficient/.test(item.auto_error), r.json);
  aw.failTransfer = false;
  r = await call('POST', '/api/admin/payouts/' + pid + '/auto', B);
  check('only an admin can retry', r.status === 403, r);
  r = await call('POST', '/api/admin/payouts/' + pid + '/auto', K);
  check('admin retries it', r.status === 200 && db.prepare('SELECT status FROM payments WHERE id = ?').get(pid).status === 'paid_out', r);
}
env.AUTO_PAYOUT = '';

// Paid, then cancelled: the buyer is owed a refund.
r = await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1', condition: 'fair', price: 30, delivery: 'meet' });
const c2 = r.json.copy.id;
r = await call('POST', '/api/requests', B, { copy_id: c2 });
const req2 = r.json.request.id;
await call('POST', '/api/requests/' + req2 + '/pay', B);
const int2 = db.prepare('SELECT intent_id FROM payments WHERE request_id = ?').get(req2).intent_id;
aw.intents[int2].status = 'SUCCEEDED';
r = await call('GET', '/api/requests/' + req2 + '/pay', B);
check('polling finds the payment without a webhook', r.json.payment.status === 'paid', r.json);
r = await call('POST', '/api/requests/' + req2 + '/cancel', B);
check('cancel after paying', r.status === 200, r);
check('the buyer is owed a refund', db.prepare('SELECT status FROM payments WHERE request_id = ?').get(req2).status === 'refund_due');
r = await call('GET', '/api/admin/payouts', K);
check('refund shows for the admin', r.json.payouts.length === 1 && r.json.payouts[0].status === 'refund_due', r.json);

// The same with automatic refunds, which are on unless AUTO_REFUND is "0".
{
  const pay = (pid) => db.prepare('SELECT status, settled_ref, amount, intent_id FROM payments WHERE id = ?').get(pid);
  const callsFor = (pid) => aw.refundCalls.filter((x) => x.payment_intent_id === pay(pid).intent_id);
  const refundsFor = (pid) => aw.refunds.filter((x) => x.payment_intent_id === pay(pid).intent_id);
  const listed = async (pid) => (await call('GET', '/api/admin/payouts', K)).json.payouts.find((x) => x.id === pid);
  const bought = async (price) => {
    let x = await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1', condition: 'good', price, delivery: 'post' });
    const cid = x.json.copy.id;
    x = await call('POST', '/api/requests', B, { copy_id: cid });
    const rid = x.json.request.id;
    await call('POST', '/api/requests/' + rid + '/pay', B);
    const p = db.prepare('SELECT * FROM payments WHERE request_id = ?').get(rid);
    aw.intents[p.intent_id].status = 'SUCCEEDED';
    await call('GET', '/api/requests/' + rid + '/pay', B);
    return { cid, rid, pid: p.id, intent: p.intent_id };
  };
  const cancel = (rid, tok = B) => call('POST', '/api/requests/' + rid + '/cancel', tok);
  const refundHook = (name, intent) => hook({ name, data: { object: { payment_intent_id: intent } } }, 'whsec');

  const old = (await call('GET', '/api/admin/payouts', K)).json.payouts[0].id;
  delete env.AUTO_REFUND;
  await listed(old);
  check('a refund owed from before is not sent by itself', pay(old).status === 'refund_due' && callsFor(old).length === 0);
  env.AUTO_REFUND = '0';
  r = await call('POST', '/api/admin/payouts/' + old + '/auto', K);
  check('turned off, the button is refused', r.status === 503 && callsFor(old).length === 0, r);
  delete env.AUTO_REFUND;

  aw.refundStatus = 'ACCEPTED';
  let o = await bought(30);
  r = await cancel(o.rid);
  check('cancelling refunds the buyer in full, at once', r.status === 200 && r.json.request.payment.status === 'refunded' &&
    callsFor(o.pid).length === 1 && callsFor(o.pid)[0].amount === 30 && callsFor(o.pid)[0].request_id.length <= 64, callsFor(o.pid));
  check('and keeps the refund id', pay(o.pid).settled_ref === 'airwallex:' + refundsFor(o.pid)[0].id, pay(o.pid));
  r = await call('POST', '/api/admin/payouts/' + o.pid + '/auto', K);
  check('it cannot be sent again', r.status >= 400 && callsFor(o.pid).length === 1, r);
  Object.assign(refundsFor(o.pid)[0], { status: 'FAILED', failure_details: { message: 'Account closed' } });
  r = await refundHook('refund.failed', o.intent);
  check('one that fails after being accepted is owed again, with the reason', r.status === 200 && pay(o.pid).status === 'refund_due' &&
    pay(o.pid).settled_ref === null && /Account closed/.test((await listed(o.pid)).refund_error), await listed(o.pid));
  r = await call('POST', '/api/admin/payouts/' + o.pid + '/auto', B);
  check('only an admin can retry a refund', r.status === 403, r);
  r = await call('POST', '/api/admin/payouts/' + o.pid + '/auto', K);
  check('retried under a new request id', r.status === 200 && pay(o.pid).status === 'refunded' && refundsFor(o.pid).length === 2 &&
    callsFor(o.pid)[0].request_id !== callsFor(o.pid)[1].request_id, callsFor(o.pid));
  await refundHook('refund.failed', o.intent);
  check('a late word of the first failure does not undo the second refund', pay(o.pid).status === 'refunded', pay(o.pid));

  aw.refundStatus = 'RECEIVED';
  o = await bought(31);
  await cancel(o.rid, A);
  check('received only: still owed, and shown as under way', pay(o.pid).status === 'refund_due' && (await listed(o.pid)).refund_status === 'RECEIVED');
  r = await call('POST', '/api/admin/payouts/' + o.pid, K, { done: 'refunded' });
  check('it cannot be marked as paid back by hand meanwhile', r.status === 409 && pay(o.pid).status === 'refund_due', r);
  r = await call('POST', '/api/admin/payouts/' + o.pid + '/auto', K);
  check('nor sent a second time', callsFor(o.pid).length === 1, callsFor(o.pid));
  refundsFor(o.pid)[0].status = 'SETTLED';
  check('opening the list catches up without a webhook', !(await listed(o.pid)) && pay(o.pid).status === 'refunded', pay(o.pid));

  aw.refundStatus = 'FAILED';
  o = await bought(32);
  r = await cancel(o.rid);
  check('not enough balance: the cancelling stands and the admin sees why', r.status === 200 && r.json.request.status === 'cancelled' &&
    pay(o.pid).status === 'refund_due' && /Insufficient/.test((await listed(o.pid)).refund_error), await listed(o.pid));
  r = await call('POST', '/api/admin/payouts/' + o.pid, K, { done: 'refunded', ref: 'by hand' });
  check('a failed one can be paid back by hand', r.status === 200 && pay(o.pid).settled_ref === 'by hand', r);
  await refundHook('refund.failed', o.intent);
  check('and stays so', pay(o.pid).status === 'refunded', pay(o.pid));

  aw.refundStatus = 'ACCEPTED';
  aw.refuseRefund = true;
  o = await bought(33);
  await cancel(o.rid);
  check('refused outright: listed with the reason', (await listed(o.pid)).refund_status === 'error' && /not supported/.test((await listed(o.pid)).refund_error));
  aw.refuseRefund = false;

  aw.loseRefundAnswer = true;
  o = await bought(34);
  await cancel(o.rid);
  check('the answer is lost but the refund was made: found and recorded', pay(o.pid).status === 'refunded' && refundsFor(o.pid).length === 1, pay(o.pid));

  // The answer is lost and Airwallex cannot be asked either.
  o = await bought(35);
  const real = env.__fetch;
  env.__fetch = async (url, init) => {
    try { return await real(url, init); } finally { if (String(url).endsWith('/refunds/create')) aw.refundsDown = true; }
  };
  await cancel(o.rid);
  env.__fetch = real;
  aw.loseRefundAnswer = false;
  check('no answer at all: unknown, still owed', db.prepare('SELECT status FROM refund_attempts WHERE payment_id = ?').get(o.pid).status === 'unknown' && pay(o.pid).status === 'refund_due');
  r = await call('POST', '/api/admin/payouts/' + o.pid, K, { done: 'refunded' });
  check('which cannot be marked by hand until Airwallex answers', r.status === 502 && pay(o.pid).status === 'refund_due', r);
  aw.refundsDown = false;
  r = await call('POST', '/api/admin/payouts/' + o.pid + '/auto', K);
  check('trying again finds it and sends nothing', r.status === 200 && pay(o.pid).status === 'refunded' && callsFor(o.pid).length === 1, r);

  // Airwallex cannot be asked before: nothing is sent.
  o = await bought(36);
  aw.refundsDown = true;
  await cancel(o.rid);
  check('nothing is sent without asking first', callsFor(o.pid).length === 0 && pay(o.pid).status === 'refund_due');
  aw.refundsDown = false;
  const both = await Promise.all([1, 2, 3].map(() => call('POST', '/api/admin/payouts/' + o.pid + '/auto', K)));
  check('pressed three times at once: one refund', refundsFor(o.pid).length === 1 && pay(o.pid).status === 'refunded', both);

  o = await bought(37);
  aw.refunds.push({ id: 'rfd_dash', payment_intent_id: o.intent, amount: 37, status: 'SETTLED', request_id: 'x', created_at: '2026-01-01' });
  await cancel(o.rid);
  check('refunded in Airwallex by hand: not refunded again', callsFor(o.pid).length === 0 && pay(o.pid).settled_ref === 'airwallex:rfd_dash', pay(o.pid));
  o = await bought(38);
  aw.refunds.push({ id: 'rfd_part', payment_intent_id: o.intent, amount: 5, status: 'SETTLED', request_id: 'y', created_at: '2026-01-01' });
  await cancel(o.rid);
  check('partly refunded by hand: left to the admin', callsFor(o.pid).length === 0 && /already refunded/.test((await listed(o.pid)).refund_error), await listed(o.pid));
  r = await call('POST', '/api/admin/payouts/' + o.pid, K, { done: 'refunded', ref: 'rest by hand' });
  check('who can finish it', r.status === 200 && pay(o.pid).status === 'refunded', r);

  o = await bought(39);
  r = await call('POST', '/api/requests/' + o.rid + '/gone', A);
  check('the seller no longer has it: refunded', r.json.request.payment.status === 'refunded', r.json.request);
  o = await bought(40);
  await call('PATCH', '/api/copies/' + o.cid, A, { status: 'gone' });
  check('the same from their list of copies', pay(o.pid).status === 'refunded');

  // Paid after the order was cancelled.
  let x = await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1', price: 41, delivery: 'post' });
  x = await call('POST', '/api/requests', B, { copy_id: x.json.copy.id });
  await call('POST', '/api/requests/' + x.json.request.id + '/pay', B);
  const late = db.prepare('SELECT * FROM payments WHERE request_id = ?').get(x.json.request.id);
  await cancel(x.json.request.id);
  check('nothing to refund before it is paid', callsFor(late.id).length === 0);
  aw.intents[late.intent_id].status = 'SUCCEEDED';
  r = await hook({ name: 'payment_intent.succeeded', data: { object: aw.intents[late.intent_id] } }, 'whsec');
  await hook({ name: 'payment_intent.succeeded', data: { object: aw.intents[late.intent_id] } }, 'whsec');
  check('paid after cancelling: refunded once', pay(late.id).status === 'refunded' && refundsFor(late.id).length === 1, pay(late.id));

  // Posted at the very moment the buyer cancels.
  o = await bought(42);
  const prepare = env.DB.prepare;
  env.DB.prepare = function (sql) {
    if (/^UPDATE requests SET status = \?, updated_at/.test(sql)) db.prepare("UPDATE requests SET status = 'posted' WHERE id = ?").run(o.rid);
    return prepare.call(this, sql);
  };
  await cancel(o.rid);
  env.DB.prepare = prepare;
  check('posted just before the cancel: no refund', pay(o.pid).status === 'paid' && callsFor(o.pid).length === 0, pay(o.pid));
  db.prepare("UPDATE payments SET status = 'refund_due' WHERE id = ?").run(o.pid);
  r = await call('POST', '/api/admin/payouts/' + o.pid + '/auto', K);
  check('nor ever for an order that is not cancelled', r.status === 502 && callsFor(o.pid).length === 0, r);
  db.prepare("UPDATE payments SET status = 'paid' WHERE id = ?").run(o.pid);

  r = await refundHook('refund.accepted', 'int_unknown');
  check('a refund of something else is ignored', r.status === 200 && r.json.unknown === true, r);
  env.AUTO_REFUND = '0';
}

// The seller no longer has the book: the order is cancelled, the copy unlisted.
{
  const { rid } = await paidSale(40); // paid and already posted
  let x = await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1', price: 35, delivery: 'post' });
  const gc = x.json.copy.id;
  x = await call('POST', '/api/requests', B, { copy_id: gc });
  const gr = x.json.request.id;
  await call('POST', '/api/requests/' + gr + '/pay', B);
  const gp = db.prepare('SELECT * FROM payments WHERE request_id = ?').get(gr);
  aw.intents[gp.intent_id].status = 'SUCCEEDED';
  await call('GET', '/api/requests/' + gr + '/pay', B);
  r = await call('POST', '/api/requests/' + gr + '/gone', B);
  check('only the seller can say the book is gone', r.status === 403, r);
  r = await call('POST', '/api/requests/' + gr + '/gone', A);
  check('seller marks the book gone: order cancelled', r.status === 200 && r.json.request.status === 'cancelled', r);
  check('the copy leaves the listing', db.prepare('SELECT status FROM copies WHERE id = ?').get(gc).status === 'gone');
  check('the buyer is owed a refund', db.prepare('SELECT status FROM payments WHERE id = ?').get(gp.id).status === 'refund_due');
  r = await call('POST', '/api/requests/' + rid + '/gone', A);
  check('not once the book is on its way', r.status === 409, r);

  // The same from the seller's list of copies.
  x = await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1', price: 25, delivery: 'post' });
  const gc2 = x.json.copy.id;
  x = await call('POST', '/api/requests', B, { copy_id: gc2 });
  const gr2 = x.json.request.id;
  r = await call('PATCH', '/api/copies/' + gc2, A, { status: 'gone' });
  check('withdrawing an ordered copy cancels the order', r.status === 200 &&
    db.prepare('SELECT status FROM requests WHERE id = ?').get(gr2).status === 'cancelled' &&
    db.prepare('SELECT status FROM copies WHERE id = ?').get(gc2).status === 'gone', r);

  // One the shop has hidden is refused before the body is looked at. call()
  // sends nothing for null, so this one turns into null as it is sent.
  x = await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1', price: 25, delivery: 'post' });
  db.prepare("UPDATE copies SET status = 'hidden' WHERE id = ?").run(x.json.copy.id);
  for (const body of [{ toJSON: () => null }, { status: 'gone' }, { price: 30 }]) {
    r = await call('PATCH', '/api/copies/' + x.json.copy.id, A, body);
    check('a hidden copy stays as it is, sent ' + JSON.stringify(body), r.status === 409 && r.json.error === 'this copy was hidden by a moderator' &&
      db.prepare('SELECT status FROM copies WHERE id = ?').get(x.json.copy.id).status === 'hidden', r);
  }

  // A request from before buying went direct was never accepted, so the same
  // button declines it. Anything else that is not in ORDER_ACTIONS is refused,
  // whoever asks, and leaves the order as it was.
  x = await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1', price: 25, delivery: 'post' });
  db.prepare("INSERT INTO requests (id, copy_id, book_id, buyer_uid, seller_uid, status, created_at, updated_at) VALUES ('old-ask', ?, 'hkpl-2025:1', 'buyer-b', 'seller-a', 'asked', '2025', '2025')").run(x.json.copy.id);
  const isNow = () => db.prepare("SELECT status FROM requests WHERE id = 'old-ask'").get().status;
  const wrong = [];
  let refused = 0;
  for (const status of ['asked', 'accepted', 'posted', 'received', 'declined', 'cancelled']) {
    db.prepare("UPDATE requests SET status = ? WHERE id = 'old-ask'").run(status);
    for (const action of ['accept', 'decline', 'cancel', 'gone', 'posted', 'received']) {
      for (const role of ['buyer', 'seller']) {
        const move = orderMove(action, role, status);
        if (move.ok) continue;
        r = await call('POST', '/api/requests/old-ask/' + action, role === 'buyer' ? B : A);
        const want = move.why === 'role' ? [403, 'only the ' + move.by + ' can do that'] : [409, 'this request is ' + status];
        if (r.status !== want[0] || r.json.error !== want[1] || isNow() !== status) wrong.push([status, action, role, r.status, r.json]);
        refused++;
      }
    }
  }
  check('every other step of an order is refused, and says why', refused === 61 && !wrong.length, [refused, wrong]);
  r = await call('POST', '/api/requests/old-ask/refund', A);
  check('and there is no other action', r.status === 404, r);
  db.exec("UPDATE requests SET status = 'asked' WHERE id = 'old-ask'");
  r = await call('POST', '/api/requests/old-ask/gone', A);
  check('gone, for a request never accepted: declined', r.status === 200 && isNow() === 'declined', r);
}

// An unpaid order lapses after 30 minutes and someone else may buy the copy.
{
  let x = await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1', price: 15, delivery: 'post' });
  const ec = x.json.copy.id;
  x = await call('POST', '/api/requests', B, { copy_id: ec });
  const er = x.json.request.id;
  r = await call('POST', '/api/requests', C, { copy_id: ec });
  check('a fresh unpaid order still holds the copy', r.status === 409, r);
  db.prepare('UPDATE requests SET updated_at = ? WHERE id = ?').run(new Date(Date.now() - 31 * 60000).toISOString(), er);
  r = await call('POST', '/api/requests', C, { copy_id: ec });
  check('after 30 minutes unpaid, another buyer gets it', r.status === 200 && r.json.request.status === 'accepted', r);
  check('the lapsed order is cancelled, with a note', db.prepare('SELECT status FROM requests WHERE id = ?').get(er).status === 'cancelled' &&
    /自動取消/.test(db.prepare("SELECT body FROM messages WHERE request_id = ? AND sender_uid = 'system'").get(er).body));
}

// A seller changes a listed copy; an order keeps what it was placed at.
{
  let x = await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1', condition: 'good', price: 45, note: '有筆記' });
  const id = x.json.copy.id;
  const seen = { price: 45, condition: 'good', note: '有筆記' };
  const row = () => db.prepare('SELECT price, condition, note, status FROM copies WHERE id = ?').get(id);
  r = await call('PATCH', '/api/copies/' + id, B, { price: 1 });
  check('nobody else can edit a copy', r.status === 404 && row().price === 45, r);
  r = await call('PATCH', '/api/copies/' + id, A, { price: 55, condition: 'fair' });
  check('the seller changes price and condition', r.status === 200 && r.json.copy.price === 55 && row().price === 55 && row().condition === 'fair' && row().note === '有筆記', r);
  r = await call('POST', '/api/requests', B, { copy_id: id, seen });
  check('a buyer who saw the old price is not held to the new one', r.status === 409 && /changed this listing/.test(r.json.error) && row().status === 'available', r);

  // The edit lands between the order's read of the copy and its write.
  const real = env.DB;
  const during = (sql, act) => {
    let done = false;
    env.DB = { ...real, batch: async (list) => {
      if (!done && list.some((s) => s.sql.startsWith(sql))) { done = true; act(); }
      return real.batch(list);
    } };
  };
  during('INSERT INTO requests', () => db.prepare('UPDATE copies SET price = 65 WHERE id = ?').run(id));
  r = await call('POST', '/api/requests', B, { copy_id: id, seen: { price: 55, condition: 'fair', note: '有筆記' } });
  env.DB = real;
  check('nor one caught by an edit at the same moment', r.status === 409 && /changed this listing/.test(r.json.error) && row().status === 'available', r);

  // The order lands between the edit's read and its write.
  during('UPDATE copies', () => db.prepare("UPDATE copies SET status = 'reserved' WHERE id = ?").run(id));
  r = await call('PATCH', '/api/copies/' + id, A, { price: 99 });
  env.DB = real;
  check('an order placed during an edit keeps its price', r.status === 409 && row().price === 65, r);
  db.prepare("UPDATE copies SET status = 'available' WHERE id = ?").run(id);

  r = await call('POST', '/api/requests', B, { copy_id: id, seen: { price: 65, condition: 'fair', note: '有筆記' } });
  check('ordering at the price shown works', r.status === 200, r);
  const rid = r.json.request.id;
  r = await call('PATCH', '/api/copies/' + id, A, { price: 70 });
  check('and it cannot be edited while ordered', r.status === 409 && row().price === 65, r);
  await call('POST', '/api/requests/' + rid + '/cancel', B);
  r = await call('PATCH', '/api/copies/' + id, A, { price: 70 });
  check('once cancelled it can', r.status === 200 && row().price === 70, r);
  await call('DELETE', '/api/copies/' + id, A);
  r = await call('PATCH', '/api/copies/' + id, A, { price: 80 });
  check('a copy no longer listed cannot be edited', r.status === 409 && row().price === 70, r);
}

// Taken off sale, a book is still the seller's: it stays on their shelf.
{
  const list = async () => (await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1', condition: 'good', price: 45 })).json.copy.id;
  const shelf = async () => (await call('GET', '/api/me/shelf', A)).json.items;
  const status = (id) => db.prepare('SELECT status FROM copies WHERE id = ?').get(id).status;
  const off = { status: 'gone', keep: true };
  let id = await list();
  check('listing alone does not put it on the shelf', !(await shelf())['hkpl-2025:1']);
  r = await call('PATCH', '/api/copies/' + id, B, off);
  check('only the seller takes it off sale', r.status === 404 && status(id) === 'available', r);
  r = await call('PATCH', '/api/copies/' + id, A, off);
  check('off sale, it joins the shelf', r.status === 200 && status(id) === 'gone' && r.json.shelf.id === 'hkpl-2025:1' && (await shelf())['hkpl-2025:1'].p === 45, r);

  await call('PUT', '/api/me/shelf/' + encodeURIComponent('hkpl-2025:1'), A, { p: 12 });
  id = await list();
  r = await call('PATCH', '/api/copies/' + id, A, off);
  check('one already there is left as it was', r.status === 200 && !r.json.shelf && (await shelf())['hkpl-2025:1'].p === 12, r);
  await call('DELETE', '/api/me/shelf/' + encodeURIComponent('hkpl-2025:1'), A);

  id = await list();
  const order = (await call('POST', '/api/requests', B, { copy_id: id })).json.request.id;
  r = await call('PATCH', '/api/copies/' + id, A, off);
  check('an ordered one is refused, and the order stands', r.status === 409 && status(id) === 'reserved' &&
    db.prepare('SELECT status FROM requests WHERE id = ?').get(order).status === 'accepted' && !(await shelf())['hkpl-2025:1'], r);
  await call('POST', '/api/requests/' + order + '/gone', A);
  check('a sold book that is gone does not join the shelf', status(id) === 'gone' && !(await shelf())['hkpl-2025:1']);

  // The order lands between the read of the copy and the write.
  id = await list();
  const real = env.DB;
  env.DB = { ...real, batch: async (stmts) => {
    if (stmts[0].sql.startsWith('UPDATE copies')) db.prepare("UPDATE copies SET status = 'reserved' WHERE id = ?").run(id);
    return real.batch(stmts);
  } };
  r = await call('PATCH', '/api/copies/' + id, A, off);
  env.DB = real;
  check('nor does one ordered at the same moment', r.status === 409 && status(id) === 'reserved' && !(await shelf())['hkpl-2025:1'], r);
  db.prepare('DELETE FROM copies WHERE id = ?').run(id);
}

// Free copies never involve payment.
await call('PATCH', '/api/me', A, { payout_fps: '' });
r = await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1', price: 0 });
r = await call('POST', '/api/requests', B, { copy_id: r.json.copy.id });
const req3 = r.json.request.id;
r = await call('GET', '/api/requests/' + req3, B);
check('a free copy needs no FPS ID', r.status === 200 && r.json.request.pay_online === false, r);
r = await call('POST', '/api/requests/' + req3 + '/posted', A);
check('and can be posted at once', r.status === 200, r);

// A priced copy listed before the seller removed their FPS ID cannot be bought.
r = await call('POST', '/api/requests', C, { copy_id: freeEarly });
check('a free copy still can', r.status === 200, r);
db.prepare("INSERT INTO copies (id, book_id, uid, price, currency, delivery, status, created_at, updated_at) VALUES ('old-priced', 'hkpl-2025:1', 'seller-a', 50, 'HKD', 'post', 'available', '2026-01-01', '2026-01-01')").run();
r = await call('POST', '/api/requests', C, { copy_id: 'old-priced' });
check('a seller who cannot be paid cannot take orders', r.status === 409 && /cannot take orders/.test(r.json.error), r);

r = await call('POST', '/api/admin/hide', A, { kind: 'book', id: bookId });
check('non-admin cannot hide', r.status === 403, r);

// The admin's uid is only known after their first sign-in, so ADMIN_UIDS
// names an account that already exists as an ordinary user.
const L = await token('late-admin', 'l@example.com');
r = await call('GET', '/api/me', L);
check('signs in as a user first', r.json.user.role === 'user', r.json.user);
env.ADMIN_UIDS = 'admin-k,late-admin';
r = await call('GET', '/api/me', L);
check('becomes admin once ADMIN_UIDS names them', r.json.user.role === 'admin', r.json.user);
env.ADMIN_UIDS = 'admin-k';
r = await call('GET', '/api/me', L);
check('and stops being one when removed', r.json.user.role === 'user', r.json.user);
r = await call('POST', '/api/admin/hide', K, { kind: 'book', id: bookId });
check('admin hides a community book', r.status === 200, r);
check('hidden book leaves search', !db.prepare('SELECT 1 FROM books WHERE id = ?').get(bookId));
r = await call('GET', '/api/search?facets=0');
check('and the total', r.json.total === 1, r.json.total);
r = await call('GET', '/api/book?id=' + encodeURIComponent(bookId));
check('hidden book page → 404', r.status === 404, r);

r = await call('POST', '/api/admin/hide', K, { kind: 'user', id: 'seller-a' });
r = await call('POST', '/api/copies', A, { book_id: 'hkpl-2025:1' });
check('suspended account cannot write', r.status === 403, r);

/* ------------------------------------------------ newest and oldest first */
{
  const add = db.prepare(`INSERT INTO books (rowid, id, dataset, title, title_display, zh_first, authors, publisher, year, isbn, language, cover)
    VALUES (?, ?, 'hkpl-2025', ?, ?, 0, '', '年序社', ?, '', 'yy', ?)`);
  [['new-bare', 2024, ''], ['new-cover', 2024, 'x'], ['old-bare', 1990, ''], ['old-cover', 1990, 'x'], ['undated-bare', null, ''], ['undated-cover', null, 'x']]
    .forEach(([id, year, cover], i) => add.run(60 + i, 'y:' + id, id, id, year, cover));
  const ids = async (sort, more) => (await call('GET', '/api/search?facets=0&language=yy&sort=' + sort + (more || ''))).json.rows.map((x) => x.id.slice(2));
  const newest = ['new-cover', 'new-bare', 'old-cover', 'old-bare', 'undated-cover', 'undated-bare'];
  const oldest = ['old-cover', 'old-bare', 'new-cover', 'new-bare', 'undated-cover', 'undated-bare'];
  for (const [sort, want] of [['year-desc', newest], ['year', oldest]]) {
    let got = await ids(sort);
    check(sort + ': covers first in each year, undated last', got.join() === want.join(), got);
    got = await ids(sort, '&publisher=' + encodeURIComponent('年序社'));
    check(sort + ': the same with another filter', got.join() === want.join(), got);
    for (const size of [1, 3, 4, 5]) {
      got = [];
      for (let at = 0; at < 8; at += size) got.push(...await ids(sort, '&limit=' + size + '&offset=' + at));
      check(sort + ': the same ' + size + ' at a time', got.join() === want.join(), got);
    }
  }

  // Registered years ahead: in no list, but found by whoever has its ISBN.
  const { default: Derive } = await import('../../site/derive.js');
  check('next year is shown from July', Derive.lastYear(new Date('2026-12-29')) === 2027 && Derive.lastYear(new Date('2027-01-01')) === 2027 && Derive.lastYear(new Date('2027-07-01')) === 2028);
  const last = Derive.lastYear();
  add.run(70, 'y:last', 'last', 'last', last, 'x');
  add.run(71, 'y:ahead', 'ahead', 'ahead', last + 1, 'x');
  db.prepare("UPDATE books SET isbn = '9789990000009' WHERE id = 'y:ahead'").run();
  db.prepare("INSERT INTO copies (id, book_id, uid, status, created_at, updated_at) VALUES ('ahead', 'y:ahead', 'u1', 'available', '', '')").run();
  for (const sort of ['year-desc', 'year', 'relevance']) {
    const got = await ids(sort);
    check(sort + ': no book of a year to come', got.includes('last') && !got.includes('ahead') && got.length === 7, got);
  }
  r = await call('GET', '/api/search?language=yy');
  check('nor its year among the filters', r.json.facets.year.some((o) => o.v === String(last)) && !r.json.facets.year.some((o) => o.v === String(last + 1)), r.json.facets.year);
  r = await call('GET', '/api/search?facets=0&held=1&language=yy');
  check('nor among the held', r.json.rows.length === 0, r.json.rows);
  r = await call('GET', '/api/search?facets=0&held=off&language=yy');
  check('the scanner still finds it', r.json.rows.some((x) => x.id === 'y:ahead'), r.json.rows.length);
  const { indexTokens } = await import('../../site/tokenize.js');
  db.prepare('INSERT INTO books_fts (rowid, search) VALUES (71, ?)').run(indexTokens('9789990000009').join(' '));
  r = await call('GET', '/api/search?facets=0&q=' + encodeURIComponent('"9789990000009"'));
  check('and so does its ISBN', r.json.rows.map((x) => x.id).join() === 'y:ahead', r.json.rows);
  db.exec("DELETE FROM books_fts WHERE rowid = 71; DELETE FROM copies WHERE id = 'ahead'");
  db.exec("DELETE FROM books WHERE language = 'yy'");
}

/* ------------------------------------------------ held books rank first */
{
  db.exec("DELETE FROM copies; DELETE FROM shelves");
  db.exec(`INSERT INTO books (rowid, id, dataset, title, title_display, zh_first, authors, publisher, year, isbn, language, cover)
    VALUES (20, 'hkpl-2025:a', 'hkpl-2025', '香港小說選甲', '香港小說選甲', 0, '甲', '商務', 2020, '', 'zh', ''),
           (21, 'hkpl-2025:b', 'hkpl-2025', '香港小說選乙', '香港小說選乙', 0, '乙', '商務', 2021, '', 'zh', ''),
           (22, 'hkpl-2025:c', 'hkpl-2025', '香港小說選丙', '香港小說選丙', 0, '丙', '商務', 2022, '', 'zh', '')`);
  for (const [rowid, title] of [[20, '香港小說選甲'], [21, '香港小說選乙'], [22, '香港小說選丙']]) {
    const { indexTokens } = await import('../../site/tokenize.js');
    db.prepare('INSERT INTO books_fts (rowid, search) VALUES (?, ?)').run(rowid, indexTokens(title).join(' '));
  }
  const at = new Date().toISOString();
  const ins = db.prepare("INSERT INTO copies (id, book_id, uid, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)");
  ins.run('h1', 'hkpl-2025:c', 'u1', 'available', at, at);
  ins.run('h2', 'hkpl-2025:c', 'u2', 'available', at, at);
  ins.run('h3', 'hkpl-2025:c', 'u2', 'available', at, at); // same person twice counts once
  ins.run('h4', 'hkpl-2025:b', 'u3', 'reserved', at, at);
  ins.run('h5', 'hkpl-2025:a', 'u4', 'gone', at, at);      // given away: no longer held
  const ids = (j) => j.rows.map((x) => x.id);
  r = await call('GET', '/api/search?facets=0&publisher=' + encodeURIComponent('商務') + '&limit=10');
  check('browse: most-held first, then held, then the rest', JSON.stringify(ids(r.json).slice(0, 2)) === '["hkpl-2025:c","hkpl-2025:b"]' && r.json.total === ids(r.json).length, ids(r.json));
  check('no book appears twice', new Set(ids(r.json)).size === ids(r.json).length, ids(r.json));
  r = await call('GET', '/api/search?facets=0&publisher=' + encodeURIComponent('商務') + '&limit=1&offset=2');
  const third = ids(r.json)[0];
  check('paging continues past the held books', third && third !== 'hkpl-2025:c' && third !== 'hkpl-2025:b', ids(r.json));
  r = await call('GET', '/api/search?facets=0&q=' + encodeURIComponent('"香港" AND "小說"'));
  check('search: held first too', ids(r.json)[0] === 'hkpl-2025:c' && r.json.rows[0].holders === 2, ids(r.json));
  r = await call('GET', '/api/search?facets=0&held=1&q=' + encodeURIComponent('"香港" AND "小說"'));
  check('held=1 lists only held books, with counts', JSON.stringify(r.json.rows.map((x) => [x.id, x.holders])) === '[["hkpl-2025:c",2],["hkpl-2025:b",1]]', r.json.rows);
  r = await call('GET', '/api/search?facets=0&sort=year&publisher=' + encodeURIComponent('商務'));
  check('an explicit sort is left alone', ids(r.json)[0] === 'hkpl-2025:a', ids(r.json));
  r = await call('GET', '/api/search?facets=0&held=off&q=' + encodeURIComponent('"香港" AND "小說"'));
  check('held=off is plain relevance', r.json.rows.every((x) => x.holders === undefined), ids(r.json));
  // 我的書架 on the account counts as holding the book.
  r = await call('POST', '/api/me/shelf/merge', B, { items: { 'hkpl-2025:a': { p: 30, at: '2026-12-01T00:00:00Z' }, 'hkpl-2025:b': {} } });
  check('shelf merge returns the whole shelf', r.status === 200 && Object.keys(r.json.items).sort().join() === 'hkpl-2025:a,hkpl-2025:b' && r.json.items['hkpl-2025:a'].p === 30, r.json);
  r = await call('PUT', '/api/me/shelf/' + encodeURIComponent('hkpl-2025:c'), B, { p: 12 });
  check('shelf put', r.status === 200, r.json);
  r = await call('PUT', '/api/me/shelf/' + encodeURIComponent('hkpl-2025:a'), B, { p: 'x' });
  check('shelf put rejects a bad price', r.status === 400, r.json);
  r = await call('DELETE', '/api/me/shelf/' + encodeURIComponent('hkpl-2025:b'), B);
  r = await call('GET', '/api/me/shelf', B);
  check('shelf get after put + delete', Object.keys(r.json.items).sort().join() === 'hkpl-2025:a,hkpl-2025:c' && r.json.items['hkpl-2025:c'].p === 12, r.json);
  r = await call('GET', '/api/me/shelf');
  check('shelf needs sign-in', r.status === 401, r.status);
  r = await call('POST', '/api/me/shelf/merge', A, { items: { 'hkpl-2025:a': {} } });
  check('suspended account cannot write its shelf', r.status === 403, r.status);
  r = await call('GET', '/api/search?facets=0&held=1&q=' + encodeURIComponent('"香港" AND "小說"'));
  check('shelf books count as held, once per reader', JSON.stringify(r.json.rows.map((x) => [x.id, x.holders])) === '[["hkpl-2025:c",3],["hkpl-2025:a",1],["hkpl-2025:b",1]]', r.json.rows.map((x) => [x.id, x.holders]));
  r = await call('GET', '/api/search?facets=0&publisher=' + encodeURIComponent('商務') + '&limit=10');
  check('browse with shelves: no book twice', new Set(ids(r.json)).size === ids(r.json).length && ids(r.json)[0] === 'hkpl-2025:c', ids(r.json));

  r = await call('GET', '/api/search?ids=hkpl-2025:b,nope,hkpl-2025:a');
  check('ids= returns those books only, skipping unknown ids', JSON.stringify(ids(r.json).sort()) === '["hkpl-2025:a","hkpl-2025:b"]', ids(r.json));
}

/* ------------------------------------------------ invite-only sign-up */
env.OPEN_SIGNUP = '';
{
  const N = await token('newcomer-n', 'n@example.com');
  r = await call('GET', '/api/me', N);
  check('a stranger cannot join', r.status === 403 && /invite only/.test(r.json.error), r);
  check('and no account was made', !db.prepare("SELECT 1 FROM users WHERE uid = 'newcomer-n'").get());
  const callInv = async (method, p, tok, code) => {
    const res = await worker.fetch(new Request('https://api.test' + p, {
      method, headers: { origin: 'https://justbooks.store', authorization: 'Bearer ' + tok, 'x-invite': code },
    }), env, { waitUntil: () => {} });
    return { status: res.status, json: await res.json() };
  };
  r = await callInv('GET', '/api/me', N, 'made-up');
  check('a made-up invite does not work', r.status === 403, r);

  r = await call('POST', '/api/me/invites', B);
  check('a member gets one invite', r.status === 200 && r.json.left === 0 && r.json.invites.length === 1, r.json);
  const withdrawn = r.json.invites[0].code;
  r = await call('POST', '/api/me/invites', B);
  check('and no second', r.status === 409, r);
  r = await call('DELETE', '/api/me/invites/' + withdrawn, B);
  check('an unused invite can be withdrawn, freeing a slot', r.json.left === 1, r.json);
  r = await call('POST', '/api/me/invites', B);
  // The second is from when members had three; it must go on working.
  const codes = [r.json.invites[0].code, 'older-invite'];
  db.prepare("INSERT INTO invites (code, inviter_uid, created_at) SELECT ?, inviter_uid, '2026-12-21T00:00:00.000Z' FROM invites WHERE code = ?").run(codes[1], codes[0]);
  r = await call('GET', '/api/me/invites', B);
  check('a member over the limit has none left', r.json.left === 0 && r.json.invites.length === 2, r.json);

  r = await callInv('GET', '/api/me', N, codes[0]);
  check('an invite lets a newcomer join', r.status === 200 && r.json.user.uid === 'newcomer-n', r);
  r = await call('GET', '/api/me/invites', B);
  check('the inviter sees who joined', r.json.invites.some((i) => i.used_uid === 'newcomer-n'), r.json);
  r = await call('DELETE', '/api/me/invites/' + codes[0], B);
  check('a used invite stays', r.json.invites.length === 2, r.json);
  const M = await token('newcomer-m', 'm@example.com');
  r = await callInv('GET', '/api/me', M, codes[0]);
  const ask = async (email, invite, ip) => {
    const res = await worker.fetch(new Request('https://api.test/api/signin-check', {
      method: 'POST', headers: { origin: 'https://justbooks.store', 'content-type': 'application/json', 'cf-connecting-ip': ip || '192.0.2.1' },
      body: JSON.stringify({ email, invite }),
    }), env, { waitUntil: () => {} });
    return { status: res.status, json: await res.json() };
  };
  let s = await ask('nobody@example.com');
  check('sign-in check: an unknown address is told invite only', s.status === 403 && s.json.error === 'invite only', s);
  s = await ask('B@Example.com');
  check('sign-in check: a member may sign in, whatever the case', s.status === 200, s);
  s = await ask('nobody@example.com', codes[1]);
  check('sign-in check: an unused invite lets a newcomer in', s.status === 200, s);
  s = await ask('nobody@example.com', codes[0]);
  check('sign-in check: a used invite is refused as used', s.status === 403 && /used/.test(s.json.error), s);
  s = await ask('b@example.com', codes[0]);
  check('sign-in check: a member with a used invite may still sign in', s.status === 200, s);
  s = await ask('nobody@example.com', withdrawn);
  check('sign-in check: a withdrawn invite is refused', s.status === 403 && /no such/.test(s.json.error), s);
  s = await ask('');
  check('sign-in check: an address is required', s.status === 400, s);
  for (let i = 0; i < 20; i++) s = await ask('nobody@example.com', '', '2001:db8::' + (i + 1));
  check('sign-in check: twenty an hour are answered', s.status === 403, s);
  s = await ask('b@example.com', '', '2001:db8:0:0:1::1');
  check('sign-in check: then the whole /64 is refused, members or not', s.status === 429, s);
  s = await ask('b@example.com', '', '2001:db8:0:1::1');
  check('sign-in check: other connections are not', s.status === 200, s);
  db.exec("UPDATE signin_checks SET hour = '2026-01-01T00'");
  s = await ask('b@example.com', '', '2001:db8::1');
  check('sign-in check: the count starts again next hour', s.status === 200 && db.prepare('SELECT COUNT(*) AS n FROM signin_checks').get().n === 1, s);

  /* The email with a 6-digit code. Google and the mail binding are stubbed;
     the service account's JWT is checked as Google would. */
  const post = async (p, body, ip) => {
    const res = await worker.fetch(new Request('https://api.test' + p, {
      method: 'POST', headers: { origin: 'https://justbooks.store', 'content-type': 'application/json', 'cf-connecting-ip': ip || '198.51.100.1' },
      body: JSON.stringify(body),
    }), env, { waitUntil: () => {} });
    return { status: res.status, json: await res.json() };
  };
  s = await post('/api/signin-email', { email: 'b@example.com' });
  check('code email: not set up → the site is told to use Firebase', s.status === 200 && s.json.sent === false, s);

  const sent = [];
  let mailDown = false, firebaseDown = false, tokens = 0, oobs = 0, jwtOk = true;
  env.EMAIL = { send: async (m) => { if (mailDown) throw Object.assign(new Error('no domain'), { code: 'E_SENDER_NOT_VERIFIED' }); sent.push(m); return { messageId: 'x' }; } };
  const pem = '-----BEGIN PRIVATE KEY-----\n' + Buffer.from(await crypto.subtle.exportKey('pkcs8', privateKey)).toString('base64').replace(/.{64}/g, '$&\n') + '\n-----END PRIVATE KEY-----\n';
  env.FIREBASE_SERVICE_ACCOUNT = JSON.stringify({ private_key_id: 'sa1', private_key: pem, client_email: 'signin@jimbocho-test.iam.gserviceaccount.com' });
  const fetchBefore = env.__fetch;
  env.__fetch = async (url, init) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      tokens++;
      const [h, c, sig] = new URLSearchParams(init.body).get('assertion').split('.');
      const claims = JSON.parse(Buffer.from(c, 'base64url'));
      jwtOk = jwtOk && claims.aud === url && claims.iss.startsWith('signin@') &&
        await crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKey, Buffer.from(sig, 'base64url'), new TextEncoder().encode(h + '.' + c));
      return Response.json({ access_token: 'ya29.test', expires_in: 3599 });
    }
    if (url !== 'https://identitytoolkit.googleapis.com/v1/projects/' + PROJECT + '/accounts:sendOobCode') throw new Error('unexpected fetch ' + url);
    const b = JSON.parse(init.body);
    if (firebaseDown) return Response.json({ error: { message: 'BACKEND' } }, { status: 503 });
    if (init.headers.authorization !== 'Bearer ya29.test' || !b.returnOobLink || b.requestType !== 'EMAIL_SIGNIN') return Response.json({}, { status: 400 });
    return Response.json({ email: b.email, oobCode: 'oob-' + (++oobs) + '-' + b.email });
  };
  const codeIn = (m) => /\d{6}/.exec(m.subject)[0];
  const wrong = (c) => String((Number(c) + 1) % 1000000).padStart(6, '0');

  s = await post('/api/signin-email', { email: 'nobody@example.com' });
  check('code email: an unknown address is told invite only, and sent nothing', s.status === 403 && s.json.error === 'invite only' && !sent.length, s);
  s = await post('/api/signin-email', { email: 'not an address' });
  check('code email: a malformed address is refused', s.status === 400 && !sent.length, s);

  s = await post('/api/signin-email', { email: 'B@example.com' });
  const one = { id: s.json.id, code: codeIn(sent[0]) };
  check('code email: a member is sent one', s.status === 200 && s.json.sent && sent[0].to === 'B@example.com' && jwtOk, s);
  check('from the shop\'s address, with the code and no link', sent[0].from.email === 'staff@justbooks.store' && [sent[0].text, sent[0].html].every((t) => t.includes(one.code) && !/https?:|oob/.test(t)), sent[0]);
  check('with the shop\'s lettering inside it, for light and for dark', sent[0].attachments.length === 2 && sent[0].attachments.every((a) =>
    sent[0].html.includes('src="cid:' + a.contentId + '"') && a.disposition === 'inline' && Buffer.from(a.content).subarray(1, 4).toString() === 'PNG'), sent[0]);
  check('the answer does not hold the code', !JSON.stringify(s.json).includes(one.code), s.json);
  const kept = JSON.stringify(db.prepare('SELECT * FROM signin_codes').all());
  check('nor does the database hold the code or the id', !kept.includes('"' + one.code + '"') && !kept.includes(one.id), kept);

  s = await post('/api/signin-code', { id: one.id, code: wrong(one.code) });
  check('a wrong code is refused, saying how many tries are left', s.status === 403 && /4 left/.test(s.json.error), s);
  s = await post('/api/signin-code', { id: 'someone-elses-page', code: one.code });
  check('the right code from a page that did not ask is refused', s.status === 410, s);
  firebaseDown = true;
  s = await post('/api/signin-code', { id: one.id, code: one.code });
  check('Firebase down does not spend the code', s.status === 502 && !/BACKEND/.test(s.json.error), s);
  firebaseDown = false;
  s = await post('/api/signin-code', { id: one.id, code: one.code });
  check('the right code gives a Firebase code for that address', s.status === 200 && s.json.email === 'b@example.com' && s.json.oobCode === 'oob-2-b@example.com', s);
  s = await post('/api/signin-code', { id: one.id, code: one.code });
  check('and works once', s.status === 410 && !s.json.oobCode, s);
  check('Google is asked for one access token', tokens === 1, tokens);

  s = await post('/api/signin-email', { email: 'b@example.com' });
  const two = { id: s.json.id, code: codeIn(sent[1]) };
  const tries = [];
  for (let i = 0; i < 5; i++) tries.push((await post('/api/signin-code', { id: two.id, code: wrong(two.code) })).status);
  s = await post('/api/signin-code', { id: two.id, code: two.code });
  check('after five wrong tries even the right code is refused', tries.join() === '403,403,403,403,410' && s.status === 410, [tries, s]);

  s = await post('/api/signin-email', { email: 'b@example.com' });
  const three = { id: s.json.id, code: codeIn(sent[2]) };
  db.exec("UPDATE signin_codes SET expires_at = '2026-01-01T00:00:00.000Z' WHERE used_at IS NULL");
  s = await post('/api/signin-code', three);
  check('an expired code is refused', s.status === 410, s);

  mailDown = true;
  s = await post('/api/signin-email', { email: 'b@example.com' });
  check('code email: a failed send falls back to Firebase and is not counted', s.status === 200 && s.json.sent === false &&
    db.prepare('SELECT COUNT(*) AS n FROM signin_codes').get().n === 3, s);
  mailDown = false;
  const burst = await Promise.all([1, 2, 3, 4].map(() => post('/api/signin-email', { email: 'b@example.com' }, '198.51.100.2')));
  check('code email: five an hour to one address, however they are asked for', burst.filter((x) => x.json.sent).length === 2 && sent.length === 5, burst);
  s = await post('/api/signin-email', { email: 'new@example.com', invite: codes[1] }, '198.51.100.2');
  check('code email: a newcomer with an invite is sent one', s.json.sent && sent[5].to === 'new@example.com', s);
  for (let i = 0; i < 20; i++) s = await post('/api/signin-email', { email: 'nobody@example.com' }, '198.51.100.3');
  check('code email: twenty an hour from one connection', s.status === 403, s);
  s = await post('/api/signin-email', { email: 'b@example.com' }, '198.51.100.3');
  check('code email: then no more', s.status === 429, s);
  /* Changing the email. Firebase's users are kept here as { uid: email }. */
  {
    const users = { 'buyer-b': 'b@example.com', 'seller-a': 'a@example.com', stranger: 'orphan@example.com' };
    const admin = [];
    let refuse = '';
    const signInOnly = env.__fetch;
    env.__fetch = async (url, init) => {
      const method = /accounts:(lookup|update|delete)$/.exec(url)?.[1];
      if (!method) return signInOnly(url, init);
      const b = JSON.parse(init.body);
      if (init.headers.authorization !== 'Bearer ya29.test' || method === refuse) return Response.json({ error: { message: 'BACKEND' } }, { status: 503 });
      admin.push(method);
      if (method === 'lookup') return Response.json({ users: Object.keys(users).filter((u) => b.email.includes(users[u])).map((localId) => ({ localId })) });
      if (method === 'delete') delete users[b.localId];
      if (method === 'update') users[b.localId] = b.email;
      return Response.json({});
    };
    db.exec('DELETE FROM signin_checks; DELETE FROM signin_codes');
    sent.length = 0;
    const emailOf = (uid) => db.prepare('SELECT email FROM users WHERE uid = ?').get(uid).email;
    const row = () => JSON.stringify({ ...db.prepare("SELECT * FROM people WHERE uid = 'buyer-b'").get(), email: 0, updated_at: 0 });
    const ask = async (email, tok = B) => {
      const c = await call('POST', '/api/me/email', tok, { email });
      return { ...c, id: c.json.id, code: c.status === 200 ? codeIn(sent.at(-1)) : '' };
    };
    const type = (c, code = c.code, tok = B) => call('POST', '/api/me/email/code', tok, { id: c.id, code });
    const before = row();

    check('new email: needs a sign-in', (await call('POST', '/api/me/email', null, { email: 'x@example.com' })).status === 401);
    check('new email: a malformed address is refused', (await ask('nonsense')).status === 400);
    check('new email: so is the one they have', (await ask('B@Example.com')).status === 409);
    check('new email: and another member\'s', (await ask('A@example.com')).status === 409 && !sent.length);

    let c = await ask('New-B@example.com');
    check('new email: the code goes to the new address', c.status === 200 && sent.length === 1 && sent[0].to === 'New-B@example.com' && /更改/.test(sent[0].subject), c);
    check('new email: nothing changes yet', emailOf('buyer-b') === 'b@example.com');
    check('new email: the code does not sign anyone in', (await post('/api/signin-code', { id: c.id, code: c.code })).status === 403);
    const other = await type(c, c.code, K);
    check('new email: nor work for another member', /wrong code/.test(other.json.error) && emailOf('admin-k') === 'k@example.com', other);
    const typo = await type(c, wrong(c.code));
    check('new email: a wrong code is refused', typo.status === 403 && /2 left/.test(typo.json.error), typo);
    refuse = 'update';
    check('new email: Firebase down changes nothing and keeps the code', (await type(c)).status === 502 && emailOf('buyer-b') === 'b@example.com');
    refuse = '';
    const done = await type(c);
    check('new email: the right code changes it, in Firebase and here', done.status === 200 && users['buyer-b'] === 'new-b@example.com' && emailOf('buyer-b') === 'new-b@example.com', done);
    check('new email: with a code for this page to sign in again', /-new-b@example\.com$/.test(done.json.oobCode), done);
    check('new email: everything else about the account is as it was', row() === before, row());
    check('new email: the old address is told, and not the new one', sent.length === 2 && sent[1].to === 'b@example.com' && !/new-b/i.test(sent[1].text + sent[1].html), sent[1]);
    check('new email: the change is on record', db.prepare("SELECT before, after FROM revisions WHERE action = 'user.email' AND uid = 'buyer-b'").get().before === '{"email":"b@example.com"}');
    check('new email: the code works once', (await type(c)).status === 410);
    check('new email: the new address may sign in', (await post('/api/signin-check', { email: 'new-b@example.com' })).status === 200);
    check('new email: the old one is no longer a member\'s', (await post('/api/signin-check', { email: 'b@example.com' })).status === 403);
    check('new email: an old token does not put the old address back', (await call('GET', '/api/me', B)).json.user.email === 'new-b@example.com');

    const signIn = await post('/api/signin-email', { email: 'new-b@example.com' });
    check('new email: a sign-in code does not change an email', (await type({ id: signIn.json.id, code: codeIn(sent.at(-1)) })).status === 403);

    c = await ask('orphan@example.com');
    check('new email: a sign-in that never became a member makes way', (await type(c)).status === 200 && !('stranger' in users) && users['buyer-b'] === 'orphan@example.com');

    c = await ask('late@example.com');
    users['seller-a'] = 'late@example.com';
    admin.length = 0;
    check('new email: an address a member holds in Firebase is not taken from them', (await type(c)).status === 409 && admin.join() === 'lookup' && emailOf('buyer-b') === 'orphan@example.com');

    db.exec("UPDATE users SET status = 'suspended' WHERE uid = 'buyer-b'");
    check('new email: not for a suspended account', (await ask('other@example.com')).status === 403);
    db.exec("UPDATE users SET status = 'active' WHERE uid = 'buyer-b'");
    mailDown = true;
    check('new email: it says when no code could be sent', (await ask('other@example.com')).status === 503);
    mailDown = false;
    db.exec("UPDATE users SET email = 'b@example.com' WHERE uid = 'buyer-b'; DELETE FROM revisions WHERE action = 'user.email'; DELETE FROM signin_checks");
    env.__fetch = signInOnly;
  }
  delete env.EMAIL;
  delete env.FIREBASE_SERVICE_ACCOUNT;
  env.__fetch = fetchBefore;

  check('an invite works once', r.status === 403 && /used/.test(r.json.error), r);
  r = await call('GET', '/api/me', N);
  check('a member stays a member without the invite', r.status === 200, r);

  // The page asks for several things at once after the first sign-in: here
  // one request joins while another is between its two looks at the database.
  const P = await token('newcomer-p', 'p@example.com');
  const DB = env.DB;
  let other = null;
  env.DB = Object.create(DB, { prepare: { value: (sql) => {
    const st = DB.prepare(sql);
    if (other || !sql.startsWith('SELECT * FROM invites')) return st;
    return { bind: (...a) => ({ first: async () => {
      env.DB = DB;
      other = await callInv('GET', '/api/me', P, codes[1]);
      return st.bind(...a).first();
    } }) };
  } } });
  r = await callInv('GET', '/api/me/shelf', P, codes[1]);
  env.DB = DB;
  check('requests sent together by a newcomer are all let in', other && other.status === 200 && r.status === 200, { other, r });

  for (let i = 0; i < 5; i++) r = await call('POST', '/api/me/invites', K);
  check('an admin has no limit', r.status === 200 && r.json.left === null && r.json.invites.length === 5, r.json);
  r = await worker.fetch(new Request('https://api.test/api/me', { method: 'OPTIONS', headers: { origin: 'https://justbooks.store' } }), env, {});
  check('CORS allows PUT and the invite header', /PUT/.test(r.headers.get('access-control-allow-methods')) && /x-invite/.test(r.headers.get('access-control-allow-headers')));
}

/* A second record of the same book shares its page, so its copies
 * show there whichever record they were filed under. */
{
  db.exec(`INSERT INTO books (rowid, id, dataset, title, title_display, zh_first, isbn, language)
    VALUES (8, 'ncl-nbinet:1', 'ncl-nbinet', '香港文學史 / 陳國球', '香港文學史 / 陳國球', 0, '9789620701238', 'zh')`);
  const own = db.prepare("SELECT COUNT(*) AS n FROM copies WHERE book_id = 'hkpl-2025:1' AND status IN ('available', 'reserved')").get().n;
  db.exec(`INSERT INTO copies (id, book_id, uid, price, status, created_at, updated_at)
    SELECT 'dup-copy', 'ncl-nbinet:1', uid, 5, 'available', '2026', '2026' FROM users WHERE status = 'active' AND uid <> 'newcomer-n' LIMIT 1`);
  for (const id of ['hkpl-2025:1', 'ncl-nbinet:1']) {
    const r = await call('GET', '/api/book?id=' + id);
    check('copies under every record of the book: ' + id, r.json.copies.length === own + 1, r.json);
  }
}

/* ------------------------------------------------ usernames and pictures */
{
  const { userPage } = await import('./page.js');
  const sql = fs.readFileSync(path.join(root, 'tools', 'd1', 'marketplace.sql'), 'utf8');
  db.exec("UPDATE users SET status = 'active' WHERE uid = 'seller-a'"); // suspended above
  let r = await call('GET', '/api/me', A);
  const first = r.json.user.username;
  check('everyone has a random username', /^[a-hjkmnp-z]{6}$/.test(first) && r.json.user.username_changed === false, r.json.user);

  db.exec("INSERT INTO users (uid, email, name, created_at, updated_at) VALUES ('old-1', 'o1@example.com', '舊書友', '2026', '2026'), ('old-2', 'o2@example.com', '另一位', '2026', '2026')");
  db.exec(sql);
  const old = db.prepare("SELECT username FROM usernames WHERE uid LIKE 'old-%'").all().map((x) => x.username);
  check('members from before get one', old.length === 2 && old[0] !== old[1] && old.every((n) => /^[a-hjkmnp-z]{6}$/.test(n)), old);
  r = await call('GET', '/api/me', A);
  check('running the script again changes nobody', r.json.user.username === first, r.json.user);

  for (const bad of ['', 'abcd', 'a'.repeat(21), 'with space', '書友書友書', 'a/b/c']) {
    r = await call('POST', '/api/me/username', A, { username: bad });
    check('not a username: "' + bad + '"', r.status === 400, r);
  }
  for (const no of ['Admin', old[0]]) {
    r = await call('POST', '/api/me/username', A, { username: no });
    check('taken: ' + no, r.status === 409 && /taken/.test(r.json.error), r);
    r = await call('GET', '/api/usernames/' + no);
    check('and said so beforehand', r.json.available === false, r.json);
  }
  r = await call('GET', '/api/usernames/ckxpress');
  check('a free name', r.json.available === true, r.json);
  r = await call('POST', '/api/me/username', A, { username: ' @CKXpress ' });
  check('chosen, in lower case', r.status === 200 && r.json.user.username === 'ckxpress' && r.json.user.username_changed === true, r);
  r = await call('POST', '/api/me/username', A, { username: 'second' });
  check('only once', r.status === 409 && /already/.test(r.json.error), r);
  r = await call('POST', '/api/me/username', B, { username: first });
  check("a first username stays its owner's", r.status === 409 && /taken/.test(r.json.error), r);

  // Both pass every check before either writes: the table itself decides.
  const results = await Promise.all(['race-one', 'race-two'].map((username) => call('POST', '/api/me/username', K, { username })));
  check('two changes at once: one wins', results.map((x) => x.status).sort().join() === '200,409', results);

  for (const key of ['ckxpress', first, 'seller-a']) {
    r = await call('GET', '/api/users/' + key);
    check('found by ' + key, r.status === 200 && r.json.user.username === 'ckxpress' && !('email' in r.json.user) && !('phone' in r.json.user), r.json);
  }
  r = await call('GET', '/api/users/nobody-here');
  check('nobody', r.status === 404, r);

  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  r = await call('PUT', '/api/me/avatar', A, { image: Buffer.from('<svg onload=alert(1)>').toString('base64') });
  check('only a JPEG', r.status === 400, r);
  r = await call('PUT', '/api/me/avatar', A, { image: Buffer.concat([jpeg, Buffer.alloc(200 * 1024)]).toString('base64') });
  check('and a small one', r.status === 413, r);
  r = await call('PUT', '/api/me/avatar', A, { image: jpeg.toString('base64') });
  const pic = r.json.user.avatar;
  check('a picture', r.status === 200 && /^\/api\/avatars\/\w+$/.test(pic), r);
  const get = (p) => worker.fetch(new Request('https://api.test' + p), env, {});
  let res = await get(pic);
  check('is served as it was sent', res.status === 200 && res.headers.get('content-type') === 'image/jpeg' &&
    Buffer.from(await res.arrayBuffer()).equals(jpeg), res.status);
  r = await call('PUT', '/api/me/avatar', A, { image: jpeg.toString('base64') });
  check('a new one has a new address, and the old is gone', r.json.user.avatar !== pic && (await get(pic)).status === 404, r.json);

  const shell = async () => fs.readFileSync(path.join(root, 'site', 'index.html'), 'utf8');
  const open = (p, e) => userPage(new Request('https://justbooks.store' + p), e || env, shell);
  db.exec("UPDATE users SET bio = '</title><b>$&' WHERE uid = 'seller-a'");
  res = await open('/@ckxpress');
  let html = await res.text();
  check('/@ckxpress is a page', res.status === 200 && html.includes('(@ckxpress) — 義守書店</title>') &&
    html.includes('content="https://justbooks.store/@ckxpress"') && html.includes('likerland.workers.dev' + r.json.user.avatar) &&
    html.includes('noindex') && !html.includes('<b>$&'), res.status);
  for (const p of ['/@' + first, '/@CKXpress', '/%40ckxpress', '/@seller-a', '/@ckxpress/']) {
    res = await open(p);
    check(p + ' leads there', res.status === 302 && res.headers.get('location') === 'https://justbooks.store/@ckxpress', res.status);
  }
  for (const [p, name] of [['/@ckxpress', 'ckxpress'], ['/%40ckxpress', 'ckxpress'], ['/node/ckxpress', null], ['/@', null], ['/isbn/1', null], ['/', null]]) {
    check('the app reads ' + p, UserUrl.keyIn(p) === name, UserUrl.keyIn(p));
  }
  res = await worker.fetch(new Request('https://justbooks.store/@'), env, {});
  check('/@ alone goes home', res.status === 301 && res.headers.get('location') === 'https://justbooks.store/', res.status);
  res = await open('/@nobody-here');
  check('an unknown name is a 404 that opens the app', res.status === 404 && (await res.text()).includes('app.js'), res.status);
  res = await open('/@ckxpress', { DB: { prepare() { throw new Error('down'); } } });
  check('a database fault is a 503', res.status === 503, res.status);

  r = await call('DELETE', '/api/me/avatar', A);
  check('a picture can be removed', r.json.user.avatar === '', r.json);
  db.exec("UPDATE users SET status = 'suspended' WHERE uid = 'old-1'");
  r = await call('GET', '/api/users/' + old[0]);
  check('a suspended member has no page', r.status === 404, r);
}

/* ------------------------------------------------ the shelf in public */
{
  const { userPage } = await import('./page.js');
  const shell = async () => fs.readFileSync(path.join(root, 'site', 'index.html'), 'utf8');
  const shelf = '/api/users/ckxpress/shelf';
  db.exec("DELETE FROM shelves WHERE uid = 'seller-a'");
  await call('PUT', '/api/me/shelf/' + encodeURIComponent('hkpl-2025:1'), A, { p: 4321 });
  await call('PUT', '/api/me/shelf/' + encodeURIComponent('gone:1'), A, { p: null });
  let r = await call('GET', '/api/me', A);
  check('a shelf is public to begin with', r.json.user.shelf_private === false, r.json.user);
  r = await call('GET', '/api/users/ckxpress');
  check('the public page counts the shelf, less books no longer catalogued', r.json.shelf === 1, r.json);
  r = await call('GET', shelf);
  check('and lists it, with addresses', r.status === 200 && r.json.total === 1 && r.json.rows[0].id === 'hkpl-2025:1' && r.json.rows[0].path === '9789620701238', r.json);
  check('without the price noted on it', !JSON.stringify(r.json).includes('4321'), r.json);
  r = await call('GET', shelf + '?offset=1');
  check('a page past the end is empty', r.status === 200 && r.json.rows.length === 0 && r.json.total === 1, r.json);
  for (let i = 0; i < 54; i++) {
    db.prepare("INSERT INTO books (rowid, id, dataset, title, title_display, isbn) VALUES (?, ?, 'hkpl-2025', ?, ?, '')").run(5000 + i, 'many:' + i, '書 ' + i, '書 ' + i);
    db.prepare("INSERT INTO shelves (uid, book_id, added_at) VALUES ('seller-a', ?, '2026-01-01')").run('many:' + i);
  }
  r = await call('GET', shelf);
  const top = r.json.rows.map((b) => b.id);
  check('fifty books at a time', top.length === 50 && r.json.total === 55, [top.length, r.json.total]);
  r = await call('GET', shelf + '?offset=50');
  check('then the rest', r.json.rows.length === 5 && !r.json.rows.some((b) => top.includes(b.id)), r.json.rows.length);
  db.exec("DELETE FROM shelves WHERE book_id LIKE 'many:%'; DELETE FROM books WHERE id LIKE 'many:%'");
  r = await call('GET', '/api/users/nobody-here/shelf');
  check('nobody has no shelf', r.status === 404, r);

  // Two copies for sale of a book on the shelf by another of its records.
  db.exec("UPDATE copies SET status = 'gone' WHERE uid = 'seller-a' AND status = 'available'");
  db.exec("INSERT INTO books (rowid, id, dataset, title, title_display, isbn) VALUES (90, 'hkpl-2024:1', 'hkpl-2024', '香港文學史', '香港文學史', '9789620701238'), (91, 'hkpl-2025:other', 'hkpl-2025', '夜航', '夜航', '')");
  await call('PUT', '/api/me/shelf/' + encodeURIComponent('hkpl-2025:other'), A, {});
  const sell = db.prepare("INSERT INTO copies (id, book_id, uid, condition, price, status, created_at, updated_at) VALUES (?, 'hkpl-2024:1', 'seller-a', 'fair', 30, 'available', '2026-12-01', '2026-12-01')");
  sell.run('two-1');
  sell.run('two-2');
  r = await call('GET', '/api/users/ckxpress');
  check('copies for sale come with their book', r.json.copies.length === 2 && r.json.copies.every((c) => c.book.id === 'hkpl-2024:1' && c.book.path === '9789620701238'), r.json);
  check('and the page counts the shelf with and without them', r.json.shelf === 2 && r.json.unlisted === 1, r.json);
  r = await call('GET', shelf + '?unlisted=1');
  check('the shelf less the books for sale', r.json.total === 1 && r.json.rows.map((b) => b.id).join() === 'hkpl-2025:other', r.json);
  r = await call('GET', shelf);
  check('or all of it', r.json.total === 2 && r.json.rows.length === 2, r.json);

  r = await call('PATCH', '/api/me', A, { shelf_private: 'false' });
  check('only true or false', r.status === 400, r);
  const before = (await call('GET', '/api/me', A)).json.user;
  r = await call('PATCH', '/api/me', A, { shelf_private: true });
  check('made private, and nothing else changes', r.status === 200 && r.json.user.shelf_private === true &&
    JSON.stringify({ ...r.json.user, shelf_private: false }) === JSON.stringify(before), r.json);
  for (const key of ['ckxpress', 'seller-a']) {
    r = await call('GET', '/api/users/' + key + '/shelf');
    check('a private shelf is refused by ' + key, r.status === 403 && !r.json.rows, r);
    r = await call('GET', '/api/users/' + key + '/shelf', B);
    check('to other members too', r.status === 403, r);
    r = await call('GET', '/api/users/' + key);
    check('and the page only says there is none', r.status === 200 && r.json.shelf === null && r.json.unlisted === null && r.json.copies.length === 2, r.json);
  }
  const res = await userPage(new Request('https://justbooks.store/@ckxpress'), env, shell);
  check('the link preview still works', res.status === 200 && !(await res.text()).includes('書架上有'), res.status);
  r = await call('PATCH', '/api/me', A, { bio: 'x' });
  check('saving the profile leaves it private', r.json.user.shelf_private === true, r.json);
  r = await call('GET', '/api/me/shelf', A);
  check('the owner still has it', Object.keys(r.json.items).length === 3, r.json);
  r = await call('PATCH', '/api/me', A, { shelf_private: false });
  r = await call('GET', shelf);
  check('and can show it again', r.status === 200, r);
}

/* ------------------------------------------------ names made from emails */
{
  const { execFileSync } = await import('node:child_process');
  const run = () => db.exec(execFileSync(process.execPath,
    ['--no-warnings', path.join(root, 'tools', 'd1', 'rename-email-names.mjs')], { encoding: 'utf8' }));
  const add = (uid, email, name) => db.prepare(
    "INSERT INTO users (uid, email, name, created_at, updated_at) VALUES (?, ?, ?, '2026-12-20', '2026-12-20')").run(uid, email, name);
  const update = (uid, before, after) => db.prepare(
    "INSERT INTO revisions (uid, action, target, before, after, at) VALUES (?, 'user.update', ?, ?, ?, '2026-12-21')")
    .run(uid, 'user:' + uid, JSON.stringify({ name: before }), JSON.stringify({ name: after }));
  const nameOf = (uid) => db.prepare('SELECT name FROM users WHERE uid = ?').get(uid).name;
  const random = /^[\u4e00-\u9fff]+的[\u4e00-\u9fff]+$/;
  add('e-1', 'chan.taiman@example.com', 'chan.taiman');
  add('e-2', 'x'.repeat(50) + '@example.com', 'x'.repeat(40));
  add('e-3', 'wong@example.com', '黃小姐');
  add('e-4', 'lee@example.com', 'lee');
  update('e-4', '李', 'lee');
  add('e-5', 'ho@example.com', 'ho');
  update('e-5', 'ho', 'ho'); // saved a phone number, not a name
  const names = db.prepare("SELECT uid, name FROM users WHERE uid NOT LIKE 'e-%'").all();
  run();
  check('a name from an email is replaced', ['e-1', 'e-2', 'e-5'].every((u) => random.test(nameOf(u))), ['e-1', 'e-2', 'e-5'].map(nameOf));
  check('a chosen one stays', nameOf('e-3') === '黃小姐' && nameOf('e-4') === 'lee', [nameOf('e-3'), nameOf('e-4')]);
  check('nobody else is touched', names.every((n) => nameOf(n.uid) === n.name));
  const given = nameOf('e-1');
  run();
  check('and only once', nameOf('e-1') === given, [given, nameOf('e-1')]);
  update('e-1', given, 'chan.taiman');
  db.exec("UPDATE users SET name = 'chan.taiman' WHERE uid = 'e-1'");
  run();
  check('someone may choose their old name again', nameOf('e-1') === 'chan.taiman', nameOf('e-1'));
}

/* ------------------------------------------------ English books, from Open Library */
{
  const { DAILY_LOOKUPS } = await import('./lookup.js');
  env.OPEN_SIGNUP = '1';
  const member = await token('u-look', 'look@example.com');
  const look = (tok, query) => call('GET', '/api/lookup?' + new URLSearchParams(query), tok);
  const ISBN = '9780143127741';
  let asked = [];
  let answer = {};
  env.__lookupFetch = async (url, options) => {
    asked.push({ url, options });
    const said = Object.keys(answer).find((part) => url.includes(part));
    if (answer[said] instanceof Error) throw answer[said];
    return answer[said] instanceof Response ? answer[said] : new Response(JSON.stringify(said ? answer[said] : {}));
  };

  check('signed out cannot look up', (await look(undefined, { isbn: ISBN })).status === 401);
  check('a wrong check digit is refused', (await look(member, { isbn: '9780143127742' })).status === 400);
  check('so is nothing at all', (await look(member, {})).status === 400);
  let r = await look(member, { isbn: '9789620701238' });
  check('a Hong Kong ISBN is not asked about', r.status === 200 && r.json.books.length === 0 && asked.length === 0, r.json);

  answer = { ['ISBN:' + ISBN]: { ['ISBN:' + ISBN]: {
    key: '/books/OL26631800M', title: ' The Body  Keeps the Score', subtitle: 'Brain, Mind, and Body', publish_date: 'Sep 08, 2015',
    authors: [{ name: 'Bessel van der Kolk' }, { name: 'King, Jr.' }], publishers: [{ name: 'Penguin Group' }],
  } } };
  r = await look(member, { isbn: '0-14-312774-8' });
  const book = r.json.books && r.json.books[0];
  check('an ISBN-10 finds its book, in the form\'s words', r.status === 200 && r.json.books.length === 1 && book.title === 'The Body Keeps the Score' &&
    book.authors === 'Bessel van der Kolk, King Jr.' && book.publisher === 'Penguin Group' && book.year === 2015 && book.isbn === ISBN && book.language === 'en', r.json);
  check('Open Library is told who asks', /justbooks\.store; staff@justbooks\.store/.test(asked[0].options.headers['user-agent']), asked[0].options.headers);
  check('nothing is in the catalogue yet', !db.prepare('SELECT 1 FROM books WHERE isbn = ?').get(ISBN));
  await look(member, { isbn: ISBN });
  check('asked once', asked.length === 1, asked.length);

  r = await call('POST', '/api/books', member, book);
  check('and saved as it stands', r.status === 200 && r.json.duplicate === false && r.json.book.isbn === ISBN && r.json.book.year === 2015, r.json);
  check('with where it came from', JSON.parse(db.prepare('SELECT doc FROM community_docs WHERE id = ?').get(r.json.book.id).doc).openlibrary === 'OL26631800M');
  r = await call('GET', '/api/search?q=' + ISBN);
  check('searchable at once', r.json.rows.length === 1, r.json);

  asked = [];
  answer = {};
  await look(member, { isbn: '9780670785933' });
  r = await look(member, { isbn: '9780670785933' });
  check('a book it lacks is remembered too', r.json.books.length === 0 && asked.length === 1);
  db.exec("UPDATE outside_books SET at = '2020-01-01T00:00:00.000Z'");
  await look(member, { isbn: '9780670785933' });
  check('for a month', asked.length === 2 && db.prepare('SELECT COUNT(*) AS n FROM outside_books').get().n === 1);
  answer = { 'ISBN:9780062316097': { 'ISBN:9780062316097': { title: 'Untitled 9402' } } };
  check('a placeholder title is no book', (await look(member, { isbn: '9780062316097' })).json.books.length === 0);

  const edition = (key, isbn, over) => ({ key: '/books/' + key, title: 'The Body Keeps the Score', isbn_13: isbn ? [isbn] : undefined, publishers: ['Viking'], publish_date: '2014', languages: [{ key: '/languages/eng' }], ...over });
  asked = [];
  answer = {
    'search.json': { docs: [{ key: '/works/OL2W', title: 'Workbook for The Body Keeps the Score' }, { key: '/works/OL1W', title: 'The Body Keeps the Score', author_name: ['Bessel van der Kolk'] }] },
    '/works/OL1W/editions': { entries: [
      edition('OL9M', '9780099590088', { title: 'The Body Keeps the Score: a Graphic History', publish_date: '2098' }),
      edition('OL1M', '9780670785933'),
      edition('OL2M', '9780143127741', { publishers: ['Penguin Group'], publish_date: 'Sep 08, 2015' }),
      edition('OL3M', null, { isbn_10: ['0241003989'], languages: undefined, publish_date: '2020' }),
      edition('OL4M', '9780593412701', { physical_format: 'eAudiobook' }),
      edition('OL5M', '9798890981967', { title: 'Cuerpo Lleva la Cuenta', languages: [{ key: '/languages/spa' }] }),
      edition('OL6M', '9788932473291', { languages: undefined }),
      edition('OL7M', null),
      edition('OL8M', '9780670785933'),
    ] },
  };
  r = await look(member, { title: 'Body keeps the score', author: 'Van der Kolk', publisher: 'Penguin' });
  check('a title gives the printed English editions, the publisher\'s first', r.json.books.map((b) => b.openlibrary).join() === 'OL2M,OL3M,OL1M,OL9M' && r.json.books[3].year === null &&
    r.json.books[1].isbn === '9780241003985' && r.json.books[0].authors === 'Bessel van der Kolk', r.json);
  check('in two questions', asked.length === 2, asked.map((a) => a.url));
  check('a title nothing like it finds nothing', (await look(member, { title: 'Cooking for one' })).json.books.length === 0);

  asked = [];
  answer = { 'ISBN:9780316731027': new Error('secret upstream detail') };
  r = await look(member, { isbn: '9780316731027' });
  check('a dropped connection is tried again, then a plain 502', r.status === 502 && asked.length === 2 && !/secret/.test(r.json.error), r);
  asked = [];
  answer = { 'ISBN:9780316731027': new Response('slow down', { status: 429 }) };
  r = await look(member, { isbn: '9780316731027' });
  check('told to slow down, it does', r.status === 502 && asked.length === 1, r);
  answer = {};
  check('and a failure is not remembered', (await look(member, { isbn: '9780316731027' })).status === 200);

  db.prepare('UPDATE outside_lookups SET n = ? WHERE uid = ?').run(DAILY_LOOKUPS, 'u-look');
  check('the day has a limit', (await look(member, { isbn: '9781906598877' })).status === 429);
  check('but kept answers are free', (await look(member, { isbn: '9780316731027' })).status === 200);
  delete env.__lookupFetch;
  env.OPEN_SIGNUP = '';
}

/* ------------------------------------------------ reading a photo */
{
  const { photoIn, DAILY_PHOTOS } = await import('./recognize.js');
  const image = '/9j/' + 'A'.repeat(200);
  const says = (content) => ({ choices: [{ message: { content } }] });
  const book = { title: ' 香港  文學史 ', subtitle: '', author: '陳國球', publisher: '商務', volume: '', isbn: '' };
  env.OPEN_SIGNUP = '1';
  const member = await token('u-photo', 'photo@example.com');
  const read = (tok, img) => call('POST', '/api/recognize', tok, { image: img || image });
  const seen = (kind) => says(JSON.stringify({ kind, books: [book, book] }));

  let r = await read(member);
  check('without the binding it says so', r.status === 503, r);
  let asked = null;
  env.AI = { run: async (model, req) => { asked = { model, req }; return seen('cover'); } };
  check('signed out is refused', (await read()).status === 401);
  check('something not a JPEG is refused', (await read(member, 'iVBORw0KGgo=')).status === 400);
  check('nothing was asked of the model for those', asked === null);
  r = await read(member);
  check('a cover is one book, tidied', r.status === 200 && r.json.kind === 'cover' && r.json.books.length === 1 && r.json.books[0].title === '香港 文學史', r.json);
  check('the photo goes in as an image', asked.req.messages[0].content[0].image_url.url === 'data:image/jpeg;base64,' + image);
  env.AI.run = async () => seen('spine');
  r = await read(member);
  check('a shelf is all of them, and counts down', r.json.kind === 'spine' && r.json.books.length === 2 && r.json.left === DAILY_PHOTOS - 2, r.json);

  env.AI.run = async () => { throw new Error('secret upstream detail'); };
  r = await read(member);
  check('a model error is a plain 502', r.status === 502 && !/secret/.test(r.json.error), r);
  env.AI.run = async () => says('Sorry, I cannot see any books.');
  check('so is an answer that is not JSON', (await read(member)).status === 502);

  db.prepare('UPDATE photo_reads SET n = ? WHERE uid = ?').run(DAILY_PHOTOS, 'u-photo');
  env.AI.run = async () => { throw new Error('should not be reached'); };
  check('the day has a limit', (await read(member)).status === 429);

  /* An admin is told, and adds more with one press. */
  const box = [];
  const later = [];
  env.EMAIL = { send: async (m) => { box.push(m); } };
  const readTold = async () => {
    const res = await worker.fetch(new Request('https://api.test/api/recognize', { method: 'POST', headers: { authorization: 'Bearer ' + member, 'content-type': 'application/json' }, body: JSON.stringify({ image }) }),
      env, { waitUntil: (p) => later.push(p) });
    await Promise.all(later.splice(0));
    return { status: res.status, json: await res.json() };
  };
  const used = () => db.prepare("SELECT n FROM photo_reads WHERE uid = 'u-photo'").get().n;
  const waits = async () => (await call('GET', '/api/admin/photos', K)).json.members;
  const raise = (tok = K) => call('POST', '/api/admin/photos/u-photo', tok);
  await call('GET', '/api/me', K);
  db.exec('DELETE FROM photo_caps');
  db.prepare('UPDATE photo_reads SET n = ? WHERE uid = ?').run(DAILY_PHOTOS - 2, 'u-photo');
  env.AI.run = async () => seen('cover');
  const before = (await call('GET', '/api/me/news', K)).json.admin.open;
  r = await readTold();
  check('nobody is told with one photo left', r.json.left === 1 && box.length === 0 && (await waits()).length === 0, r);
  check('nor can a cap be raised before it is reached', (await raise()).status === 409);
  r = await readTold();
  const name = db.prepare("SELECT name FROM users WHERE uid = 'u-photo'").get().name;
  check('the last photo is read, and the admin emailed', r.status === 200 && r.json.left === 0 && box.length === 1 && box[0].to === 'k@example.com' &&
    box[0].subject === name + ' 今天已用完 60 張照片的辨認次數' && box[0].text.includes('https://justbooks.store/#/admin'), box);
  const username = db.prepare("SELECT username FROM people WHERE uid = 'u-photo'").get().username;
  check('with who it is', username && [box[0].text, box[0].html].every((t) => t.includes('@' + username + ' · photo@example.com')), box[0].text);
  check('there too', (await waits())[0].email === 'photo@example.com' && (await waits())[0].username === username);
  check('it is on 管理, and in the dot', (await waits())[0].used === DAILY_PHOTOS && (await call('GET', '/api/me/news', K)).json.admin.open === before + 1);
  check('trying again tells nobody twice, and is not counted', (await readTold()).status === 429 && (await readTold()).status === 429 && box.length === 1 && used() === DAILY_PHOTOS);
  check('a member cannot see or raise it', (await raise(member)).status === 403 && (await call('GET', '/api/admin/photos', member)).status === 403);
  r = await raise();
  check('one press, and nobody waits', r.status === 200 && r.json.members.length === 0 && (await call('GET', '/api/me/news', K)).json.admin.open === before, r);
  check('a second press adds no more', (await raise()).status === 409);
  r = await readTold();
  check('the member goes on, with as many again', r.status === 200 && r.json.left === DAILY_PHOTOS - 1, r);
  db.prepare('UPDATE photo_reads SET n = ? WHERE uid = ?').run(2 * DAILY_PHOTOS - 1, 'u-photo');
  await readTold();
  check('used up again, the admin is told again', box.length === 2 && box[1].subject.includes('120 張') && (await waits())[0].used === 2 * DAILY_PHOTOS && (await readTold()).status === 429, box[1]);
  db.exec("UPDATE photo_caps SET day = '2020-01-01'");
  check('the next day nothing waits', (await waits()).length === 0 && (await call('GET', '/api/me/news', K)).json.admin.open === before);
  delete env.EMAIL;
  env.AI.run = async () => says('{"books": []}');
  db.prepare("INSERT INTO photo_reads VALUES ('admin-k', date('now'), 9999)").run();
  r = await read(await token('admin-k', 'k@example.com'));
  check('but not for an admin', r.status === 200 && r.json.left === null, r);
  db.prepare("UPDATE users SET status = 'suspended' WHERE uid = 'u-photo'").run();
  check('a suspended member is refused', (await read(member)).status === 403);

  const cut = '```json\n{"kind": "spine", "books": [' + JSON.stringify(book) + ', {"title": "活';
  const kept = photoIn(says(cut));
  check('a shelf cut short keeps its kind and the whole books', kept.kind === 'spine' && kept.books.length === 1, kept);
  check('an answer already parsed', photoIn({ response: { kind: 'back', books: [book] } }).kind === 'back');
  check('without a kind, several books are a shelf', photoIn(says(JSON.stringify({ books: [book, book] }))).books.length === 2);
  check('and one is a cover', photoIn(says(JSON.stringify({ kind: 'selfie', books: [book] }))).kind === 'cover');
  check('entries with nothing to go on are dropped', photoIn(says('{"books":[{"title":"","isbn":""},null]}')).books.length === 0);
  delete env.AI;
  env.OPEN_SIGNUP = '';
}

/* ------------------------------------------------ terms, blocks, reports */
{
  env.OPEN_SIGNUP = '1';
  db.exec('DROP TRIGGER agree');
  const P = await token('poster-p', 'p@example.com');
  const Q = await token('buyer-q', 'q@example.com');
  let r = await call('GET', '/api/me', P);
  check('a new member has terms to agree to', r.json.user.terms_due === TERMS && r.json.user.blocked.length === 0 && r.json.user.reports === undefined, r.json);
  r = await call('PATCH', '/api/me', P, { bio: '你好' });
  check('and writes nothing before that', r.status === 403 && r.json.error === 'accept the terms first', r);
  check('nor by agreeing to an old version', (await call('POST', '/api/me/terms', P, { version: '2020-01-01' })).status === 409);
  await call('POST', '/api/me/terms', P, { version: TERMS });
  await call('POST', '/api/me/terms', P, { version: TERMS });
  await call('POST', '/api/me/terms', Q, { version: TERMS });
  r = await call('PATCH', '/api/me', P, { bio: '你好', phone: '94567890', sf_point: SF[0].code });
  check('after agreeing they can', r.status === 200 && r.json.user.terms_due === '', r);
  db.exec(AGREE);
  await call('PATCH', '/api/me', Q, { phone: '95678901', sf_point: SF[0].code });

  const list = async () => (await call('POST', '/api/copies', P, { book_id: 'hkpl-2025:1', price: 0, note: '壞話' })).json.copy.id;
  const one = await list();
  const two = await list();
  const order = (await call('POST', '/api/requests', Q, { copy_id: one })).json.request.id;
  r = await call('PUT', '/api/me/blocks/poster-p', Q);
  check('blocking lists them', r.status === 200 && r.json.blocked.length === 1 && r.json.blocked[0].uid === 'poster-p' && r.json.blocked[0].username, r);
  check('twice is once', (await call('PUT', '/api/me/blocks/poster-p', Q)).json.blocked.length === 1);
  check('not yourself, nor nobody', (await call('PUT', '/api/me/blocks/buyer-q', Q)).status === 400 && (await call('PUT', '/api/me/blocks/nobody', Q)).status === 404);
  check('the other is not told', (await call('GET', '/api/me', P)).json.user.blocked.length === 0);
  check('no more orders from them', (await call('POST', '/api/requests', Q, { copy_id: two })).status === 403);
  await call('POST', '/api/me/terms', P, { version: TERMS });
  const mine = (await call('POST', '/api/copies', Q, { book_id: 'hkpl-2025:1', price: 0 })).json.copy.id;
  check('nor by them', (await call('POST', '/api/requests', P, { copy_id: mine })).status === 403);
  const say = (tok) => call('POST', '/api/requests/' + order + '/messages', tok, { body: '喂' });
  check('an order under way can still be talked about', (await say(P)).status === 200);
  await call('POST', '/api/requests/' + order + '/received', Q);
  check('but not once it is over', (await say(P)).status === 403 && (await say(Q)).status === 403);

  const tell = (tok, body) => call('POST', '/api/reports', tok, body);
  check('reporting needs a sign-in', (await tell(null, { kind: 'copy', id: two, reason: 'abuse' })).status === 401);
  check('a reason and a kind', (await tell(Q, { kind: 'copy', id: two, reason: 'x' })).status === 400 && (await tell(Q, { kind: 'x', id: two, reason: 'abuse' })).status === 400);
  check('not your own', (await tell(P, { kind: 'copy', id: two, reason: 'abuse' })).status === 400);
  check('nor something that is not there', (await tell(Q, { kind: 'copy', id: 'none', reason: 'abuse' })).status === 404);
  check("nor someone else's order", (await tell(A, { kind: 'request', id: order, reason: 'abuse' })).status === 404);
  r = await tell(Q, { kind: 'copy', id: two, reason: 'abuse', note: '不雅' });
  check('a listing is reported once', r.status === 200 && !r.json.existing && (await tell(Q, { kind: 'copy', id: two, reason: 'scam' })).json.existing === true, r);
  check('so is an order, and a person', (await tell(Q, { kind: 'request', id: order, reason: 'scam' })).status === 200 && (await tell(A, { kind: 'user', id: 'poster-p', reason: 'other' })).status === 200);
  check('nothing is hidden by a report', db.prepare('SELECT status FROM copies WHERE id = ?').get(two).status === 'available');

  check('members do not see reports', (await call('GET', '/api/admin/reports', Q)).status === 403 && (await call('POST', '/api/admin/reports/x', Q)).status === 403);
  r = await call('GET', '/api/admin/reports', K);
  const first = r.json.reports[0];
  check('an admin sees what, whose and why', r.json.reports.length === 3 && first.copy_note === '壞話' && first.about_uid === 'poster-p' && first.note === '不雅' &&
    first.title && first.reporters === 2 && r.json.reports[1].title, r.json);
  check('and how many wait', (await call('GET', '/api/me', K)).json.user.reports === 3);
  r = await call('POST', '/api/admin/reports/' + first.id, K);
  check('closing one takes it off the list', r.status === 200 && (await call('GET', '/api/admin/reports', K)).json.reports.length === 2, r);
  r = await call('DELETE', '/api/me/blocks/poster-p', Q);
  check('unblocking lets them trade again', r.json.blocked.length === 0 && (await call('POST', '/api/requests', Q, { copy_id: two })).status === 200, r);
  env.OPEN_SIGNUP = '';
}

/* ------------------------------------------------ deleting an account */
{
  const sql = fs.readFileSync(path.join(root, 'tools', 'd1', 'marketplace.sql'), 'utf8');
  env.OPEN_SIGNUP = '1';
  const V = await token('leaver-v', 'vera@example.com');
  const W = await token('stayer-w', 'w@example.com');
  const status = (id) => db.prepare('SELECT status FROM copies WHERE id = ?').get(id)?.status;
  const profile = { phone: '93456780', sf_point: SF[0].code };
  await call('PATCH', '/api/me', V, { ...profile, name: '維拉書友', bio: '維拉的簡介', payout_fps: '93456780', payout_name: 'VERA WONG' });
  await call('PATCH', '/api/me', W, { ...profile, phone: '92345678' });
  const username = (await call('GET', '/api/me', V)).json.user.username;
  await call('PUT', '/api/me/avatar', V, { image: '/9j/' + 'A'.repeat(200) });
  await call('PUT', '/api/me/shelf/' + encodeURIComponent('hkpl-2025:1'), V, {});
  const spare = (await call('POST', '/api/me/invites', V)).json.invites[0].code;
  const added = (await call('POST', '/api/books', V, { title: '維拉加的書', authors: '某人' })).json.book.id;
  const list = async (tok, note) => (await call('POST', '/api/copies', tok, { book_id: 'hkpl-2025:1', price: 0, note: note || '維拉的備註' })).json.copy.id;
  const sold = await list(V);
  const order = (await call('POST', '/api/requests', W, { copy_id: sold, message: '你好' })).json.request.id;
  await call('POST', '/api/requests/' + order + '/messages', V, { body: '維拉的訊息' });

  let firebase = { error: { message: 'CREDENTIAL_TOO_OLD_LOGIN_AGAIN' } };
  const asked = [];
  const keysOnly = env.__authOpts.fetch;
  env.__authOpts.fetch = async (url, init) => {
    if (!String(url).startsWith('https://identitytoolkit.googleapis.com/v1/accounts:delete')) return keysOnly(url, init);
    asked.push(JSON.parse(init.body).idToken);
    return new Response(JSON.stringify(firebase), { status: firebase.error ? 400 : 200 });
  };
  const gone = (tok) => call('DELETE', '/api/me', tok);

  check('deleting needs a sign-in', (await gone()).status === 401);
  check('without the key it says so', (await gone(await token('no-key', 'nokey@example.com'))).status === 503);
  env.FIREBASE_API_KEY = 'web-key';
  let r = await gone(V);
  check('not with an order open', r.status === 409 && /open orders/.test(r.json.error), r);
  await call('POST', '/api/requests/' + order + '/posted', V);
  check('nor with a book on its way, for either side', (await gone(V)).status === 409 && (await gone(W)).status === 409);
  await call('POST', '/api/requests/' + order + '/received', W);

  db.exec("INSERT INTO mcp_grants (id, uid, client_id, name, host, scope, redirect_uri, challenge, code_hash, created_at, renewed_at) VALUES ('g-v', 'leaver-v', 'c', 'Claude', '', 'shelf', '', '', 'h', '2026', '2026')");
  const paid = db.prepare("INSERT INTO payments (id, request_id, buyer_uid, seller_uid, amount, status, created_at, updated_at) VALUES ('pay-v', ?, 'stayer-w', 'leaver-v', 50, 'payout_due', '2026', '2026')");
  paid.run(order);
  check('nor while money is owed', (await gone(V)).status === 409);
  db.exec("UPDATE payments SET status = 'pending' WHERE id = 'pay-v'");
  check('nor while an FPS code could still be paid', (await gone(V)).status === 409);
  db.exec("UPDATE payments SET status = 'paid_out' WHERE id = 'pay-v'");
  check('nothing was asked of Firebase for those', asked.length === 0);

  await call('PUT', '/api/me/blocks/seller-a', V);
  await call('PUT', '/api/me/blocks/leaver-v', A);
  await call('POST', '/api/reports', V, { kind: 'user', id: 'seller-a', reason: 'other', note: '維拉的備註' });

  const unsold = await list(V);
  r = await gone(V);
  check('an old sign-in is told to sign in again, and nothing is lost', r.status === 403 && /sign in again/.test(r.json.error) &&
    status(unsold) === 'available' && (await call('GET', '/api/me', V)).json.user.bio === '維拉的簡介', r);
  firebase = { error: { message: 'BACKEND_ERROR' } };
  check('a Firebase failure loses nothing', (await gone(V)).status === 502 && status(unsold) === 'available');

  // Someone orders while Firebase is deleting the sign-in.
  const other = await list(W, '另一本');
  firebase = {};
  const meanwhile = env.__authOpts.fetch;
  let late;
  env.__authOpts.fetch = async (url, init) => {
    if (/accounts:delete/.test(url)) late = [await call('POST', '/api/requests', W, { copy_id: unsold }), await call('POST', '/api/requests', V, { copy_id: other })];
    return meanwhile(url, init);
  };
  r = await gone(V);
  env.__authOpts.fetch = meanwhile;
  check('then it is deleted', r.status === 200 && r.json.ok === true && asked.at(-1) === V, r);
  check('an order placed meanwhile is cancelled', late.every((x) => x.status === 200 &&
    db.prepare('SELECT status FROM requests WHERE id = ?').get(x.json.request.id).status === 'cancelled') && status(other) === 'available', late);

  // Everything typed by or about them, wherever it was.
  const left = [];
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'books_fts%' AND name NOT LIKE 'sqlite_%'").all()) {
    const text = JSON.stringify(db.prepare('SELECT * FROM "' + name + '"').all());
    for (const word of ['vera@example.com', '維拉書友', '維拉的簡介', '維拉的備註', '維拉的訊息', 'VERA WONG', '93456780']) if (text.includes(word)) left.push(name + ': ' + word);
  }
  check('nothing personal is left in any table', left.length === 0, left);
  for (const t of ['shelves', 'payout_accounts', 'sf_points', 'avatars', 'usernames', 'blocks', 'accepted_terms', 'order_news', 'admin_seen', 'daily_mail', 'after_sale', 'sold_books', 'claim_news', 'mcp_grants']) {
    check('no row of theirs in ' + t, !db.prepare('SELECT 1 FROM ' + t + ' WHERE uid = ?').get('leaver-v'));
  }
  check('an unused invite goes too', !db.prepare('SELECT 1 FROM invites WHERE code = ?').get(spare));
  check('their page is gone, and the username stays taken', (await call('GET', '/api/users/' + username)).status === 404 &&
    (await call('GET', '/api/usernames/' + username)).json.available === false);
  r = await call('GET', '/api/book?id=' + encodeURIComponent(added));
  check('a book they added stays, without their name', r.status === 200 && r.json.doc.title === '維拉加的書' && !r.json.doc.contributor, r);
  r = await call('GET', '/api/requests/' + order, W);
  check('the other side keeps the order', r.status === 200 && r.json.request.seller.deleted === true && r.json.request.seller.name === '已刪除的書友' &&
    r.json.request.messages[0].body === '你好', r.json);
  check('a token still running does not bring it back', (await call('GET', '/api/me', V)).status === 401);
  r = await fetchCheck('vera@example.com');
  check('the address is no longer a member', r.status === 403, r);
  db.exec(sql);
  check('and the next deploy gives them no username', !db.prepare("SELECT 1 FROM usernames WHERE uid = 'leaver-v'").get());

  firebase = { error: { message: 'USER_NOT_FOUND' } };
  check('a second try after the sign-in went still finishes', (await gone(W)).status === 200);
  check('an admin is refused', (await gone(K)).status === 409);
  const S = await token('bad-s', 's@example.com');
  await call('GET', '/api/me', S);
  db.exec("UPDATE users SET status = 'suspended' WHERE uid = 'bad-s'");
  check('and so is a suspended member', (await gone(S)).status === 403);
  env.__authOpts.fetch = keysOnly;

  async function fetchCheck(email) {
    env.OPEN_SIGNUP = '';
    const res = await worker.fetch(new Request('https://api.test/api/signin-check', {
      method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.77' }, body: JSON.stringify({ email }),
    }), env, { waitUntil: () => {} });
    env.OPEN_SIGNUP = '1';
    return { status: res.status, json: await res.json() };
  }
  env.OPEN_SIGNUP = '';
}

/* ---- offensive words */
{
  const { offensive, offensiveUsername } = await import('./words.js');
  for (const bad of ['仆街', '你 個 仆 街', 'You are a FUCKING thief', 'ｆｕｃｋ', 'b1tch', 'fu\u200bck off', '操你媽']) check('refused: ' + bad, offensive(bad));
  for (const good of ['曹操你看過嗎', '體操你喜歡嗎', '一個人死，全家都傷心', 'Scunthorpe', 'Moby-Dick 2nd ed.', '95% new, HK$45', '內頁有筆記', 'a chink in the binding', '', null]) {
    check('allowed: ' + good, !offensive(good));
  }
  check('usernames have no spaces', offensiveUsername('mrfuckface') && offensiveUsername('n1gger9') && !offensiveUsername('scunthorpe') && !offensiveUsername('reader45'));

  env.OPEN_SIGNUP = '1';
  const P = await token('polite-p', 'p@example.com');
  await call('GET', '/api/me', P);
  await call('POST', '/api/me/terms', P, { version: (await call('GET', '/api/me', P)).json.user.terms_due });
  let r = await call('PATCH', '/api/me', P, { bio: '你個仆街' });
  check('a profile is refused', r.status === 400 && /offensive/.test(r.json.error), r);
  check('and a username', (await call('POST', '/api/me/username', P, { username: 'fuckface99' })).status === 400);
  const id = db.prepare('SELECT id FROM books LIMIT 1').get().id;
  check('and the note on a copy', (await call('POST', '/api/copies', P, { book_id: id, price: 0, note: 'fuck you' })).status === 400);
  db.exec("UPDATE users SET bio = '仆街' WHERE uid = 'polite-p'");
  check('old words do not stop another change', (await call('PATCH', '/api/me', P, { name: '有禮', bio: '仆街' })).status === 200);
  env.OPEN_SIGNUP = '';
}

/* ---- notifications to iPhones */
{
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const der = Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64');
  const sent = [];
  let answer = () => new Response(null, { status: 200 });
  const keep = { fetch: env.__pushFetch };
  env.__pushFetch = async (url, init) => { sent.push({ url, headers: init.headers, body: JSON.parse(init.body) }); return answer(url); };
  const later = [];
  const as = async (method, path, tok, body) => {
    const res = await worker.fetch(new Request('https://api.test' + path, {
      method, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
    }), env, { waitUntil: (p) => later.push(p) });
    await Promise.all(later.splice(0));
    return { status: res.status, json: await res.json() };
  };
  env.OPEN_SIGNUP = '1';
  const people = {};
  for (const n of ['seller', 'buyer']) {
    const t = people[n] = await token('push-' + n, 'push-' + n + '@example.com');
    const due = (await as('GET', '/api/me', t)).json.user.terms_due;
    await as('POST', '/api/me/terms', t, { version: due });
    await as('PATCH', '/api/me', t, { name: n === 'seller' ? '賣方' : '買方', phone: n === 'seller' ? '91110001' : '91110002', sf_point: SF[0][0] || SF[0].code });
  }
  const { seller, buyer } = people;
  const hex = (c) => c.repeat(64);
  check('a made-up token is refused', (await as('POST', '/api/me/devices', seller, { token: 'xyz' })).status === 400);
  check('a phone is kept', (await as('POST', '/api/me/devices', seller, { token: hex('A') })).status === 200);
  await as('POST', '/api/me/devices', buyer, { token: hex('b') });

  const copy = (await as('POST', '/api/copies', seller, { book_id: 'hkpl-2025:1', price: 0 })).json.copy.id;
  const first = await as('POST', '/api/requests', buyer, { copy_id: copy });
  check('nothing is sent before the keys are there', first.status === 200 && !sent.length, first);
  Object.assign(env, { APNS_KEY: '-----BEGIN PRIVATE KEY-----\n' + der + '\n-----END PRIVATE KEY-----\n', APNS_KEY_ID: 'KEY1234567', APNS_TEAM_ID: 'TEAM123456' });
  await as('POST', '/api/requests/' + first.json.request.id + '/cancel', buyer);
  check('the seller hears of a cancelled order', sent.length === 1 && sent[0].url.endsWith(hex('a')) && sent[0].body.aps.alert.title === '交易已取消', sent);

  sent.length = 0;
  const id = (await as('POST', '/api/requests', buyer, { copy_id: copy })).json.request.id;
  check('and of a new one, with the book and where to go', sent.length === 1 && sent[0].body.aps.alert.body.includes('香港文學史') &&
    sent[0].body.path === '/#/request/' + id && sent[0].headers['apns-topic'] === 'store.justbooks.app', sent);
  const [h, p, sig] = sent[0].headers.authorization.replace('bearer ', '').split('.');
  check('signed the way Apple checks', JSON.parse(Buffer.from(h, 'base64url')).kid === 'KEY1234567' && JSON.parse(Buffer.from(p, 'base64url')).iss === 'TEAM123456' &&
    await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pair.publicKey, Buffer.from(sig, 'base64url'), Buffer.from(h + '.' + p)));

  sent.length = 0;
  await as('POST', '/api/requests/' + id + '/messages', seller, { body: '秘密內容' });
  check('a message is announced without its words', sent.length === 1 && sent[0].url.endsWith(hex('b')) && sent[0].body.aps.alert.title === '賣方 傳來訊息' &&
    !JSON.stringify(sent).includes('秘密內容'), sent);
  sent.length = 0;
  await as('POST', '/api/requests/' + id + '/posted', seller);
  await as('POST', '/api/requests/' + id + '/received', buyer);
  check('then sent, then received', sent.map((s) => s.body.aps.alert.title).join() === '書已寄出,對方已收到書', sent);

  answer = () => { throw new Error('no network'); };
  check('Apple being away fails nothing', (await as('POST', '/api/requests/' + id + '/messages', seller, { body: '喂' })).status === 200);
  answer = () => new Response('{"reason":"Unregistered"}', { status: 410 });
  await as('POST', '/api/requests/' + id + '/messages', seller, { body: '喂' });
  check('a phone without the app is forgotten', !db.prepare('SELECT 1 FROM devices WHERE token = ?').get(hex('b')));

  await as('POST', '/api/me/devices', buyer, { token: hex('a') });
  check('a phone follows who signs in on it', db.prepare('SELECT uid FROM devices WHERE token = ?').get(hex('a')).uid === 'push-buyer');
  await as('DELETE', '/api/me/devices', seller, { token: hex('a') });
  check('only its owner can remove it', !!db.prepare('SELECT 1 FROM devices').get());
  await as('DELETE', '/api/me/devices', buyer, { token: hex('a') });
  check('and does', !db.prepare('SELECT 1 FROM devices').get());
  for (const k of ['APNS_KEY', 'APNS_KEY_ID', 'APNS_TEAM_ID']) delete env[k];
  env.__pushFetch = keep.fetch;
  env.OPEN_SIGNUP = '';
}

/* ---- the dot: an order's status changed, until it is opened */
{
  env.OPEN_SIGNUP = '1';
  const S = await token('news-seller', 'news-seller@example.com');
  const Y = await token('news-buyer', 'news-buyer@example.com');
  for (const [t, phone] of [[S, '91110003'], [Y, '91110004']]) {
    await call('POST', '/api/me/terms', t, { version: TERMS });
    await call('PATCH', '/api/me', t, { phone, sf_point: SF[0].code });
  }
  await call('PATCH', '/api/me', S, { payout_fps: '91110003', payout_name: 'NEWS SELLER' });
  const has = async (t) => (await call('GET', '/api/me/news', t)).json.orders;
  const both = async () => (await has(S)) + '/' + (await has(Y)); // seller/buyer
  const list = async (price) => (await call('POST', '/api/copies', S, { book_id: 'hkpl-2025:1', price })).json.copy.id;
  const buy = async (copy) => (await call('POST', '/api/requests', Y, { copy_id: copy })).json.request.id;
  const act = (t, id, what) => call('POST', '/api/requests/' + id + '/' + what, t);
  const open = (t, id) => call('GET', '/api/requests/' + id, t);

  check('the dot needs a sign-in', (await call('GET', '/api/me/news')).status === 401);
  const id = await buy(await list(0));
  check('a new order is news to the seller, not to who placed it', await both() === '1/0', await both());
  r = await call('GET', '/api/requests', S);
  check('the list says which order', r.json.requests[0].id === id && r.json.requests[0].news === true &&
    (await call('GET', '/api/requests', Y)).json.requests[0].news === false, r.json);
  check('asking for the list does not clear it', await both() === '1/0');
  await open(Y, id);
  check('nor does the other side opening the order', await both() === '1/0');
  await open(S, id);
  check('opening it does', await both() === '0/0');
  await call('POST', '/api/requests/' + id + '/messages', Y, { body: '你好' });
  check('a message is not a change of status', await both() === '0/0');
  await act(S, id, 'posted');
  check('posted: the buyer', await both() === '0/1');
  await act(S, id, 'posted');
  await act(Y, id, 'received');
  check('received: the seller; and acting on an order is seeing it', await both() === '1/0', await both());
  check('a sold book that was not on the shelf asks nothing', !(await open(S, id)).json.request.sold);

  // A sold book that is on the seller's shelf.
  const has1 = async (t) => 'hkpl-2025:1' in (await call('GET', '/api/me/shelf', t)).json.items;
  const put = (t) => call('PUT', '/api/me/shelf/' + encodeURIComponent('hkpl-2025:1'), t, {});
  const sell = async () => {
    const order = await buy(await list(0));
    await act(Y, order, 'received');
    return order;
  };
  const says = async (order, t = S) => (await call('GET', '/api/requests', t)).json.requests.find((x) => x.id === order).sold + '/' +
    (await open(t, order)).json.request.sold;
  const answer = (order, choice, t = S) => call('POST', '/api/requests/' + order + '/sold', t, { choice });
  const chosen = async () => (await call('GET', '/api/me', S)).json.user.after_sale;
  await put(S);
  const s1 = await sell();
  check('the first sale asks the seller, and only them', await says(s1) === 'ask/ask' && await says(s1, Y) === 'null/undefined' && await has1(S), await says(s1));
  check('only the seller answers, with one of the two', (await answer(s1, 'remove', Y)).status === 403 && (await answer(s1, 'x')).status === 400 && await chosen() === '');
  r = await answer(s1, 'keep');
  check('keep: it stays', r.json.sold === 'keep' && await has1(S) && await chosen() === 'keep' && await says(s1) === 'keep/keep', r);
  r = await answer(s1, 'remove');
  check('answered once', r.json.sold === 'keep' && await has1(S) && await chosen() === 'keep', r);
  const s2 = await sell();
  check('the next sale keeps it without asking', await says(s2) === 'keep/keep' && await has1(S), await says(s2));
  r = await call('PATCH', '/api/me', S, { after_sale: '' });
  check('back to asking', r.json.user.after_sale === '' && (await call('PATCH', '/api/me', S, { after_sale: 'x' })).status === 400, r);
  const s3 = await sell();
  await open(S, s3);
  r = await answer(s3, 'remove');
  check('remove: it leaves the seller\'s shelf, not the buyer\'s', r.json.sold === 'remove' && r.json.ids.includes('hkpl-2025:1') && !(await has1(S)) && await has1(Y) && await chosen() === 'remove', r);
  await put(S);
  const s4 = await sell();
  check('the next sale removes it, and says so', await says(s4) === 'remove/remove' && !(await has1(S)) && await has1(Y), await says(s4));
  await call('PATCH', '/api/me', S, { after_sale: '' });
  await put(S);
  const s5 = await sell();
  await call('DELETE', '/api/me/shelf/' + encodeURIComponent('hkpl-2025:1'), S);
  check('one they took off themselves is not asked about', await says(s5) === 'null/undefined', await says(s5));

  // The column takes any text: one that is neither is as good as none.
  const odd = (choice) => db.prepare("INSERT OR REPLACE INTO after_sale VALUES ('news-seller', ?, '2026')").run(choice);
  const stored = () => (db.prepare("SELECT choice FROM after_sale WHERE uid = 'news-seller'").get() || {}).choice;
  const statusOf = (order) => db.prepare('SELECT status FROM requests WHERE id = ?').get(order).status;
  odd('later');
  const s6 = await sell();
  check('an unknown choice, not on the shelf: received, and nothing asked', statusOf(s6) === 'received' && await says(s6) === 'null/undefined' &&
    await chosen() === '' && stored() === 'later', [statusOf(s6), await says(s6), stored()]);
  await put(S);
  const s7 = await sell();
  check('on the shelf: received, asked, and nothing lost', statusOf(s7) === 'received' && await says(s7) === 'ask/ask' && await has1(S) &&
    await chosen() === '' && stored() === 'later', [statusOf(s7), await says(s7), stored()]);
  r = await answer(s7, 'keep');
  check('and the answer takes its place', r.json.sold === 'keep' && stored() === 'keep' && await has1(S), r);
  await call('PATCH', '/api/me', S, { after_sale: '' });
  await call('DELETE', '/api/me/shelf/' + encodeURIComponent('hkpl-2025:1'), S);
  await open(S, s6);
  await open(S, s7);

  // A copy that is said to stay on sale, with and without something to edit.
  const second = await list(0);
  const kept = () => db.prepare('SELECT status, price, note FROM copies WHERE id = ?').get(second);
  const logged = () => { const x = db.prepare("SELECT before, after FROM revisions WHERE action = 'copy.update' AND target = ? ORDER BY seq DESC").get('copy:' + second); return x && x.before + x.after; };
  r = await call('PATCH', '/api/copies/' + second, S, { status: 'available', note: '有書衣' });
  check('edited and kept on sale', r.status === 200 && r.json.copy.status === 'available' && r.json.copy.note === '有書衣' && kept().note === '有書衣' &&
    kept().status === 'available' && logged() === '{"note":"","status":"available"}{"note":"有書衣","status":"available"}', [r, kept(), logged()]);
  r = await call('PATCH', '/api/copies/' + second, S, { status: 'available' });
  check('nothing but kept on sale', r.status === 200 && r.json.copy.status === 'available' && kept().status === 'available' &&
    logged() === '{"status":"available"}{"status":"available"}', [r, logged()]);
  r = await call('PATCH', '/api/copies/' + second, S, { status: 'availble', note: 'x' });
  check('a status that is neither changes nothing', r.status === 400 && kept().note === '有書衣' && kept().status === 'available', r);
  const cancelled = await buy(second);
  await open(S, cancelled);
  await act(Y, cancelled, 'cancel');
  check('cancelled by the buyer: the seller', await both() === '1/0');
  await open(S, cancelled);
  const gone = await buy(second);
  await open(S, gone);
  await call('PATCH', '/api/copies/' + second, S, { status: 'gone' });
  check('the book is gone: the buyer', await both() === '0/1', await both());
  await open(Y, gone);

  // Paid for here.
  Object.assign(env, { AIRWALLEX_CLIENT_ID: 'cid', AIRWALLEX_API_KEY: 'key', AIRWALLEX_WEBHOOK_SECRET: 'whsec', AIRWALLEX_BASE: 'https://aw.test' });
  const priced = await list(50);
  const unpaid = await buy(priced);
  check('an order waiting for payment is not news yet', await both() === '0/0');
  await act(Y, unpaid, 'cancel');
  check('nor is cancelling it', await both() === '0/0');
  const lapsed = await buy(priced);
  db.prepare("UPDATE requests SET updated_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(lapsed);
  const bought = db.prepare('SELECT book_id FROM copies WHERE id = ?').get(priced).book_id;
  await call('GET', '/api/copies?book=' + encodeURIComponent(bought));
  await call('GET', '/api/book?id=' + encodeURIComponent(bought));
  check('lapsed unpaid: the buyer', db.prepare('SELECT status FROM requests WHERE id = ?').get(lapsed).status === 'cancelled' && await both() === '0/1', await both());
  await open(Y, lapsed);
  const paid = await buy(priced);
  await call('POST', '/api/requests/' + paid + '/pay', Y);
  const row = () => db.prepare('SELECT * FROM payments WHERE request_id = ?').get(paid);
  aw.intents[row().intent_id].status = 'SUCCEEDED';
  await call('GET', '/api/requests/' + paid + '/pay', Y);
  check('paid: the seller', row().status === 'paid' && await both() === '1/0', await both());
  await open(S, paid);
  await act(S, paid, 'posted');
  await act(Y, paid, 'received');
  await open(S, paid);
  check('all seen', await both() === '0/0', await both());
  r = await call('POST', '/api/admin/payouts/' + row().id, K, { done: 'paid_out', ref: 'x' });
  check('the money sent on: the seller', r.status === 200 && await both() === '1/0', r);

  // The order itself did not change, so by date alone it could be far down.
  db.prepare("UPDATE requests SET updated_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(paid);
  r = (await call('GET', '/api/requests', S)).json;
  check('it comes first in the list, which says what happened', r.requests[0].id === paid && r.requests[0].payment === 'paid_out' &&
    r.requests.slice(1).every((q) => !q.news), r.requests);
  const seen = (tok, ids, until) => call('POST', '/api/requests/seen', tok, { ids, until });
  check('seeing it needs a sign-in', (await seen(null, [paid], r.until)).status === 401);
  await seen(Y, [paid], r.until);
  await seen(S, [id], r.until);
  await seen(S, [paid], '2026-01-01T00:00:00.000Z');
  check('someone else seeing it, another order or an older list leave it', await both() === '1/0', await both());
  check('shown in the list: the count goes', (await seen(S, [paid], r.until)).json.orders === 0 && await both() === '0/0', await both());

  db.exec("UPDATE payments SET status = 'payout_due' WHERE id = '" + row().id + "'");
  env.ADMIN_UIDS += ',news-seller';
  await call('POST', '/api/admin/payouts/' + row().id, S, { done: 'paid_out', ref: 'x' });
  check('an admin who pays themselves is not told', row().status === 'paid_out' && await both() === '0/0', await both());
  env.ADMIN_UIDS = env.ADMIN_UIDS.replace(',news-seller', '');

  // The money moves on too, whatever the choice says.
  for (const [choice, shelved, says1] of [['later', false, 'null/undefined'], ['later', true, 'ask/ask'], ['keep', true, 'keep/keep'], ['remove', true, 'remove/remove']]) {
    odd(choice);
    if (shelved) await put(S);
    const order = await buy(await list(50));
    await call('POST', '/api/requests/' + order + '/pay', Y);
    const payment = () => db.prepare('SELECT * FROM payments WHERE request_id = ?').get(order);
    aw.intents[payment().intent_id].status = 'SUCCEEDED';
    await call('GET', '/api/requests/' + order + '/pay', Y);
    const before = payment().status;
    await act(S, order, 'posted');
    r = await act(Y, order, 'received');
    check('received with the choice ' + choice + (shelved ? '' : ', not on the shelf') + ': the seller is owed', r.status === 200 && before === 'paid' &&
      statusOf(order) === 'received' && payment().status === 'payout_due' && await says(order) === says1 && stored() === choice &&
      await has1(S) === (shelved && choice !== 'remove'), [r, before, payment().status, await says(order)]);
  }
  env.OPEN_SIGNUP = '';
}

/* ------------------------------------------------ publishers' own admins */
{
  env.OPEN_SIGNUP = '1';
  db.exec(fs.readFileSync(path.join(root, 'tools', 'd1', 'publishers.sql'), 'utf8'));
  let n = 9000;
  const book = (publisher) => db.prepare("INSERT INTO books (rowid, id, dataset, title, title_display, zh_first, authors, publisher, year, isbn, language) VALUES (?, ?, 'hkpl-2025', '書', '書', 0, '', ?, 2025, '', 'zh')").run(++n, 'hkpl-2025:' + n, publisher);
  const listed = (name, main, total) => db.prepare('INSERT INTO publishers (name, slug, main, total) VALUES (?, ?, ?, ?)').run(name, name.replace(/ /g, '-'), main, total);
  for (const p of ['山火出版社', '山火出版', '別家出版社', '新來 書房']) book(p);
  listed('山火出版社', '山火出版社', 2);
  listed('山火出版', '山火出版社', 2);
  listed('別家出版社', '別家出版社', 1);
  const P = await token('pub-p', 'p@shanfo.example');
  const Q = await token('pub-q', 'q@example.com');
  const q = (name) => '/api/publisher?name=' + encodeURIComponent(name);
  const edit = (tok, change) => call('PATCH', '/api/publisher', tok, { publisher: '山火出版社', ...change });
  const page = async (name) => {
    const real = globalThis.fetch;
    globalThis.fetch = async () => new Response(fs.readFileSync(path.join(root, 'site', 'index.html'), 'utf8'));
    try {
      const res = await worker.fetch(new Request('https://justbooks.store/publisher/' + encodeURIComponent(name) + '/'), env, {});
      return { status: res.status, to: res.headers.get('location'), cache: res.headers.get('cache-control'), html: await res.text() };
    } finally { globalThis.fetch = real; }
  };
  const at = (name) => 'https://justbooks.store/publisher/' + encodeURIComponent(name) + '/';

  check('claiming needs a sign-in', (await call('POST', '/api/publisher/claim', null, { publisher: '山火出版社', note: '我' })).status === 401);
  check('and a word on who they are', (await call('POST', '/api/publisher/claim', P, { publisher: '山火出版社', note: ' ' })).status === 400);
  check('and a publisher that exists', (await call('POST', '/api/publisher/claim', P, { publisher: '沒有這家', note: '我' })).status === 404);
  let r = await call('POST', '/api/publisher/claim', P, { publisher: '山火出版', note: '我是編輯' });
  check('a claim waits, by any spelling', r.status === 200 && r.json.claim === 'open' && r.json.can_edit === false && r.json.publisher === '山火出版社', r);
  await call('POST', '/api/publisher/claim', P, { publisher: '山火出版社', note: '再按一次' });
  check('asking twice is one claim', db.prepare('SELECT COUNT(*) AS n FROM publisher_claims').get().n === 1);
  check('nothing can be changed before approval', (await edit(P, { name: '山火' })).status === 403 && (await edit(Q, { name: '山火' })).status === 403);
  check('members cannot see or decide claims', (await call('GET', '/api/admin/claims', P)).status === 403 &&
    (await call('POST', '/api/admin/claims/' + db.prepare('SELECT id FROM publisher_claims').get().id, P, { status: 'approved' })).status === 403);

  await call('POST', '/api/publisher/claim', Q, { publisher: '山火出版社', note: '我也是' });
  r = await call('GET', '/api/admin/claims', K);
  const claim = r.json.claims[0];
  check('an admin sees who asks', claim.email === 'p@shanfo.example' && claim.note === '我是編輯' && claim.page.name === '山火出版社' &&
    (await call('GET', '/api/me', K)).json.user.claims === 2 && (await call('GET', '/api/me', P)).json.user.claims === undefined, r);
  r = await call('POST', '/api/admin/claims/' + claim.id, K, { status: 'approved' });
  check('and approves', r.status === 200 && r.json.claims.find((c) => c.id === claim.id).status === 'approved' && (await call('GET', q('山火出版社'), P)).json.can_edit === true, r);
  const forQ = (await call('GET', q('山火出版'), Q)).json;
  check('which leaves the others waiting', r.json.claims.length === 2 && forQ.claim === 'open' && forQ.claimed === true && forQ.can_edit === false, forQ);
  const second = r.json.claims.find((c) => c.uid === 'pub-q').id;
  await call('DELETE', '/api/publisher/claim', Q, { publisher: '山火出版社' });
  r = await call('POST', '/api/publisher/claim', Q, { publisher: '山火出版', note: '再試' });
  check('a page with an admin can still be asked for', r.status === 200 && r.json.claim === 'open' && !r.json.can_edit, r);
  const again = db.prepare("SELECT id FROM publisher_claims WHERE uid = 'pub-q' AND status = 'open'").get().id;
  r = await call('POST', '/api/admin/claims/' + again, K, { status: 'approved' });
  check('and have a second admin', again !== second && r.status === 200 && r.json.claims.filter((c) => c.status === 'approved').length === 2, r);
  check('each can edit it', (await edit(P, { description: '甲' })).status === 200 && (await edit(Q, { contacts: { email: 'q@shanfo.example' } })).status === 200);
  r = await call('GET', q('山火出版社'), P);
  check('and keeps what the other set', r.json.description === '甲' && r.json.contacts.email === 'q@shanfo.example', r);
  check('and reach its books', (await call('GET', '/api/publisher/books?name=' + encodeURIComponent('山火出版社'), Q)).status === 200);
  await edit(Q, { description: '', contacts: { email: '' } });
  await call('POST', '/api/admin/claims/' + again, K, { status: 'ended' });
  check('one can go and the other stays', (await edit(Q, { description: '乙' })).status === 403 && (await edit(P, { description: '' })).status === 200 &&
    (await call('GET', q('山火出版社'), Q)).json.claimed === true);
  check('once', (await call('POST', '/api/admin/claims/' + claim.id, K, { status: 'refused' })).status === 409);
  check('it covers no other publisher', (await call('PATCH', '/api/publisher', P, { publisher: '別家出版社', description: '哈' })).status === 403);

  const logo = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(500)]).toString('base64');
  r = await edit(P, { name: ' 山火  文化 ', slug: '', description: '出版 <b>香港</b> 文學。\n始於 2001 年。', logo });
  check('name, description and logo', r.status === 200 && r.json.name === '山火 文化' && r.json.href === '/publisher/' + encodeURIComponent('山火-文化') + '/', r);
  let html = await page('山火-文化');
  check('are on the page at its new address', html.status === 200 && html.cache === 'no-cache' && html.html.includes('<h1>山火 文化</h1>') &&
    html.html.includes('出版 &lt;b&gt;香港&lt;/b&gt; 文學。') && html.html.includes('likerland.workers.dev' + r.json.logo) &&
    html.html.includes('data-publisher="山火出版社" data-claimed') && html.html.includes('<strong>2</strong>'), html.html.slice(0, 200));
  check('the books keep their recorded names as the filter', html.html.includes('/#/?publisher=' + encodeURIComponent('山火出版社|山火出版')));
  for (const old of ['山火出版社', '山火出版']) {
    const moved = await page(old);
    check(old + ' moves there', moved.status === 301 && moved.to === at('山火-文化'), moved.to);
  }
  const shot = await worker.fetch(new Request('https://api.test' + r.json.logo), env, {});
  check('the logo is served', shot.status === 200 && shot.headers.get('content-type') === 'image/jpeg' && (await shot.arrayBuffer()).byteLength === 504);
  check('there is no logo without an address', (await worker.fetch(new Request('https://api.test/api/publisher-logos/'), env, {})).status === 404);
  const list = (await call('GET', '/api/publishers?min=5')).json.publishers;
  db.exec("UPDATE publishers SET total = 9 WHERE main = '山火出版社'");
  check('the site build lists the chosen name', !list.length && JSON.stringify((await call('GET', '/api/publishers?min=5')).json.publishers) ===
    JSON.stringify([['山火 文化', 9, ['山火出版社', '山火出版'], '山火-文化']]));

  r = await edit(P, { name: '山火書房' });
  check('a new name leaves the address as it is', r.json.name === '山火書房' && r.json.slug === '山火-文化' && (await page('山火-文化')).html.includes('<h1>山火書房</h1>') &&
    (await page('山火書房')).to === at('山火-文化'), r);
  r = await edit(P, { slug: '' });
  check('what is left out stays', r.json.description.startsWith('出版') && !!r.json.logo, r);
  check('an earlier chosen name still leads there', (await page('山火-文化')).to === at('山火書房'));
  check('not the name of another publisher', (await edit(P, { name: '別家出版社' })).status === 409);
  check('nor of one not in the table yet', (await edit(P, { name: '新來 書房' })).status === 409);
  check('nor one another publisher chose before', (await call('PATCH', '/api/publisher', K, { publisher: '別家出版社', name: '山火 文化' })).status === 409);
  check('nor abuse, no name, or a picture that is none', (await edit(P, { description: '仆街' })).status === 400 &&
    (await edit(P, { name: '[s.n.]' })).status === 400 && (await edit(P, { name: '???' })).status === 400 &&
    (await edit(P, { logo: Buffer.from('<svg>').toString('base64') })).status === 400);

  r = await edit(P, { slug: ' Shan  Fo ' });
  html = await page('shan-fo');
  check('an address of its own', r.json.slug === 'shan-fo' && r.json.href === '/publisher/shan-fo/' && r.json.name === '山火書房' && html.status === 200 &&
    html.html.includes('<h1>山火書房</h1>') && html.html.includes('rel="canonical" href="' + at('shan-fo') + '"'), r);
  for (const old of ['山火書房', '山火-文化', '山火出版社', '山火出版']) check(old + ' moves to it', (await page(old)).to === at('shan-fo'));
  check('others link to it', (await page('別家出版社')).html.includes('<a href="/publisher/shan-fo/">山火書房</a>'));
  check('so does the site build', (await call('GET', '/api/publishers?min=5')).json.publishers[0][3] === 'shan-fo');
  check('and the account of its admin', (await call('GET', '/api/me/publishers', P)).json.publishers[0].href === '/publisher/shan-fo/');
  for (const bad of ['別家出版社', '新來-書房', '新來 書房']) check('not the address of another: ' + bad, (await edit(P, { slug: bad })).status === 409);
  const other = (change) => call('PATCH', '/api/publisher', K, { publisher: '別家出版社', ...change });
  check('nor one it has or had', (await other({ slug: 'Shan-Fo' })).status === 409 && (await other({ slug: '山火-文化' })).status === 409 && (await other({ name: 'Shan Fo' })).status === 409);
  check('whatever its capitals', (await page('Shan-Fo')).to === at('shan-fo') && (await other({ slug: 'SHAN-FO' })).status === 409);
  db.exec("UPDATE publisher_profiles SET slug = 'Shan-Fo' WHERE slug = 'shan-fo'");
  check('one chosen with capitals before is in small letters', (await page('shan-fo')).status === 200 && (await page('Shan-Fo')).to === at('shan-fo') && (await page('山火出版社')).to === at('shan-fo'));
  for (const bad of ['a/b', '../x', 'a?b', '-', 'a--b', '<b>', 'x'.repeat(81), '仆街']) check('nor ' + bad.slice(0, 9), (await edit(P, { slug: bad })).status === 400);
  db.exec("SAVEPOINT later");
  book('Shan-Fo');
  listed('Shan-Fo', 'Shan-Fo', 1);
  check('a name that comes in later does not take it over', (await page('shan-fo')).html.includes('<h1>山火書房</h1>'));
  db.exec("ROLLBACK TO later");
  db.exec("RELEASE later");

  check('no icons without contacts', !html.html.includes('scope-contacts'));
  r = await edit(P, { contacts: { website: 'shanfo.example', email: 'info@shanfo.example', whatsapp: '9123 4567', signal: 'https://signal.me/#eu/abc_-9', instagram: 'https://www.instagram.com/shan.fo/?hl=en', threads: '@shan.fo', facebook: '' } });
  check('contacts, tidied', r.status === 200 && JSON.stringify(r.json.contacts) === JSON.stringify({ website: 'https://shanfo.example/', email: 'info@shanfo.example', whatsapp: '+85291234567', signal: 'https://signal.me/#eu/abc_-9', instagram: 'shan.fo', threads: 'shan.fo' }), r);
  html = await page('shan-fo');
  const icons = [.../<div class="scope-contacts">([^]*?)<\/div>/.exec(html.html)[1].matchAll(/<a href="([^"]+)" title="([^"]+)"/g)].map((m) => m[2] + ' ' + m[1]);
  check('are icons on the page, but for the empty ones', icons.join('\n') === ['網站 https://shanfo.example/', '電郵 mailto:info@shanfo.example', 'WhatsApp https://wa.me/85291234567', 'Signal https://signal.me/#eu/abc_-9',
    'Instagram https://www.instagram.com/shan.fo/', 'Threads https://www.threads.com/@shan.fo'].join('\n'), icons);
  r = await edit(P, { contacts: { email: '', facebook: 'fb.com/shanfo' } });
  check('one can be changed or taken away', !('email' in r.json.contacts) && r.json.contacts.facebook === 'shanfo' && r.json.contacts.threads === 'shan.fo' && r.json.slug === 'shan-fo', r);
  r = await edit(P, { description: '新簡介', contacts: { signal: 'someone.01' } });
  check('a wrong one is refused, with the rest', r.status === 400 && /not a contact: signal/.test(r.json.error) && !(await page('shan-fo')).html.includes('新簡介'), r);
  check('an outsider changes neither', (await edit(Q, { slug: 'q' })).status === 403 && (await edit(Q, { contacts: { email: 'q@example.com' } })).status === 403);

  r = await edit(P, { name: '山火出版社', slug: '', logo: '' });
  check('back to the usual name, without a logo', r.json.name === '山火出版社' && r.json.logo === '' && (await page('山火出版社')).status === 200 &&
    (await page('山火書房')).to === at('山火出版社'), r);
  check('the shop\'s admin can edit any page', (await call('PATCH', '/api/publisher', K, { publisher: '別家出版社', description: '好書' })).status === 200);
  check('the edit is on record', JSON.parse(db.prepare("SELECT before FROM revisions WHERE action = 'publisher.update' ORDER BY seq DESC LIMIT 1").get().before).description === '');

  r = await call('GET', '/api/me/publishers', P);
  check('it is listed on their account', r.json.publishers.length === 1 && r.json.publishers[0].status === 'approved', r);
  await call('POST', '/api/admin/claims/' + claim.id, K, { status: 'ended' });
  check('which is not an answer to a request', (await call('GET', '/api/me/news', P)).json.pages.length === 0);
  check('a role that is ended is gone, and what they wrote stays', (await edit(P, { name: '山火' })).status === 403 && (await page('山火出版社')).html.includes('文學'));
  check('then it can be claimed again', (await call('POST', '/api/publisher/claim', P, { publisher: '山火出版社', note: '再申請' })).json.claim === 'open');
  r = await call('DELETE', '/api/publisher/claim', P, { publisher: '山火出版社' });
  check('a claim can be taken back', r.json.claim === '' && (await call('GET', '/api/me/publishers', P)).json.publishers.length === 0, r);
  env.OPEN_SIGNUP = '';
}

/* ------------------------------------------------ authors' own admins */
{
  env.OPEN_SIGNUP = '1';
  db.exec(fs.readFileSync(path.join(root, 'tools', 'd1', 'authors.sql'), 'utf8'));
  let n = 9500;
  const book = (authors, title = '書' + n) => {
    db.prepare("INSERT INTO books (rowid, id, dataset, title, title_display, zh_first, authors, publisher, year, isbn, language) VALUES (?, ?, 'hkpl-2025', ?, ?, 0, ?, '', 2025, '', 'zh')").run(++n, 'hkpl-2025:' + n, title, title, authors);
    db.prepare('INSERT INTO books_fts (rowid, search) VALUES (?, ?)').run(n, Tokenize.indexTokens(title + ' ' + authors).join(' '));
  };
  const listed = (name, main, total) => db.prepare('INSERT INTO authors (name, slug, main, total) VALUES (?, ?, ?, ?)').run(name, name.replace(/ /g, '-'), main, total);
  book('董啟璋, 謝曉虹', '合著');
  book('董啓璋');
  book('謝曉虹');
  book('韓麗珠');
  listed('董啟璋', '董啟璋', 6);
  listed('董啓璋', '董啟璋', 6);
  const X = await token('author-x', 'x@example.com');
  const Y = await token('author-y', 'y@example.com');
  const q = (name) => '/api/author?name=' + encodeURIComponent(name);
  const claim = (tok, author, note = '我是作者') => call('POST', '/api/author/claim', tok, { author, note });
  const decide = async (uid, to) => call('POST', '/api/admin/claims/' + db.prepare("SELECT id FROM author_claims WHERE uid = ? AND status IN ('open', 'approved')").get(uid).id, K, { status: to });
  const page = async (name) => {
    const real = globalThis.fetch;
    globalThis.fetch = async () => new Response(fs.readFileSync(path.join(root, 'site', 'index.html'), 'utf8'));
    try {
      const res = await worker.fetch(new Request('https://justbooks.store/author/' + encodeURIComponent(name) + '/'), env, {});
      return { status: res.status, to: res.headers.get('location'), cache: res.headers.get('cache-control'), html: await res.text() };
    } finally { globalThis.fetch = real; }
  };
  const at = (name) => 'https://justbooks.store/author/' + encodeURIComponent(name) + '/';

  let html = await page('董啟璋');
  check('an author\'s page has a place for the link', html.html.includes('<div id="page-admin" data-author="董啟璋"></div>') && html.cache === 'public, max-age=300', html.status);
  check('claiming an author needs a sign-in, a note and an author', (await claim(null, '董啟璋')).status === 401 &&
    (await claim(X, '董啟璋', '')).status === 400 && (await claim(X, '沒有這人')).status === 404);
  let r = await claim(X, '董啓璋');
  check('a claim on an author waits, by any spelling', r.json.claim === 'open' && r.json.author === '董啟璋' && !r.json.can_edit, r);
  await claim(Y, '董啟璋');
  const edit = (tok, change, author = '董啟璋') => call('PATCH', '/api/author', tok, { author, ...change });
  check('and changes nothing', (await edit(X, { name: '某' })).status === 403);
  r = await call('GET', '/api/admin/claims', K);
  check('an admin sees it, and what kind it is', r.json.claims.filter((c) => c.kind === 'author' && c.page.name === '董啟璋').length === 2 &&
    (await call('GET', '/api/me', K)).json.user.claims === r.json.claims.filter((c) => c.status === 'open').length, r);
  check('members cannot approve it', (await call('POST', '/api/admin/claims/' + r.json.claims[0].id, X, { status: 'approved' })).status === 403);
  const told = async (tok) => (await call('GET', '/api/me/news', tok)).json.pages;
  const box = [];
  env.EMAIL = { send: async (m) => { box.push(m); if (m.to === 'x@example.com') throw new Error('no'); } };
  check('a claim that waits is no news', (await told(X)).length === 0);
  r = await decide('author-x', 'approved');
  for (let i = 0; i < 50 && box.length < 2; i++) await new Promise((done) => setTimeout(done, 5));
  delete env.EMAIL;
  const mailTo = (who) => box.find((m) => m.to === who + '@example.com');
  check('both are emailed what became of it, though one email fails', box.length === 2 && mailTo('x').subject === '你管理「董啟璋」頁面的申請已獲批准' &&
    mailTo('x').text.includes(at('董啟璋')) && mailTo('x').from.email === 'staff@justbooks.store' && mailTo('y').subject === '你管理「董啟璋」頁面的申請未獲批准', box);
  const [answer] = await told(Y);
  check('and told on the site', answer.status === 'refused' && answer.name === '董啟璋' && (await told(X))[0].status === 'approved' && (await told(K)).length === 0, answer);
  await call('POST', '/api/me/claims/seen', X, { id: answer.id });
  check('nobody else can put it away', (await told(Y)).length === 1);
  r = await call('POST', '/api/me/claims/seen', Y, { id: answer.id });
  check('they can', r.status === 200 && r.json.pages.length === 0 && (await told(Y)).length === 0, r);
  check('or open the page', (await call('GET', q('董啟璋'), X)).json.told === true && (await told(X)).length === 0 && (await call('GET', q('董啟璋'), X)).json.told === false);
  r = await call('GET', '/api/admin/claims', K);
  check('approving one refuses the other', r.status === 200 && (await call('GET', q('董啟璋'), X)).json.can_edit === true &&
    (await call('GET', q('董啟璋'), Y)).json.claim === '' && (await claim(Y, '董啟璋')).status === 409, r);
  check('it covers no other author, nor a publisher of the name', (await edit(X, { description: '哈' }, '謝曉虹')).status === 403);

  const photo = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300)]).toString('base64');
  r = await edit(X, { name: 'Dung Kai-cheung', slug: '', description: '生於 <i>香港</i>。', logo: photo });
  check('name, photo and description', r.status === 200 && r.json.href === '/author/dung-kai-cheung/' && r.json.logo.startsWith('/api/author-photos/'), r);
  html = await page('dung-kai-cheung');
  check('are on the page, with the same books', html.status === 200 && html.cache === 'no-cache' && html.html.includes('<h1>Dung Kai-cheung</h1>') &&
    html.html.includes('生於 &lt;i&gt;香港&lt;/i&gt;。') && html.html.includes('page-face-author has-picture"><img src="https://') &&
    html.html.includes('<strong>2</strong>') && html.html.includes('data-author="董啟璋" data-claimed'), html.status);
  check('its search is for the recorded name', html.html.includes('/#/?q=' + encodeURIComponent('董啟璋')));
  for (const old of ['董啟璋', '董啓璋']) check(old + ' moves there', (await page(old)).to === at('dung-kai-cheung'));
  check('a co-author\'s page links to the chosen name', (await page('謝曉虹')).html.includes('<a href="/author/dung-kai-cheung/">Dung Kai-cheung</a>'));
  const shot = await worker.fetch(new Request('https://api.test' + r.json.logo), env, {});
  check('the photo is served', shot.status === 200 && shot.headers.get('content-type') === 'image/jpeg');
  check('the site build lists the chosen name', (await call('GET', '/api/authors?min=5')).json.authors.some(([name, total]) => name === 'Dung Kai-cheung' && total === 6));
  check('not the name of another author, in the table or not', (await edit(X, { name: '韓麗珠' })).status === 409);
  check('nor abuse', (await edit(X, { description: '仆街' })).status === 400);

  r = await edit(X, { name: '董啟章', slug: 'kai cheung', contacts: { website: 'http://kc.example/about', email: 'kc@example.com', instagram: '@kai.cheung', signal: '' } });
  html = await page('kai-cheung');
  check('an author has an address of their own and contacts', r.status === 200 && r.json.slug === 'kai-cheung' && r.json.href === '/author/kai-cheung/' && r.json.contacts.instagram === 'kai.cheung' &&
    html.status === 200 && html.html.includes('<h1>董啟章</h1>') && html.html.includes('rel="canonical" href="' + at('kai-cheung') + '"') &&
    html.html.includes('<a href="http://kc.example/about" title="網站" aria-label="網站" target="_blank"') && html.html.includes('href="mailto:kc@example.com"') && html.html.includes('href="https://www.instagram.com/kai.cheung/"') && !html.html.includes('title="Signal"'), r);
  for (const old of ['董啟璋', '董啓璋', '董啟章', 'dung-kai-cheung']) check(old + ' moves to it', (await page(old)).to === at('kai-cheung'));
  check('a co-author\'s page links to it', (await page('謝曉虹')).html.includes('<a href="/author/kai-cheung/">董啟章</a>'));
  check('so does the site build', (await call('GET', '/api/authors?min=5')).json.authors.some(([name, , slug]) => name === '董啟章' && slug === 'kai-cheung'));
  check('and their account', (await call('GET', '/api/me/authors', X)).json.authors[0].href === '/author/kai-cheung/');
  r = await edit(X, { name: 'Dung Kai-cheung' });
  check('a new name leaves the address as it is', r.json.name === 'Dung Kai-cheung' && r.json.slug === 'kai-cheung' && r.json.contacts.email === 'kc@example.com', r);
  r = await edit(X, { slug: '韓麗珠' });
  check('not the address of another author', r.status === 409 && /another author has that address/.test(r.json.error), r);
  check('nor a wrong contact', (await edit(X, { contacts: { facebook: 'https://evil.example/a' } })).status === 400);
  db.exec('SAVEPOINT later');
  book('kai cheung');
  check('an author who comes in later does not take it over', (await page('kai-cheung')).html.includes('<h1>Dung Kai-cheung</h1>'));
  db.exec('ROLLBACK TO later');
  db.exec('RELEASE later');

  // One of few books, who is not in the table.
  await claim(Y, '謝曉虹');
  await decide('author-y', 'approved');
  r = await edit(Y, { name: 'Dorothy Tse', slug: '' }, '謝曉虹');
  html = await page('dorothy-tse');
  check('an author of few books can too', r.status === 200 && html.status === 200 && html.html.includes('<strong>2</strong>') && (await page('謝曉虹')).to === at('dorothy-tse'), r);
  check('but not with a name another chose', (await edit(Y, { name: 'Dung Kai-cheung' }, '謝曉虹')).status === 409);
  check('or an address another has', (await edit(Y, { slug: 'kai-cheung' }, '謝曉虹')).status === 409);
  r = await edit(Y, { slug: 'dt', contacts: { threads: 'dorothy' } }, '謝曉虹');
  check('and an address, linked from a co-author\'s page', r.json.href === '/author/dt/' && (await page('dt')).html.includes('https://www.threads.com/@dorothy') &&
    (await page('kai-cheung')).html.includes('<a href="/author/dt/">Dorothy Tse</a>') && (await page('dorothy-tse')).to === at('dt'), r);
  await edit(Y, { slug: '' }, '謝曉虹');
  r = await call('GET', '/api/me/authors', Y);
  check('it is on their account', r.json.authors.length === 1 && r.json.authors[0].name === 'Dorothy Tse' && r.json.authors[0].status === 'approved', r);

  // Their own page and the author's, linked only if they say so.
  const named = db.prepare("SELECT username FROM usernames WHERE uid = 'author-x' ORDER BY seq DESC").get().username;
  const show = (tok, shown, author = '董啟璋') => call('PUT', '/api/me/authors', tok, { author, shown });
  const linked = async () => [(await page('kai-cheung')).html.includes('href="/@' + named + '"'), (await call('GET', '/api/users/' + named)).json.authors];
  let [back, authors] = await linked();
  check('nobody is told whose page it is', !back && authors.length === 0 && (await call('GET', '/api/me/authors', X)).json.authors[0].shown === false, authors);
  check('only the one who runs it can change that', (await show(Y, true)).status === 403 && (await show(K, true)).status === 403 && (await show(X, 'yes')).status === 400);
  r = await show(X, true);
  [back, authors] = await linked();
  check('the two pages link to each other once they do', r.json.authors[0].shown === true && back && authors.length === 1 && authors[0].name === 'Dung Kai-cheung' && authors[0].href === '/author/kai-cheung/', authors);
  check('no other author is linked', !(await page('dorothy-tse')).html.includes('page-tag-member'));
  await show(X, false);
  [back, authors] = await linked();
  check('and no longer when they turn it off', !back && authors.length === 0, authors);
  await show(X, true);

  // The shop corrects a word; it is still X's.
  await edit(K, { description: '生於香港的小說家。' });
  const signIns = env.__authOpts.fetch;
  env.__authOpts.fetch = async (url, init) => (/accounts:delete/.test(url) ? new Response('{}') : signIns(url, init));
  r = await call('DELETE', '/api/me', X);
  env.__authOpts.fetch = signIns;
  html = await page('董啟璋');
  check('deleting the account takes what they set with it', r.status === 200 && html.status === 200 && !html.html.includes('小說家') && !html.html.includes('has-picture') &&
    !html.html.includes('scope-contacts') &&
    (await page('dung-kai-cheung')).status === 404 && (await page('kai-cheung')).status === 404, [r, html.status]);
  check('nor is the link left', db.prepare('SELECT COUNT(*) AS n FROM shown_authors').get().n === 0);
  const left = ['author_claims', 'author_pages', 'author_profiles', 'author_addresses', 'revisions'].filter((t) => /kai.cheung|kc@example|董啟章|Kai-cheung|小說家|生於/.test(JSON.stringify(db.prepare('SELECT * FROM ' + t).all())));
  check('from every table', left.length === 0, left);
  check('and leaves other pages alone', (await page('dorothy-tse')).status === 200);
  await decide('author-y', 'ended');
  check('a role that is ended is gone, and the page stays', (await edit(Y, { name: '' }, '謝曉虹')).status === 403 && (await page('dorothy-tse')).status === 200);
  env.OPEN_SIGNUP = '';
}

/* ------------------------------------------------ adding and correcting books */
{
  env.OPEN_SIGNUP = '1';
  let n = 9800;
  const put = (id, title, authors, publisher, isbn = '', subtitle = '', year = 2020) => {
    db.prepare("INSERT INTO books (rowid, id, dataset, title, title_display, zh_first, subtitle, parallel_title, authors, publisher, year, isbn, language, series, classification, ref, cover) VALUES (?, ?, ?, ?, ?, 0, ?, '', ?, ?, ?, ?, 'zh', '', '', '', '')")
      .run(++n, id, id.split(':')[0], title, title, subtitle, authors, publisher, year, isbn);
    db.prepare('INSERT INTO books_fts (rowid, search) VALUES (?, ?)').run(n, Tokenize.indexTokens([title, subtitle, authors, publisher, isbn].join(' ')).join(' '));
  };
  const listed = (name, main, total) => db.prepare('INSERT INTO publishers (name, slug, main, total) VALUES (?, ?, ?, ?)').run(name, name, main, total);
  listed('海角出版社有限公司', '海角出版社有限公司', 4);
  listed('海角出版社', '海角出版社有限公司', 4);
  put('hkpl-2025:w1', '山中來信', '周行', '海角出版社', '9789881000019');
  put('ncl-2025:w1', '山中來信', '周行', '海角出版社', '9789881000019');
  put('hkpl-2025:w2', '小學數學練習', '林一', '海角出版社有限公司', '', '第一冊');
  put('hkpl-2025:w3', '島上的燈塔與看守人', '何立', '遠岸書屋');
  put('hkpl-2025:w4', '無人署名的詩', '', '');
  put('hkpl-2025:w5', '夜航', '周行', '遠岸書屋', '9789881000026');
  db.exec("INSERT INTO facet_counts VALUES ('', 'publisher', '海角出版社', 2), ('', 'year', '2020', 6)");
  const E = await token('cape-e', 'e@cape.example');
  const F = await token('writer-f', 'f@example.com');
  const M = await token('member-m', 'm@example.com');
  const count = (facet, value) => db.prepare("SELECT n FROM facet_counts WHERE scope = '' AND facet = ? AND value = ?").get(facet, value).n;
  const total = () => db.prepare('SELECT COUNT(*) AS n FROM books').get().n;
  const finds = (words) => db.prepare('SELECT b.id FROM books_fts f JOIN books b ON b.rowid = f.rowid WHERE books_fts MATCH ?').all(Tokenize.indexTokens(words).map((w) => '"' + w + '"').join(' AND ')).map((x) => x.id).sort().join(' ');

  /* The question before a similar book is added. */
  const ask = async (book) => (await call('POST', '/api/books', M, { ...book, ask: true })).json;
  const like = async (book) => { const j = await ask(book); return (j.similar || []).map((b) => b.id).join(' ') || (j.duplicate ? 'have' : 'added'); };
  const before = total();
  check('the same title and publisher is asked about', await like({ title: '山中來信', publisher: '海角出版社有限公司' }) === 'hkpl-2025:w1');
  check('and with a subtitle it lacks', await like({ title: '山中來信：周行散文集', authors: '周行' }) === 'hkpl-2025:w1');
  check('and with its subtitle after a dash', await like({ title: '山中來信──周行散文集', authors: '周行' }) === 'hkpl-2025:w1');
  check('and much the same title', await like({ title: '島上的燈塔和看守人', publisher: '遠岸書屋' }) === 'hkpl-2025:w3');
  check('and one that does not say whose it is', await like({ title: '無人署名的詩', authors: '某某' }) === 'hkpl-2025:w4');
  check('and one with its ISBN and another title', await like({ title: '山中來信 增訂本', isbn: '9789881000019', publisher: '別家' }) === 'hkpl-2025:w1');
  check('nothing was saved by asking', total() === before, total());
  check('the very same is not asked about', (await ask({ title: '山中來信', isbn: '9789881000019' })).duplicate === true);
  const others = [
    { title: '山中來信', publisher: '海角出版社', isbn: '9789881000033' },
    { title: '小學數學練習', subtitle: '第二冊', publisher: '海角出版社' },
    { title: '山中來信', authors: '陳某', publisher: '北風社' },
  ];
  for (const b of others) check('another edition, volume or author is not: ' + b.title + (b.subtitle || b.isbn || b.authors), await like(b) === 'added');
  check('the person has the last word', (await call('POST', '/api/books', M, { title: '山中來信', publisher: '海角出版社' })).json.duplicate === false);
  check('and the publisher count follows', count('publisher', '海角出版社') === 5, count('publisher', '海角出版社'));

  /* A publisher's list. */
  const list = (tok, books, more = {}) => call('POST', '/api/publisher/books', tok, { publisher: '海角出版社', books, ...more });
  check('only the page\'s admin can send a list', (await list(E, [{ title: '甲' }])).status === 403 && (await list(null, [{ title: '甲' }])).status === 401);
  await call('POST', '/api/publisher/claim', E, { publisher: '海角出版社', note: '編輯' });
  await call('POST', '/api/author/claim', F, { author: '周行', note: '我' });
  check('nobody is offered to correct yet', (await call('GET', '/api/me', E)).json.user.corrects === false);
  for (const c of (await call('GET', '/api/admin/claims', K)).json.claims.filter((c) => c.status === 'open')) await call('POST', '/api/admin/claims/' + c.id, K, { status: 'approved' });
  check('an admin of a page is', (await call('GET', '/api/me', E)).json.user.corrects === true && (await call('GET', '/api/me', M)).json.user.corrects === false);
  const books = [
    { title: '潮汐表', authors: '周行、何立', year: '2024', isbn: '9789881000101', publisher: '冒充者' },
    { title: '山中來信', isbn: '9789881000019' },
    { title: '小學數學練習 第一冊' },
    { title: '潮汐表', isbn: '9789881000101' },
    { title: '壞的', isbn: '9789881000102' },
    { title: '' },
  ];
  let size = total();
  let r = await list(E, books);
  const states = (r) => r.json.results.map((x) => x.state).join(' ');
  check('each line is checked', states(r) === 'new have similar similar error error' && r.json.results[3].repeats === 0 &&
    r.json.results[2].similar[0].id === 'hkpl-2025:w2' && total() === size, r);
  r = await list(E, books, { save: true });
  check('and only the new are added', states(r) === 'added have similar similar error error' && total() === size + 1 && r.json.list, r);
  const added = db.prepare('SELECT * FROM books WHERE id = ?').get(r.json.results[0].id);
  check('under the page\'s own publisher', added.publisher === '海角出版社有限公司' && added.authors === '周行, 何立' && finds('潮汐表') === added.id, added);
  const first = r.json.list;
  r = await list(E, [{ title: '小學數學練習 第一冊', new: true }, { title: '無關的一本' }], { save: true, list: first });
  check('one said to be new is', states(r) === 'added added' && r.json.list === first && total() === size + 3, r);
  check('nobody adds to another\'s list', (await list(K, [{ title: '第四本' }], { save: true, list: first })).status === 404);
  check('a list too long is refused', (await list(E, Array(26).fill({ title: '甲' }))).status === 400);
  r = await call('GET', '/api/admin/recent', K);
  check('the shop sees the list', r.json.recent.some((x) => x.action === 'book.list' && x.target === 'list:' + first), r.json);
  check('members cannot take it down', (await call('POST', '/api/admin/hide', E, { kind: 'list', id: first })).status === 403);
  const cape = count('publisher', '海角出版社');
  r = await call('POST', '/api/admin/hide', K, { kind: 'list', id: first });
  check('the shop takes all of it down at once', r.status === 200 && total() === size && finds('潮汐表') === '' && count('publisher', '海角出版社') === cape, r);

  /* What a list knows and the catalogue does not. */
  {
    const has = (id) => db.prepare('SELECT * FROM books WHERE id = ?').get(id);
    const page = async (key) => (await call('GET', '/api/record?key=' + encodeURIComponent(key))).json;
    db.exec("INSERT INTO books (rowid, id, dataset, title, title_display, zh_first, authors, publisher, year, isbn, language) VALUES" +
      " (99801, 'hkpl-2025:f1', 'hkpl-2025', '燈下集 =Lamp /何立著', '燈下集 =Lamp /何立著', 0, 'Lamb, 周行', '海角出版社有限公司', 2020, '9789881000200', 'zh')," +
      " (99802, 'hkpl-2025:f2', 'hkpl-2025', '海圖全集 第一冊', '海圖全集 第一冊', 0, '何立', '海角出版社有限公司', 2020, '9789881000217', 'zh')," +
      " (99803, 'hkpl-2025:f3', 'hkpl-2025', '別家的燈', '別家的燈', 0, '何立', '遠岸書屋', 2020, '9789881000224', 'zh')");
    await list(E, [{ title: '舊簡介', isbn: '9789881000231', notes: '從前寫在附註。' }], { save: true });
    const before = JSON.stringify([db.prepare('SELECT * FROM books ORDER BY rowid').all(), db.prepare('SELECT id, doc FROM community_docs ORDER BY id').all()]);
    size = total();
    const lines = [
      { title: '燈下集（精裝）', isbn: '9789881000200', description: '一盞燈。', contributors: '周行 譯；王強 譯註、海角出版社 編' },
      { title: '海圖全集 第二冊', isbn: '9789881000217', description: '第二冊。' },
      { title: '別家的燈', isbn: '9789881000224', description: '不是你的。' },
      { title: '舊簡介', isbn: '9789881000231', description: '從前寫在附註。' },
    ];
    r = await list(E, lines);
    check('a title written another way is the same by its ISBN, another volume is not', states(r) === 'have similar have have' && r.json.results[0].guess === true, r);
    check('what the book lacks is named', JSON.stringify(r.json.results.map((x) => x.fills || 0)) ===
      '[{"description":true,"contributors":["王強 譯註"]},0,0,{"description":true,"contributors":[]}]' && total() === size, r.json.results.map((x) => x.fills));
    check('the publisher has the last word', states(await list(E, [{ ...lines[0], new: true }])) === 'new');
    r = await list(E, lines, { save: true });
    let shown = await page('9789881000200');
    check('and filled in, adding no book', states(r) === 'filled similar have filled' && total() === size && has('hkpl-2025:f1').authors === 'Lamb, 周行, 王強 譯註' &&
      shown.description === '一盞燈。' && shown.corrected.join() === 'authors' && finds('王強') === 'hkpl-2025:f1' && !(await page('9789881000224')).description, shown);
    shown = (await page('9789881000231')).full;
    check('a description once kept as a note moves', shown.description.text === '從前寫在附註。' && shown.description.source === 'given' && shown.notes === '', shown);
    check('nothing there is replaced', (await list(E, [{ ...lines[0], description: '另一盞。' }], { save: true })).json.results[0].state === 'have' && (await page('9789881000200')).description === '一盞燈。');
    check('the builder gets only what is in a row', JSON.stringify(new Map((await call('GET', '/api/corrections?after=')).json.corrections).get('hkpl-2025:f1')) === '{"authors":"Lamb, 周行, 王強 譯註"}');
    const seen = (await call('GET', '/api/admin/recent', K)).json.recent.filter((x) => x.action === 'book.fill');
    check('the shop sees it', seen.length === 1 && JSON.parse(seen[0].after).n === 2, seen);
    for (const [id] of JSON.parse(seen[0].after).books) await call('POST', '/api/admin/uncorrect', K, { id });
    check('and can put it all back', JSON.stringify([db.prepare('SELECT * FROM books ORDER BY rowid').all(), db.prepare('SELECT id, doc FROM community_docs ORDER BY id').all()]) === before);
    r = await list(E, [{ title: '新的譯本', authors: '何立', contributors: '譯者：王強', description: '新書。' }], { save: true });
    check('a new book has both from the start', has(r.json.results[0].id).authors === '何立, 王強' && (await page(r.json.results[0].id)).full.description.text === '新書。', r);
    await call('POST', '/api/admin/hide', K, { kind: 'list', id: r.json.list });
  }

  /* A member's own list. */
  {
    const G = await token('reader-g', 'g@example.com');
    const mine = (books, more = {}, tok = G) => call('POST', '/api/lists', tok, { books, ...more });
    const shelf = async (tok = G) => Object.keys((await call('GET', '/api/me/shelf', tok)).json.items).sort().join(' ');
    const news = async (tok) => (await call('GET', '/api/me/news', tok)).json;
    const decide = (id, change, tok = K) => call('POST', '/api/admin/lists/' + id, tok, change);
    const lines = [
      { title: '燈塔通訊 第 3 期', publisher: '遠岸書屋', authors: '何立 主編', year: '2016' },
      { title: '夜航', publisher: '遠岸書屋', authors: '周行' },
      { title: '夜航', publisher: '遠岸書屋', authors: '周行', year: '1999' },
      { title: '沒有出版社', authors: '何立' },
      { title: '沒有作者', publisher: '遠岸書屋' },
      { title: '燈塔通訊 第 4 期', publisher: '遠岸書屋', authors: '何立 主編' },
    ];
    size = total();
    check('only members send lists', (await mine(lines, {}, null)).status === 401);
    r = await mine(lines);
    check('a list is checked', states(r) === 'new have similar new new new' && r.json.results[1].guess === true && r.json.status === 'open' &&
      r.json.list === '', r);
    r = await mine([lines[1]].map((b) => ({ ...b, new: true })));
    check('the member can say it is another book', states(r) === 'new', r);
    r = await mine([{ title: '甚麼都沒有' }, { title: '等於沒有', authors: '佚名', publisher: '不詳' }]);
    check('an author or a publisher is needed', states(r) === 'error error' && r.json.results.every((x) => /author or a publisher is required/.test(x.error)), r);
    r = await mine([...lines.slice(0, 3), ...lines.slice(5)], { save: true, own: true });
    const id = r.json.list;
    check('the first waits, and nothing is added', states(r) === 'waiting have similar waiting' && r.json.results[0].sent && r.json.status === 'open' && total() === size, r);
    check('but what we have is on the shelf', r.json.shelved === 1 && await shelf() === 'hkpl-2025:w5', await shelf());
    r = await mine([lines[0], { title: '山中來信', same: 'ncl-2025:w1' }], { save: true, own: true, list: id });
    check('nothing waits twice', states(r) === 'waiting have' && !r.json.results[0].sent && r.json.shelved === 1, r);
    check('nor goes on the shelf twice', (await mine([{ title: '山中來信', same: 'hkpl-2025:w1' }], { save: true, own: true })).json.shelved === 0);
    check('the shop is told', (await news(K)).admin.fresh >= 1 && (await call('GET', '/api/me', K)).json.user.lists === 1 && (await news(G)).admin === undefined);
    r = await call('GET', '/api/admin/lists', K);
    check('and sees who sent it, and what', r.json.lists.length === 1 && r.json.lists[0].left === 2 && r.json.lists[0].email === 'g@example.com' &&
      (await call('GET', '/api/admin/lists/' + id, K)).json.books.map((b) => b.title).join() === '燈塔通訊 第 3 期,燈塔通訊 第 4 期', r);
    check('members do not', (await call('GET', '/api/admin/lists', G)).status === 403 && (await call('GET', '/api/admin/lists/' + id, G)).status === 403 && (await decide(id, { status: 'approved' }, G)).status === 403);
    check('nobody adds to another\'s', (await mine([lines[0]], { save: true, list: id }, M)).status === 404);

    r = await decide(id, { status: 'refused', note: '請補上期數' });
    let own = (await call('GET', '/api/me/lists', G)).json.lists[0];
    check('a refused list is gone, and its sender told why', r.status === 200 && own.status === 'refused' && own.note === '請補上期數' && own.left === 0 && (await news(G)).lists === 1 && total() === size, own);
    await call('POST', '/api/me/lists/seen', G);
    check('until they have seen it', (await news(G)).lists === 0);
    check('no more is added to it', (await mine([lines[0]], { save: true, list: id })).status === 409);

    r = await mine([lines[0]], { save: true });
    check('the next still waits', r.json.status === 'open' && (await call('DELETE', '/api/me/lists/' + r.json.list, M)).status === 409);
    r = await call('DELETE', '/api/me/lists/' + r.json.list, G);
    check('it can be taken back', r.status === 200 && r.json.lists.length === 1 && db.prepare('SELECT COUNT(*) AS n FROM list_books').get().n === 0, r);

    const many = Array.from({ length: 24 }, (_, i) => ({ title: '燈塔通訊 第 ' + (i + 10) + ' 期', publisher: '遠岸書屋', authors: '何立 主編', new: true }));
    r = await mine([...many, { title: '海圖', publisher: '遠岸書屋', authors: '何立' }], { save: true, own: true });
    const big = r.json.list;
    await mine(lines.slice(0, 1), { save: true, own: true, list: big });
    await call('POST', '/api/books', M, { title: '海圖', publisher: '遠岸書屋', authors: '何立' });
    size = total();
    r = await decide(big, { status: 'approved' });
    check('approving adds it in pieces', r.json.left === 1 && total() === size + 24 && (await news(G)).lists === 0, r);
    r = await decide(big, { status: 'approved' });
    own = (await call('GET', '/api/me/lists', G)).json.lists[0];
    check('without what the catalogue got meanwhile', r.json.left === 0 && total() === size + 25 && own.added === 25 && own.n === 26 && (await news(G)).lists === 1, [r, own]);
    check('and it is over', (await decide(big, { status: 'refused' })).status === 409);
    const one = db.prepare("SELECT * FROM books WHERE title = '燈塔通訊 第 3 期'").get();
    check('in its sender\'s name, and searchable', JSON.parse(db.prepare('SELECT doc FROM community_docs WHERE id = ?').get(one.id).doc).contributor.uid === 'reader-g' && finds('燈塔通訊 3').includes(one.id));
    check('and on their shelf', (await shelf()).includes(one.id) && (await shelf()).split(' ').length === 28, await shelf());
    r = (await call('GET', '/api/admin/recent', K)).json.recent.filter((x) => x.target === 'list:' + big);
    check('the shop sees one line for it', r.length === 1 && r[0].n === 25 && r[0].uid === 'reader-g', r);

    r = await mine([lines[3], lines[4]], { save: true });
    const [byAuthor, byPublisher] = r.json.results.map((x) => db.prepare('SELECT * FROM books WHERE id = ?').get(x.id));
    check('the one that is missing is said to be', states(r) === 'added added' && byAuthor.authors === '何立' && byAuthor.publisher === '不詳' &&
      byPublisher.authors === '佚名' && byPublisher.publisher === '遠岸書屋', [byAuthor, byPublisher]);
    db.prepare("UPDATE books SET publisher = '出版者不詳' WHERE id = ?").run(byAuthor.id);
    db.prepare("UPDATE community_docs SET doc = json_set(doc, '$.publisher', '出版者不詳') WHERE id = ?").run(byAuthor.id);
    for (let i = 0; i < 2; i++) db.exec(fs.readFileSync(path.join(root, 'tools/d1/unknown-publisher.sql'), 'utf8'));
    check('also on books saved when it was said another way', db.prepare('SELECT publisher FROM books WHERE id = ?').get(byAuthor.id).publisher === '不詳' &&
      JSON.parse(db.prepare('SELECT doc FROM community_docs WHERE id = ?').get(byAuthor.id).doc).publisher === '不詳');
    check('neither has a page to ask for', (await call('GET', '/api/publisher?name=' + encodeURIComponent('不詳'), G)).status === 404 &&
      (await call('GET', '/api/author?name=' + encodeURIComponent('佚名'), G)).status === 404 &&
      (await call('POST', '/api/publisher/claim', G, { publisher: '不詳' })).status === 404 &&
      (await call('POST', '/api/author/claim', G, { author: '佚名' })).status === 404);
    r = await mine([{ title: '沒有出版社', authors: '周行' }, { title: '沒有作者', publisher: '海角出版社' }, { title: '沒有出版社', authors: '何立' }, { title: '沒有作者', publisher: '遠岸書屋' }]);
    check('and neither makes two books one', states(r) === 'new new have have', r);
    r = await mine([{ title: '第二份書單', publisher: '遠岸書屋', authors: '何立' }], { save: true, own: true });
    check('later lists go straight in', states(r) === 'added' && r.json.status === 'approved' && (await shelf()).includes(r.json.results[0].id), r);
    r = await mine([{ title: '想要的書', publisher: '遠岸書屋', series: '遠岸叢書', volume: '3', own: false }, { title: '手上的書', publisher: '遠岸書屋' }, { ...lines[0], own: false }], { save: true, own: true });
    let held = await shelf();
    check('a line that is not in hand stays off the shelf', states(r) === 'added added have' && r.json.shelved === 1 && !held.includes(r.json.results[0].id) && held.includes(r.json.results[1].id), r);
    check('a series keeps its volume number', JSON.stringify(JSON.parse(db.prepare('SELECT doc FROM community_docs WHERE id = ?').get(r.json.results[0].id).doc).series) === '{"title":"遠岸叢書","number":"3"}');
    r = await mine([{ title: '山中來信（精裝）', isbn: '9789881000019', authors: '某' }]);
    check('a title written another way is the book with its ISBN', states(r) === 'have' && r.json.results[0].guess === true, r);
    await call('POST', '/api/admin/hide', K, { kind: 'list', id: big });
    r = await mine([{ title: '等批核的願望', publisher: '遠岸書屋', own: false }, { title: '等批核的書', publisher: '遠岸書屋' }], { save: true, own: true });
    await decide(r.json.list, { status: 'approved' });
    held = await shelf();
    const [wish, mineNow] = ['等批核的願望', '等批核的書'].map((t) => db.prepare('SELECT b.id, d.doc FROM books b JOIN community_docs d ON d.id = b.id WHERE b.title = ?').get(t));
    check('nor when it waited first', !held.includes(wish.id) && held.includes(mineNow.id) && !('own' in JSON.parse(wish.doc)), [wish, mineNow, held]);
    await call('POST', '/api/admin/hide', K, { kind: 'list', id: r.json.list });
    r = await mine([{ title: '第三份書單', publisher: '遠岸書屋', authors: '何立' }], { save: true });
    check('until the shop hides one', r.json.status === 'open' && finds('燈塔通訊 3') === '', r);
    db.prepare('UPDATE member_lists SET n = 2000 WHERE id = ?').run(r.json.list);
    check('2,000 books a day', (await mine([{ title: '第四份書單', publisher: '遠岸書屋', authors: '何立' }], { save: true })).status === 429);
    const signIns = env.__authOpts.fetch;
    env.__authOpts.fetch = async (url, init) => (/accounts:delete/.test(url) ? new Response('{}') : signIns(url, init));
    r = await call('DELETE', '/api/me', G);
    env.__authOpts.fetch = signIns;
    check('a list that waits goes with the account', r.status === 200 && db.prepare("SELECT (SELECT COUNT(*) FROM list_books) + (SELECT COUNT(*) FROM member_lists) AS n").get().n === 0, r);
  }

  /* Correcting. */
  const at = (id) => '/api/books/' + encodeURIComponent(id);
  const fix = (tok, id, change) => call('PATCH', at(id), tok, change);
  r = await call('GET', at('9789881000019'), E);
  check('the form starts from the book', r.status === 200 && r.json.fields.title === '山中來信' && r.json.fields.year === 2020 && r.json.fields.isbn === '9789881000019' && r.json.isbn_fixed === true, r);
  check('only on a page they run', (await call('GET', at('9789881000019'), M)).status === 403 && (await fix(E, 'hkpl-2025:w3', { title: '某' })).status === 403 && (await fix(E, 'nothing', {})).status === 404);
  r = await fix(E, '9789881000019', { title: '山中來信集', year: '2021', authors: '周行、何立', publisher: '海角出版社' });
  const row = (id) => db.prepare('SELECT * FROM books WHERE id = ?').get(id);
  check('every record of the page is corrected', r.status === 200 && r.json.fields.title === '山中來信集' && row('hkpl-2025:w1').title_display === '山中來信集' &&
    row('ncl-2025:w1').title === '山中來信集' && row('ncl-2025:w1').year === 2021 && row('ncl-2025:w1').authors === '周行, 何立', r);
  check('search finds the new words', finds('山中來信集') === 'hkpl-2025:w1 ncl-2025:w1', finds('山中來信集'));
  check('the counts follow', count('year', '2020') === 4, count('year', '2020'));
  r = (await call('GET', '/api/record?key=9789881000019')).json;
  check('the page says which details are out of date', JSON.stringify((r.corrected || []).slice().sort()) === '["authors","title","year"]', r);
  check('the builder is told', JSON.stringify((await call('GET', '/api/corrections?after=')).json.corrections.find(([id]) => id === 'ncl-2025:w1')) ===
    JSON.stringify(['ncl-2025:w1', { title: '山中來信集', authors: '周行, 何立', year: 2021 }]));
  const told = await Corrections.fetchAll('https://api.test', (url) => worker.fetch(new Request(url), env, {}));
  check('and lays it over the source\'s own row', told.size === 2 &&
    Corrections.apply({ title: '山中來信', title_display: '山中來信', year: 2020 }, told.get('hkpl-2025:w1')).title_display === '山中來信集', [...told]);
  check('an author can, on theirs', (await fix(F, '9789881000026', { subtitle: '長篇小說' })).status === 200 && row('hkpl-2025:w5').subtitle === '長篇小說');
  check('but not give the book away', (await fix(F, '9789881000026', { authors: '別人' })).status === 400);
  check('nor take one', (await fix(E, 'hkpl-2025:w2', { publisher: '遠岸書屋' })).status === 400);
  check('an ISBN is not changed', (await fix(E, '9789881000019', { isbn: '9789881000101' })).status === 400);
  check('nor taken from another book', (await fix(E, 'hkpl-2025:w2', { isbn: '9789881000026' })).status === 409);
  check('nor wrong', (await fix(E, 'hkpl-2025:w2', { isbn: '9789881000102' })).status === 400);
  r = await fix(E, 'hkpl-2025:w2', { isbn: '978-988-100-010-1' });
  check('one that was missing is the new address', r.status === 200 && r.json.path === '9789881000101' && row('hkpl-2025:w2').isbn === '9789881000101', r);
  await call('POST', '/api/books', M, { title: '會員加的書', publisher: '海角出版社' });
  const theirs = db.prepare("SELECT id FROM books WHERE title = '會員加的書'").get().id;
  r = await fix(E, theirs, { title: '會員加的書（修訂）', authors: '周行' });
  const doc = JSON.parse(db.prepare('SELECT doc FROM community_docs WHERE id = ?').get(theirs).doc);
  check('so is a book a member added', r.status === 200 && doc.title === '會員加的書（修訂）' && doc.authors[0].name === '周行', doc);
  check('others cannot correct it', (await fix(await token('reader-h', 'h@example.com'), theirs, { title: '某' })).status === 403);
  r = await fix(M, theirs, { title: '會員加的書（再版）', publisher: '遠岸書屋', isbn: '9789881000118' });
  check('who added it can, and name any publisher', r.status === 200 && row(theirs).title === '會員加的書（再版）' && row(theirs).publisher === '遠岸書屋' &&
    r.json.path === '9789881000118' && finds('會員加的書（再版）') === theirs, r);
  check('but not change its ISBN', (await fix(M, theirs, { isbn: '9789881000125' })).status === 400);
  db.prepare("INSERT INTO books (rowid, id, dataset, title, title_display, zh_first, authors, publisher, year, isbn, language) VALUES (9800, 'ncl-2025:w9', 'ncl-2025', '會員加的書（再版）', '會員加的書（再版）', 0, '', '遠岸書屋', 2020, '9789881000118', 'zh')").run();
  check('nor correct it once a source has it too', (await fix(M, theirs, { title: '某' })).status === 403);
  db.prepare("DELETE FROM books WHERE id = 'ncl-2025:w9'").run();
  r = await call('POST', '/api/admin/uncorrect', K, { id: theirs });
  check('the shop puts back what they first typed', r.status === 200 && row(theirs).title === '會員加的書' && row(theirs).publisher === '海角出版社' && !row(theirs).isbn, [r, row(theirs)]);
  await fix(E, '9789881000019', { title: '山中來信全集' });
  r = await call('GET', '/api/admin/recent', K);
  check('the shop sees what it was and is', r.json.recent.some((x) => x.action === 'book.correct' && x.target === 'book:hkpl-2025:w1'), r.json.recent.slice(0, 3));
  check('only the shop undoes it', (await call('POST', '/api/admin/uncorrect', E, { id: 'hkpl-2025:w1' })).status === 403);
  r = await call('POST', '/api/admin/uncorrect', K, { id: 'hkpl-2025:w1' });
  check('and all of it, back to the source', r.status === 200 && row('hkpl-2025:w1').title === '山中來信' && row('ncl-2025:w1').year === 2020 && row('ncl-2025:w1').authors === '周行' &&
    finds('山中來信全集') === '' && !db.prepare("SELECT 1 FROM corrections WHERE book = 'hkpl-2025:w1'").get(), r);
  check('once', (await call('POST', '/api/admin/uncorrect', K, { id: 'hkpl-2025:w1' })).status === 404);

  const signIns = env.__authOpts.fetch;
  env.__authOpts.fetch = async (url, init) => (/accounts:delete/.test(url) ? new Response('{}') : signIns(url, init));
  r = await call('DELETE', '/api/me', E);
  env.__authOpts.fetch = signIns;
  check('a correction outlives the account, without its name', r.status === 200 && row('hkpl-2025:w2').isbn === '9789881000101' &&
    db.prepare("SELECT uid FROM corrections WHERE id = 'hkpl-2025:w2'").get().uid === 'deleted', r);
  env.OPEN_SIGNUP = '';
}

/* ------------------------------------------------ covers people add */
{
  env.OPEN_SIGNUP = '1';
  let n = 9900;
  const put = (id, title, publisher, isbn, cover = '') => db.prepare(
    "INSERT INTO books (rowid, id, dataset, title, title_display, zh_first, authors, publisher, year, isbn, language, cover) VALUES (?, ?, ?, ?, ?, 0, '', ?, 2020, ?, 'zh', ?)"
  ).run(++n, id, id.split(':')[0], title, title, publisher, isbn, cover);
  const google = 'https://books.google.com/books/content?id=x';
  put('hkpl-2025:c1', '沒有封面的書', '南灣書社', '9789882000018');
  put('ncl-2025:c1', '沒有封面的書', '南灣書社', '9789882000018');
  put('hkpl-2025:c2', '有封面的書', '南灣書社', '9789882000025', google);
  put('hkpl-2025:c3', '別家的書', '北灣書社', '9789882000032');
  put('hkpl-2025:c4', '沒有號碼的書', '南灣書社', '');
  const M = await token('cover-m', 'cm@example.com');
  const N = await token('cover-n', 'cn@example.com');
  const P = await token('cover-p', 'cp@example.com');

  /* The smallest thing with a JPEG's parts: no picture in it. */
  const part = (kind, body) => Buffer.concat([Buffer.from([0xff, kind, (body.length + 2) >> 8, (body.length + 2) & 255]), Buffer.from(body)]);
  const jpeg = (w, h, more = [], after = '') => Buffer.concat([
    Buffer.from([0xff, 0xd8]), part(0xe0, 'JFIF\0\x01\x01\0\0\x01\0\x01\0\0'), ...more,
    part(0xc0, [8, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0]), part(0xda, [1, 1, 0, 0, 63, 0]), Buffer.from([1, 2, 0xff, 0, 3, 0xff, 0xd9]), Buffer.from(after),
  ]).toString('base64');
  const picture = { image: jpeg(700, 1000), small: jpeg(320, 457) };
  const at = (key) => '/api/books/' + encodeURIComponent(key) + '/cover';
  const add = (tok, key, body = picture) => call('PUT', at(key), tok, body);
  const cover = (id) => db.prepare('SELECT cover FROM books WHERE id = ?').get(id).cover;
  const get = (url) => worker.fetch(new Request(url), env, {});
  const kept = () => db.prepare("SELECT COUNT(*) AS n FROM covers WHERE small <> ''").get().n;

  check('a cover needs a sign-in and a book', (await add(null, '9789882000018')).status === 401 && (await add(M, 'nothing')).status === 404);
  for (const [why, body] of [
    ['no picture', {}], ['not a JPEG', { ...picture, image: btoa('<svg onload=alert(1)>') }], ['cut short', { ...picture, image: picture.image.slice(0, 40) }],
    ['tiny', { ...picture, small: jpeg(20, 30) }],
  ]) check('refused: ' + why, (await add(M, '9789882000018', body)).status === 400);
  check('refused: huge', (await add(M, '9789882000018', { ...picture, image: jpeg(9000, 9000) })).status === 413 && cover('hkpl-2025:c1') === '');
  const located = { image: jpeg(700, 1000, [part(0xe1, 'Exif\0\0GPS 22.28N'), part(0xfe, 'my home')], 'MotionPhoto'), small: picture.small };
  let r = await add(M, '9789882000018', located);
  const first = r.json;
  check('a member gives a book without one a cover', r.status === 200 && cover('hkpl-2025:c1') === first.cover && cover('ncl-2025:c1') === first.cover, r);
  check('and is told which records have it, to show it before lists do', first.ids.includes('hkpl-2025:c1') && first.ids.includes('ncl-2025:c1'), first);
  let res = await get(first.cover.replace('.jpg', '-L.jpg'));
  let bytes = Buffer.from(await res.arrayBuffer());
  check('without what the camera wrote in it', res.headers.get('content-type') === 'image/jpeg' && bytes.toString('base64') === jpeg(700, 1000), bytes.toString('latin1'));
  check('and a small one for lists', Buffer.from(await (await get(first.cover)).arrayBuffer()).toString('base64') === picture.small);
  check('search and the page have it', (await call('GET', '/api/record?key=9789882000018')).json.row.cover === first.cover);
  check('another member cannot replace it', (await add(N, '9789882000018')).status === 409 && (await call('GET', at('9789882000018'), N)).json.can_set === false);
  {
    const dropped = 'https://books.google.com/books/content?vid=ISBN9789882000056&printsec=frontcover&img=1&zoom=1';
    put('hkpl-2025:c5', 'Google 已沒有封面的書', '西灣書社', '9789882000056', dropped);
    let answer = () => new Response('', { status: 429 });
    const asked = [];
    env.__coverFetch = async (url) => { asked.push(url); return answer(); };
    const sends = (w, h) => () => new Response(Buffer.from(jpeg(w, h), 'base64'));
    check('unknown while Google does not answer', (await add(M, '9789882000056')).status === 503 && cover('hkpl-2025:c5') === dropped);
    answer = sends(128, 190);
    check('nor a real cover', (await add(M, '9789882000025')).status === 409 && (await add(M, '9789882000056')).status === 409 && asked.length === 3, asked);
    answer = sends(128, 184);
    check('a list leaves one that Google dropped', (await add(M, '9789882000056', { ...picture, list: true })).status === 409 && asked.length === 3);
    const given = await add(M, '9789882000056');
    check('a member replaces one that Google dropped', given.status === 200 && cover('hkpl-2025:c5') === given.json.cover && asked[3] === dropped, given);
    check('and taken down, the source\'s is back', (await call('DELETE', '/api/covers/' + given.json.id, M)).status === 200 && cover('hkpl-2025:c5') === dropped);
    const png = Buffer.alloc(40);
    png.set([0x89, 0x50, 0x4e, 0x47]); png.writeUInt32BE(128, 16); png.writeUInt32BE(170, 20);
    answer = () => new Response(png);
    const again = await add(N, '9789882000056');
    check('also where Google says so in a PNG', again.status === 200, again);
    await call('DELETE', '/api/covers/' + again.json.id, N);
    answer = sends(128, 190);
  }
  r = await call('GET', at('9789882000018'), M);
  check('who took it can retake or remove it', r.json.can_set && r.json.can_remove, r);
  const second = (await add(M, 'hkpl-2025:c1')).json;
  res = await get(first.cover);
  check('the old address leads to the new one', cover('ncl-2025:c1') === second.cover && res.status === 302 && res.headers.get('location') === second.cover && kept() === 1, res.status);

  const told = async () => new Map((await call('GET', '/api/corrections?after=')).json.corrections);
  check('the builder is told', (await told()).get('ncl-2025:c1').cover === second.cover);
  check('and lays it over the source', Corrections.apply({ title: '甲', cover: '' }, (await told()).get('ncl-2025:c1')).cover === second.cover);

  await call('POST', '/api/publisher/claim', P, { publisher: '南灣書社', note: '編輯' });
  check('asking to run a page gives nothing', (await add(P, '9789882000025')).status === 409);
  for (const c of (await call('GET', '/api/admin/claims', K)).json.claims.filter((c) => c.status === 'open')) await call('POST', '/api/admin/claims/' + c.id, K, { status: 'approved' });
  db.prepare("INSERT INTO revisions (uid, action, target, at) SELECT 'cover-p', 'copy.add', 'x', ? FROM (WITH RECURSIVE i(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM i WHERE n < 400) SELECT n FROM i)").run(new Date().toISOString());
  const pub = (await add(P, '9789882000018')).json;
  const real = await add(P, '9789882000025');
  check('its publisher replaces both, past the limit of other writes', cover('hkpl-2025:c1') === pub.cover && real.status === 200 && cover('hkpl-2025:c2') === real.json.cover && kept() === 2, real);
  check('then the member cannot', (await add(M, '9789882000018')).status === 409 && (await call('DELETE', '/api/covers/' + pub.id, M)).status === 403);
  check('in a batch, only their own books', (await add(P, '9789882000032', { ...picture, page: true })).status === 403 && cover('hkpl-2025:c3') === '');
  check('nor may the publisher on another\'s page, once it has one', (await add(M, '9789882000032')).status === 200 && (await add(P, '9789882000032')).status === 409);
  check('a correction and a cover go together', (await call('PATCH', '/api/books/hkpl-2025%3Ac1', K, { subtitle: '一' })).status === 200 &&
    (await told()).get('hkpl-2025:c1').subtitle === '一' && (await told()).get('hkpl-2025:c1').cover === pub.cover);

  /* Pictures without an ISBN in the name: read, then looked for among the page's books. */
  const listOf = (tok, name) => call('GET', '/api/publisher/books?name=' + encodeURIComponent(name), tok);
  r = await listOf(P, '南灣書社');
  check('a page\'s admin gets all its books, each once', r.status === 200 && r.json.books.length === 3 && r.json.books.every((b) => b.publisher === '南灣書社') &&
    r.json.books.some((b) => b.title === '沒有號碼的書' && !b.isbn && b.has_cover === false), r);
  check('nobody else does', (await listOf(M, '南灣書社')).status === 403 && (await listOf(P, '北灣書社')).status === 403);
  env.AI = { run: async () => ({ choices: [{ message: { content: '{"kind":"cover","books":[{"title":"沒有號碼的書"}]}' } }] }) };
  const readCover = (tok) => call('POST', '/api/recognize', tok, { image: '/9j/' + 'A'.repeat(200), covers: true });
  db.prepare("INSERT INTO photo_reads VALUES ('cover-p', date('now'), 60)").run();
  r = await readCover(P);
  check('their covers are read apart from the day\'s photos', r.status === 200 && r.json.books[0].title === '沒有號碼的書' && r.json.left === 1999, r);
  check('and not for a member who runs no page', (await readCover(M)).status === 403);
  delete env.AI;

  /* Covers that come with a member's list. */
  {
    const L = await token('cover-l', 'cl@example.com');
    const send = (books, more = {}) => call('POST', '/api/lists', L, { books, save: true, ...more });
    const give = (id, tok = L) => call('PUT', '/api/lists/covers/' + id, tok, picture);
    const byTitle = (t) => db.prepare('SELECT * FROM books WHERE title = ?').get(t);
    const waits = () => db.prepare('SELECT COUNT(*) AS n FROM list_covers').get().n;
    const decideOn = (id, status) => call('POST', '/api/admin/lists/' + id, K, { status });
    const asked = [];
    env.__photoFetch = async (url) => { asked.push(url); return /gone/.test(url) ? new Response('', { status: 403 }) : new Response(new Uint8Array([255, 216, 1])); };
    const photo = (url, tok = L) => call('POST', '/api/lists/picture', tok, { url });
    r = await photo('http://s3.amazonaws.com/kimicoapps-bookbuddy/AB-1');
    check('a photo in BookBuddy is fetched', r.status === 200 && r.json.image === '/9gB' && asked.join() === 'https://s3.amazonaws.com/kimicoapps-bookbuddy/AB-1', r);
    for (const url of ['https://example.com/a.jpg', 'https://s3.amazonaws.com/other/AB-1', 'https://s3.amazonaws.com/kimicoapps-bookbuddy/../other/x', 'https://s3.amazonaws.com/kimicoapps-bookbuddy/a?x=1']) {
      check('nothing else is: ' + url, (await photo(url)).status === 400 && asked.length === 1);
    }
    check('one that is gone, or no sign-in', (await photo('https://s3.amazonaws.com/kimicoapps-bookbuddy/gone')).status === 404 && (await photo('https://s3.amazonaws.com/kimicoapps-bookbuddy/A', null)).status === 401);
    delete env.__photoFetch;

    r = await send([{ title: '有照片的書', publisher: '東灣書社', picture: true }, { title: '照片遲來的書', publisher: '東灣書社', picture: true }, { title: '素面朝天', publisher: '東灣書社' },
      { title: '後來有了的書', publisher: '東灣書社', isbn: '9789882000049', picture: true }]);
    const keys = r.json.results.map((x) => x.cover);
    check('a cover waits with its book', r.json.status === 'open' && keys[0] && keys[1] && !keys[2] && (await give(keys[0])).status === 200 && (await give(keys[3])).status === 200 && waits() === 3, r);
    check('only from who sent the list', (await give(keys[1], M)).status === 404);
    check('the shop sees how many', (await call('GET', '/api/admin/lists', K)).json.lists.find((l) => l.id === r.json.list).covers === 2);
    put('hkpl-2025:c9', '後來有了的書', '東灣書社', '9789882000049');
    await decideOn(r.json.list, 'approved');
    const given = byTitle('有照片的書');
    check('and is its cover once it is added', given.cover && (await get(given.cover)).status === 200 && db.prepare("SELECT uid, kind FROM covers WHERE book = ?").get(given.id).uid === 'cover-l' &&
      (await told()).get(given.id).cover === given.cover && byTitle('素面朝天').cover === '', given);
    check('also of a book the catalogue got meanwhile', cover('hkpl-2025:c9') !== '' && db.prepare("SELECT COUNT(*) AS n FROM books WHERE title = '後來有了的書'").get().n === 1);
    check('one that comes late goes to the book', byTitle('照片遲來的書').cover === '' && waits() === 1 && (await give(keys[1])).status === 200 && byTitle('照片遲來的書').cover !== '' && waits() === 0);

    const withList = (tok, key) => add(tok, key, { ...picture, list: true });
    const was = cover('hkpl-2025:c1');
    check('with a list nobody replaces a cover, not even the shop', (await withList(K, '9789882000018')).status === 409 && (await withList(P, '9789882000018')).status === 409 && cover('hkpl-2025:c1') === was);
    r = await send([{ title: '直接加入的書', publisher: '東灣書社', picture: true }]);
    db.prepare("INSERT INTO revisions (uid, action, target, at) SELECT 'cover-l', 'copy.add', 'x', ? FROM (WITH RECURSIVE i(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM i WHERE n < 400) SELECT n FROM i)").run(new Date().toISOString());
    check('an approved member\'s goes straight to the book, past the limit of other writes', r.json.results[0].state === 'added' && (await withList(L, r.json.results[0].id)).status === 200 && byTitle('直接加入的書').cover !== '', r);
    const line = (await call('GET', '/api/admin/recent', K)).json.recent.filter((x) => x.action === 'cover.list');
    check('the shop sees them as one', line.length === 1 && line[0].n === 2 && line[0].there === 1, line);
    db.prepare("DELETE FROM revisions WHERE uid = 'cover-l' AND action = 'copy.add'").run();
    db.prepare("UPDATE member_lists SET status = 'hidden' WHERE uid = 'cover-l'").run();
    r = await send([{ title: '被拒的書', publisher: '東灣書社', picture: true }]);
    await give(r.json.results[0].cover);
    check('refused, it is gone', r.json.status === 'open' && waits() === 1 && (await decideOn(r.json.list, 'refused')).status === 200 && waits() === 0);
    r = await send([{ title: '撤回的書', publisher: '東灣書社', picture: true }]);
    await call('DELETE', '/api/me/lists/' + r.json.list, L);
    check('or taken back', waits() === 0);
  }

  r = await call('POST', '/api/reports', N, { kind: 'cover', id: pub.id, reason: 'illegal' });
  const reports = (await call('GET', '/api/admin/reports', K)).json.reports;
  check('it can be reported', r.status === 200 && reports.some((x) => x.kind === 'cover' && x.title === '沒有封面的書' && x.cover_book === 'hkpl-2025:c1'), reports);
  const recent = (await call('GET', '/api/admin/recent', K)).json.recent.filter((x) => /^cover\.(add|page)/.test(x.action));
  check('the shop sees members\' covers, and a publisher\'s as one', recent.filter((x) => x.action === 'cover.page').length === 1 && recent[0].action === 'cover.add' &&
    recent.find((x) => x.action === 'cover.page').n === 2, recent);

  r = await call('DELETE', '/api/covers/' + real.json.id, K);
  res = await get(real.json.cover);
  check('removing one puts the source\'s back', r.status === 200 && cover('hkpl-2025:c2') === google && res.status === 302 && res.headers.get('location') === google && !(await told()).has('hkpl-2025:c2'), r);
  check('once', (await call('DELETE', '/api/covers/' + real.json.id, K)).status === 404);
  const later = (await call('GET', '/api/admin/recent', K)).json.recent.filter((x) => /^cover/.test(x.action));
  check('and the list says it is gone', recent.find((x) => x.action === 'cover.page').there === 1 && later.find((x) => x.action === 'cover.page').there === 0, later);
  await call('DELETE', '/api/covers/' + pub.id, K);
  check('or none', cover('hkpl-2025:c1') === '' && (await get(pub.cover)).status === 404 && (await get('https://api.test/api/covers/..%2f')).status === 404);

  check('a book without an ISBN', (await add(N, 'hkpl-2025:c4')).status === 200);
  await call('POST', '/api/admin/hide', K, { kind: 'user', id: 'cover-n' });
  check('suspending someone takes theirs down', cover('hkpl-2025:c4') === '' && cover('hkpl-2025:c3') !== '');
  await call('POST', '/api/books', M, { title: '有封面的新書' });
  const theirs = db.prepare("SELECT id FROM books WHERE title = '有封面的新書'").get().id;
  const last = (await add(M, theirs)).json;
  await call('POST', '/api/admin/hide', K, { kind: 'book', id: theirs });
  check('so does hiding the book', (await get(last.cover)).status === 404);

  const signIns = env.__authOpts.fetch;
  env.__authOpts.fetch = async (url, init) => (/accounts:delete/.test(url) ? new Response('{}') : signIns(url, init));
  r = await call('DELETE', '/api/me', M);
  env.__authOpts.fetch = signIns;
  check('a cover outlives the account, without its name', r.status === 200 && cover('hkpl-2025:c3') !== '' && (await get(cover('hkpl-2025:c3'))).status === 200 &&
    !db.prepare("SELECT 1 FROM covers WHERE uid = 'cover-m'").get(), r);
  env.OPEN_SIGNUP = '';
}

/* ---- 管理's dot, and the daily email */
{
  env.OPEN_SIGNUP = '1';
  // Only what is made here counts.
  db.exec("UPDATE reports SET status = 'closed'; UPDATE member_lists SET status = 'refused' WHERE status = 'open';" +
    " UPDATE publisher_claims SET status = 'refused' WHERE status = 'open'; UPDATE author_claims SET status = 'refused' WHERE status = 'open';" +
    " UPDATE requests SET status = 'cancelled' WHERE status IN ('asked', 'accepted', 'posted');" +
    " UPDATE payments SET status = 'refunded' WHERE status IN ('payout_due', 'refund_due', 'paid', 'pending'); DELETE FROM refund_attempts; DELETE FROM admin_seen");
  const S = await token('mail-seller', 'mail-seller@example.com');
  const Y = await token('mail-buyer', 'mail-buyer@example.com');
  for (const t of [S, Y]) await call('GET', '/api/me', t);
  const NOW = Date.now();
  const ago = (days) => new Date(NOW - days * 86400000).toISOString();
  const order = (id, status, price, pay, days = 1) => {
    db.prepare("INSERT INTO copies (id, book_id, uid, price, status, created_at, updated_at) VALUES (?, 'hkpl-2025:1', 'mail-seller', ?, 'reserved', ?, ?)").run('c-' + id, price, ago(days), ago(days));
    db.prepare("INSERT INTO requests (id, copy_id, book_id, buyer_uid, seller_uid, status, created_at, updated_at) VALUES (?, ?, 'hkpl-2025:1', 'mail-buyer', 'mail-seller', ?, ?, ?)").run(id, 'c-' + id, status, ago(days), ago(days));
    if (pay) db.prepare("INSERT INTO payments (id, request_id, buyer_uid, seller_uid, amount, status, created_at, updated_at) VALUES (?, ?, 'mail-buyer', 'mail-seller', ?, ?, ?, ?)").run('p-' + id, id, price, pay, ago(days), ago(days));
  };
  const dot = async (t = K) => (await call('GET', '/api/me/news', t)).json.admin;
  const is = (d, open, fresh) => d.open === open && d.fresh === fresh;
  const lookAt = (until) => call('POST', '/api/admin/seen', K, { until });

  check('nothing waits on 管理', is(await dot(), 0, 0), await dot());
  db.prepare("INSERT INTO reports (id, uid, kind, target, about_uid, reason, created_at) VALUES ('m1', 'mail-buyer', 'user', 'mail-seller', 'mail-seller', 'other', ?)").run(ago(1));
  order('m-owed', 'received', 50, 'payout_due');
  check('a report and money owed do, and are new', is(await dot(), 2, 2), await dot());
  check('members hear nothing of it', await dot(S) === undefined && (await call('POST', '/api/admin/seen', S, {})).status === 403);
  const { until } = (await call('GET', '/api/me', K)).json.user;
  let r = await lookAt(until);
  check('once looked at they wait, but are not new', is(r.json.admin, 2, 0) && is(await dot(), 2, 0), r);
  await lookAt(ago(5));
  check('an older look does not bring them back', is(await dot(), 2, 0), await dot());
  db.prepare("INSERT INTO publisher_claims (id, uid, publisher, note, created_at) VALUES ('m2', 'mail-buyer', '商務', 'x', ?)").run(new Date(Date.now() + 1000).toISOString());
  check('what comes later is new', is(await dot(), 3, 1), await dot());
  await lookAt('9999');
  db.prepare("UPDATE publisher_claims SET created_at = ? WHERE id = 'm2'").run(new Date(Date.now() + 1000).toISOString());
  check('nobody can look into the future', is(await dot(), 3, 1), await dot());
  order('m-back', 'cancelled', 60, 'refund_due');
  const refund = (status) => db.prepare("INSERT OR REPLACE INTO refund_attempts (payment_id, refund_id, status, at) VALUES ('p-m-back', 'rf', ?, ?)").run(status, new Date(Date.now() + 1000).toISOString());
  refund('RECEIVED');
  check('a refund under way needs nobody', is(await dot(), 3, 1), await dot());
  refund('FAILED');
  check('one that failed does, from then on', is(await dot(), 4, 2), await dot());
  order('m-stale', 'posted', 70, 'paid', 15);
  check('so does a book nobody confirmed in 14 days', (await dot()).open === 5, await dot());

  order('m-free', 'accepted', 0);
  order('m-paid', 'accepted', 80, 'paid');
  order('m-unpaid', 'accepted', 90, 'pending');
  const box = [];
  env.EMAIL = { send: async (m) => { box.push(m); return { messageId: 'x' }; } };
  const eight = Date.parse('2027-01-05T00:00:00Z');
  const run = (at) => worker.scheduled({ scheduledTime: at }, env).then(() => '', (err) => err.message);
  const outside = env.__fetch;
  const totals = [];
  let posthog = 200;
  env.__fetch = async (url, init) => {
    if (!String(url).startsWith('https://us.i.posthog.com/')) return outside(url, init);
    if (posthog === 200) totals.push(JSON.parse(init.body).batch);
    return new Response('{}', { status: posthog });
  };
  const to = (who) => box.filter((m) => m.to === who + '@example.com');
  check('the daily email goes out', await run(eight) === '' && box.length === 3, box);
  const [sold] = to('mail-seller');
  check('to a seller with books to post, and not the unpaid one', /m-free/.test(sold.text) && /m-paid/.test(sold.text) && !/m-unpaid|m-stale|管理/.test(sold.text) && sold.subject === '你有 2 項待辦事項', sold);
  check('to a buyer with a book to confirm', /m-stale/.test(to('mail-buyer')[0].text) && /已收到/.test(to('mail-buyer')[0].html) && !/m-paid/.test(to('mail-buyer')[0].text), to('mail-buyer'));
  check('to the admin, with what waits', /舉報：1 項/.test(to('k')[0].text) && /待轉賬／退款：3 項/.test(to('k')[0].text) && to('k')[0].subject === '你有 5 項待辦事項', to('k'));
  check('from the shop\'s own address', box.every((m) => m.from.email === 'staff@justbooks.store'));
  {
    const [days] = totals;
    const last = days[days.length - 1];
    const p = last.properties;
    const one = (sql) => Object.values(db.prepare(sql).get())[0];
    check('so do the totals of every day that ended', totals.length === 1 && p.day === '2027-01-04' && last.timestamp === '2027-01-04T04:00:00.000Z' && new Set(days.map((d) => d.uuid)).size === days.length, last);
    check('which are those of the database', p.members === one("SELECT COUNT(*) FROM users WHERE status = 'active'") && p.books === one('SELECT COUNT(*) FROM books') &&
      p.for_sale === one("SELECT COUNT(*) FROM copies WHERE status = 'available'") && p.shelf_books === one('SELECT COUNT(*) FROM shelves') && p.members > 0, p);
    const sum = (key) => days.reduce((n, d) => n + d.properties[key], 0);
    check('each order counts on one day', sum('orders') === one("SELECT COUNT(*) FROM requests WHERE created_at LIKE '202_-%'") && sum('members_new') === p.members, [sum('orders'), sum('members_new')]);
    check('sales are what sellers are owed or were paid', sum('sales_hkd') === one("SELECT SUM(amount) FROM payments WHERE status IN ('payout_due', 'paid_out') AND released_at <> ''"), sum('sales_hkd'));
    check('only the last day has what has no history', days.every((d) => ('books' in d.properties) === (d === last)));
    check('and nothing but numbers leaves', days.every((d) => Object.entries(d.properties).every(([k, v]) => k === 'day' || k[0] === '$' || typeof v === 'number')));
  }
  await run(eight + 60000);
  check('once a day', box.length === 3 && totals.length === 1, box.length);
  db.exec("UPDATE requests SET status = 'cancelled' WHERE id IN ('m-free', 'm-paid')");
  db.exec("UPDATE users SET status = 'suspended' WHERE uid = 'mail-buyer'");
  posthog = 500;
  check('a day PostHog did not take fails the run', /PostHog said 500/.test(await run(eight + 86400000)) && totals.length === 1);
  posthog = 200;
  await run(eight + 86400000);
  check('and goes with the next run', totals.length === 2 && totals[1].map((d) => d.properties.day).join() === '2027-01-05', totals[1]);
  check('and not once there is nothing to do, or to a suspended member', box.length === 4 && to('k').length === 2, box.length);

  env.EMAIL.send = async () => { throw Object.assign(new Error('no'), { code: 'E_SENDER_DOMAIN_NOT_AVAILABLE' }); };
  const said = await run(eight + 2 * 86400000);
  check('a refused send fails the run, without an address in it', /E_SENDER_DOMAIN_NOT_AVAILABLE/.test(said) && !/@/.test(said), said);
  env.EMAIL.send = async (m) => { box.push(m); };
  await run(eight + 2 * 86400000);
  check('and can be tried again that day', box.length === 5, box.length);
  delete env.EMAIL;
  env.__fetch = outside;
  env.OPEN_SIGNUP = '';
}

/* ---- magazines: a barcode names an ISSN, and perhaps one issue */
{
  const M = await token('issn-m', 'issn-m@example.com');
  await call('POST', '/api/me', M, { name: '期刊讀者' });
  const add = (tok, more) => call('POST', '/api/books', tok, { publisher: '時間社', ...more });
  const find = async (q) => (await call('GET', '/api/search?q=' + encodeURIComponent(Tokenize.matchExpression(q)))).json;
  const titles = async (q) => (await find(q)).rows.map((x) => x.title).sort().join();
  const one = (await add(K, { title: '時間誌 29', isbn: '977-2415438-29-7' })).json.book;
  await add(K, { title: '時間誌 30', isbn: '9772415438303' });
  await add(K, { title: '紙誌 1', isbn: '977270899400401' });
  await add(K, { title: '紙誌 2', issn: '9772708994004' });
  const full = (await call('GET', '/api/record?key=' + encodeURIComponent(one.id))).json.full;
  check('a magazine\'s number is kept as its ISSN, not as an ISBN', one.isbn === '' && full.issn === '2415-4385' && full.barcode === '9772415438297', full);
  check('its barcode finds that issue', await titles('9772415438297') === '時間誌 29', await titles('9772415438297'));
  check('the ISSN finds them all', await titles('2415-4385') === '時間誌 29,時間誌 30' && await titles('ISSN 2415-4385') === '時間誌 29,時間誌 30', await titles('2415-4385'));
  check('so does a barcode of another issue', await titles('9772415438006') === '時間誌 29,時間誌 30', await titles('9772415438006'));
  check('issues with one barcode are told apart by the digits beside it', await titles('9772708994004') === '紙誌 1,紙誌 2' && await titles('977270899400401') === '紙誌 1');
  const all = await find('2415-4385');
  check('with a total, and counts of these alone', all.total === 2 && all.facets.publisher.length === 1 && all.facets.publisher[0].n === 2, all.facets);
  check('the scanner gets the same', (await call('GET', '/api/search?facets=0&held=off&q=' + encodeURIComponent('"9772415438297"'))).json.rows.length === 1);
  check('a number nobody has finds nothing', (await find('3006-1415')).total === 0);
  check('the barcode of one issue is an address of it', (await call('GET', '/api/record?key=9772415438297')).json.row.id === one.id && (await call('GET', '/api/record?key=9772708994004')).json.row === null);
  check('a wrong one is refused', (await add(K, { title: '錯', issn: '2415-4386' })).status === 400 && (await add(K, { title: '錯', isbn: '9772415438298' })).status === 400);

  const old = (await add(K, { title: '舊誌 5' })).json.book.id;
  const fix = (id, change) => call('PATCH', '/api/books/' + encodeURIComponent(id), K, change);
  let d = await fix(old, { isbn: '9772957400004' });
  check('one without can be given it', d.status === 200 && d.json.fields.isbn === '9772957400004' && !d.json.isbn_fixed && await titles('2957-4005') === '舊誌 5', d);
  check('which its record shows', (await call('GET', '/api/record?key=' + encodeURIComponent(old))).json.full.issn === '2957-4005');
  d = await fix(old, { isbn: '' });
  check('and have it taken away', d.status === 200 && (await find('2957-4005')).total === 0, d);
  db.exec("INSERT INTO books (rowid, id, dataset, title, title_display, isbn, publisher) VALUES (7700, 'hkpl-2019:m', 'hkpl-2019', '登記誌', '登記誌', '', '時間社')");
  db.exec("INSERT INTO issns VALUES ('hkpl-2019:m', '2617-1007', '')");
  check('an imported one is found by its ISSN', await titles('9772617100008') === '登記誌');
  await fix('hkpl-2019:m', { isbn: '2519-6111' });
  d = (await call('GET', '/api/record?key=hkpl-2019%3Am')).json;
  check('and corrected', d.issn.issn === '2519-6111' && !d.corrected.includes('issn') && await titles('2519-6111') === '登記誌' && (await find('2617-1007')).total === 0, d);
  const told = (await call('GET', '/api/corrections?after=')).json.corrections.find(([id]) => id === 'hkpl-2019:m');
  check('which is not a column for the builder', told && !('issn' in told[1]), told);
  await call('POST', '/api/admin/uncorrect', K, { id: 'hkpl-2019:m' });
  check('undoing it puts back the source\'s', await titles('2617-1007') === '登記誌' && (await find('2519-6111')).total === 0);

  const before = (await add(K, { title: 'SAMPLE 樣本 29' })).json.book.id;
  db.prepare('DELETE FROM book_numbers WHERE id = ?').run(before);
  db.prepare('INSERT INTO book_numbers (n, id) VALUES (146372, ?)').run(before);
  for (let i = 0; i < 2; i++) db.exec(fs.readFileSync(path.join(root, 'tools', 'd1', 'known-issns.sql'), 'utf8'));
  check('a magazine listed before this has its number', /SAMPLE/.test(await titles('9772415438297')) &&
    (await call('GET', '/api/record?key=na00146372')).json.full.barcode === '9772415438297');
}

const revs = db.prepare('SELECT COUNT(*) AS n FROM revisions').get().n;
check('every write left a revision', revs >= 12, revs);

const strays = [...stepped.values()].filter(([machine, from, to]) => {
  try { return (from === null ? start(machine, to) : step(machine, from, to)) !== to; } catch { return true; }
});
check('every state the Worker wrote is a step in states.js', stepped.size > 0 && !strays.length, strays);

console.log(failures ? '\n' + failures + ' failed' : '\nall passed');
process.exit(failures ? 1 : 0);
