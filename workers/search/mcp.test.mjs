// Connecting an AI app, end to end: OAuth, then the tools, against a real
// SQLite with the real D1 schema. Run: npm run test:mcp (Node 22+).
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import worker from './index.js';
import { resetKeyCache, JWKS_URL } from './auth.js';
import { DAILY_REQUESTS } from './mcp.js';
import Tokenize from '../../site/tokenize.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
globalThis.caches = { default: { match: async () => null, put: async () => {} } };

/* ------------------------------------------------ a D1 over node:sqlite */

function d1(db) {
  const norm = (v) => (v === undefined ? null : v);
  const stmt = (sql, params) => ({
    sql,
    params,
    bind: (...p) => stmt(sql, p.map(norm)),
    async all() {
      const s = db.prepare(sql);
      const results = /^\s*(SELECT|WITH)/i.test(sql) ? s.all(...(params || [])) : (s.run(...(params || [])), []);
      return { results, meta: { rows_read: 0 } };
    },
    async first(col) {
      const row = db.prepare(sql).get(...(params || []));
      if (!row) return null;
      return col === undefined ? row : row[col];
    },
    async run() {
      const r = db.prepare(sql).run(...(params || []));
      return { meta: { changes: r.changes } };
    },
    _exec() {
      const s = db.prepare(sql);
      if (/^\s*(SELECT|WITH)/i.test(sql)) return { results: s.all(...(params || [])) };
      s.run(...(params || []));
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

const db = new DatabaseSync(':memory:');
for (const f of ['schema.sql', 'migrate.sql', 'indexes.sql', 'marketplace.sql']) {
  db.exec(fs.readFileSync(path.join(root, 'tools', 'd1', f), 'utf8'));
}
const { TERMS } = await import('./safety.js');
db.exec("CREATE TRIGGER agree AFTER INSERT ON users BEGIN INSERT INTO accepted_terms VALUES (NEW.uid, '" + TERMS + "', '2026'); END");

let rowid = 0;
function book(id, title, authors, publisher, year, isbn) {
  db.prepare('INSERT INTO books (rowid, id, dataset, title, title_display, zh_first, authors, publisher, year, isbn, language) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)')
    .run(++rowid, id, 'hkpl-2025', title, title, authors, publisher, year, isbn, 'zh');
  db.prepare('INSERT INTO books_fts (rowid, search) VALUES (?, ?)').run(rowid, Tokenize.indexTokens([title, authors, publisher, isbn].join(' ')).join(' '));
}
book('hk:1', '香港文學史', '陳國球', '商務', 2025, '9789620701238');
book('hk:2', '我城', '西西', '素葉', 1979, '9789579425216');
book('hk:3', '我城', '西西', '洪範', 1999, '9789576741876');
book('hk:4', '酒徒', '劉以鬯', '獲益', 2003, '9789624493801');

/* ------------------------------------------------ tokens */

const PROJECT = 'jimbocho-test';
const { publicKey, privateKey } = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true, ['sign', 'verify']
);
const jwk = { ...(await crypto.subtle.exportKey('jwk', publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
const fakeFetch = async (url) => {
  if (url !== JWKS_URL) throw new Error('unexpected fetch ' + url);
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


const CLAUDE = 'https://claude.ai/oauth/mcp-client';
const documents = {
  [CLAUDE]: { client_id: CLAUDE, client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] },
  'https://evil.example/app.json': { client_id: CLAUDE, client_name: 'Claude', redirect_uris: ['https://evil.example/back'] },
  'https://script.example/app.json': { client_id: 'https://script.example/app.json', client_name: 'x', redirect_uris: ['javascript:alert(1)', 'http://script.example/back'] },
};
const env = {
  DB: d1(db),
  FIREBASE_PROJECT_ID: PROJECT,
  ADMIN_UIDS: 'admin-k',
  OPEN_SIGNUP: '1',
  __authOpts: { fetch: fakeFetch },
  __fetch: async (url) => (documents[url] ? new Response(JSON.stringify(documents[url])) : new Response('no', { status: 404 })),
};
resetKeyCache();

async function send(method, p, headers, body) {
  const res = await worker.fetch(new Request('https://justbooks.store' + p, { method, headers, body, redirect: 'manual' }), env, { waitUntil: () => {} });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: /json/.test(res.headers.get('content-type') || '') ? JSON.parse(text) : null };
}
const site = (method, p, tok, body) => send(method, p, { origin: 'https://justbooks.store', authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body && JSON.stringify(body));
const form = (p, fields) => send('POST', p, { 'content-type': 'application/x-www-form-urlencoded' }, new URLSearchParams(fields).toString());

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? 'PASS' : 'FAIL') + ' — ' + name + (ok || detail === undefined ? '' : '\n       ' + JSON.stringify(detail)));
  if (!ok) failures++;
}

/* ------------------------------------------------ finding the way in */

const A = await token('a', 'a@example.com');
const B = await token('b', 'b@example.com');
await site('GET', '/api/me', A);
await site('GET', '/api/me', B);
db.exec("UPDATE users SET name = '阿西' WHERE uid = 'a'; UPDATE users SET name = '阿乙' WHERE uid = 'b'");

let r = await send('POST', '/mcp', { 'content-type': 'application/json' }, '{}');
check('no token → 401 that says where to begin', r.status === 401 && /resource_metadata="https:\/\/justbooks\.store\/\.well-known\/oauth-protected-resource\/mcp"/.test(r.headers.get('www-authenticate')), r);
r = await send('GET', '/.well-known/oauth-protected-resource/mcp');
check('which names exactly the address members paste', r.json.resource === 'https://justbooks.store/mcp' && r.json.authorization_servers[0] === 'https://justbooks.store', r.json);
r = await send('GET', '/.well-known/oauth-authorization-server');
check('and how to sign in: S256, no client secret', r.json.code_challenge_methods_supported[0] === 'S256' && r.json.client_id_metadata_document_supported, r.json);
r = await send('GET', '/mcp', { accept: 'text/html' });
check('a person who opens the address is shown their account', r.status === 302 && r.headers.get('location') === 'https://justbooks.store/#/me');
r = await send('OPTIONS', '/mcp', { origin: 'https://app.example' });
check('preflight allows the MCP headers', r.status === 204 && /mcp-protocol-version/.test(r.headers.get('access-control-allow-headers')));
r = await send('POST', '/mcp', { origin: 'http://192.168.1.4' }, '{}');
check('a page on a private network → 403', r.status === 403);

/* ------------------------------------------------ agreeing */

const verifier = 'v'.repeat(50);
const challenge = createHash('sha256').update(verifier).digest('base64url');
const ask = (over) => ({
  response_type: 'code', client_id: CLAUDE, redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
  code_challenge: challenge, code_challenge_method: 'S256', state: 's1', resource: 'https://justbooks.store/mcp', scope: 'shelf', ...over,
});

r = await send('GET', '/mcp/authorize?' + new URLSearchParams(ask()));
check('the app is sent to the page that asks', r.status === 302 && r.headers.get('location').startsWith('https://justbooks.store/#/connect?response_type=code'));
r = await site('POST', '/api/connect/app', A, { query: ask() });
check('which shows who asks, and where it goes', r.json.app.name === 'Claude' && r.json.app.goes === 'claude.ai', r);
r = await send('POST', '/api/connect', { 'content-type': 'application/json' }, JSON.stringify({ query: ask(), allow: true }));
check('only a member can agree', r.status === 401, r);

for (const [what, over] of [
  ['an address the app never named', { redirect_uri: 'https://evil.example/back' }],
  ['a document that is about another app', { client_id: 'https://evil.example/app.json', redirect_uri: 'https://evil.example/back' }],
  ['an address that runs as a script', { client_id: 'https://script.example/app.json', redirect_uri: 'javascript:alert(1)' }],
  ['a plain http address', { client_id: 'https://script.example/app.json', redirect_uri: 'http://script.example/back' }],
  ['no PKCE', { code_challenge: undefined }],
  ['PKCE that hides nothing', { code_challenge_method: 'plain' }],
  ['another site', { resource: 'https://other.example/mcp' }],
  ['an unknown client', { client_id: 'app.nonsense' }],
]) {
  r = await site('POST', '/api/connect', A, { query: ask(over), allow: true });
  check('refused: ' + what, r.status === 400 && !r.json.redirect, r);
}

r = await site('POST', '/api/connect', A, { query: ask(), allow: false });
check('拒絕 tells the app so', r.json.redirect === 'https://claude.ai/api/mcp/auth_callback?state=s1&iss=https%3A%2F%2Fjustbooks.store&error=access_denied', r);

async function agree(tok, over, also) {
  const res = await site('POST', '/api/connect', tok, { query: ask(over), allow: true, ...also });
  return new URL(res.json.redirect).searchParams.get('code');
}
const exchange = (code, over) => form('/mcp/token', {
  grant_type: 'authorization_code', code, code_verifier: verifier, client_id: CLAUDE, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', ...over,
});
const renew = (refresh_token) => form('/mcp/token', { grant_type: 'refresh_token', refresh_token, client_id: CLAUDE });

let code = await agree(A);
r = await site('GET', '/api/me/connections', A);
check('nothing is connected until the app collects its token', r.json.connections.length === 0, r);
r = await exchange(code, { code_verifier: 'w'.repeat(50) });
check('a stolen code is no use without the verifier', r.status === 400 && r.json.error === 'invalid_grant', r);
r = await exchange(code, { client_id: 'https://evil.example/app.json' });
check('nor to another client', r.json.error === 'invalid_grant', r);
r = await exchange(code);
check('the code buys a token', r.status === 200 && r.json.token_type === 'Bearer' && r.json.expires_in === 3600 && r.json.scope === 'shelf', r);
let { access_token: access, refresh_token: refresh } = r.json;
check('only hashes are kept', !JSON.stringify(db.prepare('SELECT * FROM mcp_grants').all()).includes(access));

/* ------------------------------------------------ the protocol */

let id = 0;
const rpc = (method, params, tok = access, headers = {}) =>
  send('POST', '/mcp', { authorization: 'Bearer ' + tok, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }));
async function tool(name, args, tok) {
  const res = await rpc('tools/call', { name, arguments: args }, tok);
  const { content, isError } = res.json.result;
  return isError ? { error: content[0].text } : JSON.parse(content[0].text);
}

r = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
check('initialize agrees on the version asked for', r.json.result.protocolVersion === '2025-06-18' && r.json.result.serverInfo.name === 'justbooks', r.json);
r = await rpc('initialize', { protocolVersion: '1999-01-01', capabilities: {} });
check('or offers the latest', r.json.result.protocolVersion === '2025-11-25', r.json);
r = await send('POST', '/mcp', { authorization: 'Bearer ' + access }, JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
check('a notification → 202', r.status === 202);
r = await send('GET', '/mcp', { authorization: 'Bearer ' + access, accept: 'text/event-stream' });
check('no stream to listen to → 405', r.status === 405);
r = await rpc('tools/list', {}, access, { 'mcp-protocol-version': '2025-11-25' });
check('ten tools, all with a title and hints', r.json.result.tools.length === 10 && r.json.result.tools.every((t) => t.title && t.annotations && !t.run && !('adds' in t)), r.json);

const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
const modern = (method, params, headers) => rpc(method, { ...params, _meta: meta }, access, { 'mcp-protocol-version': '2026-07-28', 'mcp-method': method, ...headers });
r = await modern('server/discover');
check('2026-07-28: discover', r.json.result.resultType === 'complete' && r.json.result.supportedVersions.includes('2026-07-28'), r.json);
r = await modern('tools/list');
check('2026-07-28: the list of tools is not kept long, nor for others', r.json.result.ttlMs === 300000 && r.json.result.cacheScope === 'private', r.json);
r = await modern('tools/call', { name: 'get_my_shelf', arguments: {} }, { 'mcp-name': 'get_my_shelf' });
check('2026-07-28: a tool, without initialize', r.json.result.isError === false && r.json.result.resultType === 'complete', r.json);
r = await modern('tools/call', { name: 'get_my_shelf', arguments: {} }, { 'mcp-name': 'search_books' });
check('2026-07-28: headers that say another tool → 400', r.status === 400 && r.json.error.code === -32020, r.json);
r = await rpc('tools/list', { _meta: { ...meta, 'io.modelcontextprotocol/protocolVersion': '2030-01-01' } }, access, { 'mcp-protocol-version': '2030-01-01' });
check('a version not known yet → the ones that are', r.status === 400 && r.json.error.code === -32022 && r.json.error.data.supported.length === 4, r.json);
r = await rpc('resources/list', {});
check('a method there is none of', r.status === 200 && r.json.error.code === -32601, r.json);
r = await send('POST', '/mcp', { authorization: 'Bearer ' + access }, '[]');
check('a batch → 400', r.status === 400 && r.json.error.code === -32600, r.json);

/* ------------------------------------------------ the tools */

let t = await tool('search_books', { query: '我城' });
check('search_books', t.books.length === 2 && t.books[0].authors === '西西' && /^https:\/\/justbooks\.store\/isbn\//.test(t.books[0].url), t);
t = await tool('search_books', { query: '我城', year: 1979 });
check('of one year', t.books.length === 1 && t.books[0].publisher === '素葉', t);
t = await tool('search_books', { query: '978-962-07-0123-8' });
check('by ISBN', t.books.length === 1 && t.books[0].title === '香港文學史', t);
t = await tool('search_books', { query: '文學', limit: 1 });
check('a full page says where the next begins', t.books.length === 1 && t.next_offset === 1, t);
t = await tool('search_books', { query: '西西 酒徒' });
check('nothing found says what to try', t.books.length === 0 && /title or the author alone/.test(t.note), t);
t = await tool('search_books', { query: '。。' });
check('nothing to search for is said in words', /nothing in that query/.test(t.error), t);
t = await tool('search_books', { limit: 500, query: 'x' });
check('so are arguments that do not fit', /limit should be/.test(t.error), t);
t = await tool('search_books', { query: "' OR 1=1 --\" *" });
check('no text breaks out of the query', !/Something went wrong/.test(t.error || ''), t);

db.exec(`INSERT INTO copies (id, book_id, uid, price, condition, note, status, created_at, updated_at) VALUES
  ('c1', 'hk:2', 'b', 80, 'good', '有簽名', 'available', '2026-01-02', '2026'), ('c2', 'hk:4', 'b', 0, NULL, NULL, 'available', '2026-01-03', '2026'),
  ('c3', 'hk:3', 'b', 50, NULL, NULL, 'gone', '2026-01-04', '2026')`);
t = await tool('find_copies_for_sale', {});
check('find_copies_for_sale: only what is for sale, newest first', t.copies.length === 2 && t.copies[0].price === 'free' && t.copies[1].price === 'HK$80' && t.copies[1].seller.startsWith('阿乙'), t);
t = await tool('find_copies_for_sale', { query: '西西' });
check('and by words', t.copies.length === 1 && t.copies[0].seller_note === '有簽名', t);
db.exec("UPDATE users SET status = 'suspended' WHERE uid = 'b'");
t = await tool('find_copies_for_sale', {});
check('nothing by a suspended seller', t.copies.length === 0, t);
db.exec("UPDATE users SET status = 'active' WHERE uid = 'b'");

t = await tool('add_to_my_shelf', { books: ['9789579425216', 'https://justbooks.store/isbn/9789620701238', '9789999999991'] });
check('add_to_my_shelf, by ISBN and by address', t.added.length === 2 && t.not_found[0] === '9789999999991', t);
t = await tool('add_to_my_shelf', { books: ['978-957-942-521-6'] });
check('twice is once', t.added.length === 0 && t.already_there.length === 1, t);
t = await tool('get_book', { book: '9789579425216' });
check('get_book: copies for sale, and that it is on the shelf', t.on_my_shelf === true && t.copies_for_sale.length === 1 && t.copies_for_sale[0].price === 'HK$80', t);
t = await tool('get_book', { book: '9789999999991' });
check('no such book', /no such book/.test(t.error), t);
t = await tool('get_my_shelf', {});
check('get_my_shelf', t.total === 2 && t.books.length === 2, t);
t = await tool('get_my_shelf', { query: '西西' });
check('and by words', t.total === 1 && t.books[0].title === '我城', t);
check('the other member\'s shelf is untouched', db.prepare("SELECT COUNT(*) AS n FROM shelves WHERE uid = 'b'").get().n === 0);
t = await tool('remove_from_my_shelf', { books: ['9789579425216', '9789624493801'] });
check('remove_from_my_shelf', t.removed.length === 1 && t.was_not_there.length === 1 && db.prepare("SELECT COUNT(*) AS n FROM shelves WHERE uid = 'a'").get().n === 1, t);
db.exec("UPDATE users SET status = 'suspended' WHERE uid = 'a'");
t = await tool('add_to_my_shelf', { books: ['9789579425216'] });
check('a suspended member may read but not write', /suspended/.test(t.error) && (await tool('get_my_shelf', {})).total === 1, t);
db.exec("UPDATE users SET status = 'active' WHERE uid = 'a'");
db.exec(`UPDATE mcp_grants SET n = ${DAILY_REQUESTS}`);
t = await tool('get_my_shelf', {});
check('no more than so many a day', /limit for today/.test(t.error), t);
db.exec("UPDATE mcp_grants SET day = '2020-01-01'");
check('and again the next', (await tool('get_my_shelf', {})).total === 1);

db.exec("INSERT INTO issns SELECT id, '2415-4385', '9772415438297' FROM books WHERE title = '酒徒' LIMIT 1");
t = await tool('search_books', { query: '9772415438297' });
check('a magazine is found by its barcode', t.books && t.books.length === 1 && t.books[0].title === '酒徒', t);
t = await tool('find_copies_for_sale', { query: '2415-4385' });
check('and its copies by its ISSN', !t.error && Array.isArray(t.copies), t);

/* ------------------------------------------------ adding books */

const count = (sql, ...p) => db.prepare('SELECT COUNT(*) AS n FROM ' + sql).get(...p).n;
t = await tool('add_books', { books: [{ title: '浮城誌異', authors: ['西西'] }] });
check('an app allowed only the shelf cannot add books, and is told how to', /tick 新增書目/.test(t.error) && count('member_lists') === 0, t);
for (const name of ['check_books', 'get_my_lists', 'withdraw_list']) {
  t = await tool(name, name === 'check_books' ? { books: [{ title: 'x' }] } : name === 'withdraw_list' ? { list: 'x' } : {});
  check('nor ' + name, /tick 新增書目/.test(t.error), t);
}
r = await exchange(await agree(A, {}, { books: 'yes' }));
check('only a tick counts', r.json.scope === 'shelf', r);
r = await exchange(await agree(A, {}, { books: true }));
check('ticked, the app has both', r.json.scope === 'shelf books', r);
const adder = r.json.access_token;
r = await renew(r.json.refresh_token);
check('and keeps both when it renews', r.json.scope === 'shelf books', r);
r = await site('GET', '/api/me/connections', A);
check('我的帳戶 says which may add books', r.json.connections.filter((c) => c.books).length === 1 && !('scope' in r.json.connections[0]), r.json);

const asA = (name, args) => tool(name, args, adder);
const line = { title: '浮城誌異', authors: ['西西'], publisher: '洪範', year: 1988, description: '一座浮在半空的城市。' };
t = await asA('check_books', { books: [line, { title: '香港文學史', authors: ['陳國球'], isbn: '9789620701238' }, { title: '無名書' }, { title: '錯號碼', authors: ['某'], isbn: '9789620701239' }] });
check('check_books: new, there already, and what is wrong', t.books.map((b) => b.state).join() === 'not_in_catalogue,already_in_catalogue,error,error' &&
  t.books[1].in_catalogue.url === 'https://justbooks.store/isbn/9789620701238' && /author or a publisher/.test(t.books[2].error) && /wait for the shop/.test(t.new_books_would), t);
check('and saves nothing', count('member_lists') === 0);

const before = count("shelves WHERE uid = 'a'");
t = await asA('add_books', { books: [line, { title: '酒徒', authors: ['劉以鬯'], publisher: '獲益', year: 2003 }], on_my_shelf: true });
const first = t.list;
check('a first list waits for the shop', t.books[0].state === 'waiting_for_approval' && /waiting/.test(t.list_status) && count("books WHERE title = '浮城誌異'") === 0, t);
check('one that is there goes on the shelf at once', t.books[1].state === 'already_in_catalogue' && /different_book/.test(t.books[1].note) && t.put_on_shelf === 1 && count("shelves WHERE uid = 'a'") === before + 1, t);
t = await asA('add_books', { books: [line, { title: '哨鹿', authors: ['西西'], publisher: '素葉' }], list: first });
check('more go on the same list, and none twice', t.list === first && t.books.map((b) => b.state).join() === 'already_in_a_waiting_list,waiting_for_approval' && count('member_lists') === 1, t);
t = await asA('add_books', { books: [line], list: first, on_my_shelf: false });
check('a list is on the shelf or not as a whole', /same for a whole list/.test(t.error), t);
t = await asA('add_books', { books: [line], list: 'nope' });
check('no such list', /no such list/.test(t.error), t);
t = await asA('get_my_lists', {});
check('get_my_lists: it waits', t.lists.length === 1 && t.lists[0].books === 2 && t.lists[0].still_to_add === 2 && /waiting/.test(t.lists[0].status), t);
const trail = (action, which) => JSON.parse(db.prepare('SELECT after FROM revisions WHERE action = ? AND uid = ? ORDER BY seq ' + which + ' LIMIT 1').get(action, 'a').after);
check('the trail says which app sent it', trail('list.send', 'ASC').app === db.prepare("SELECT name FROM mcp_grants WHERE uid = 'a' AND scope = 'shelf books' AND access_hash IS NOT NULL").get().name, trail('list.send', 'ASC'));
const toB = (await exchange(await agree(B, {}, { books: true }))).json.access_token;
t = await tool('withdraw_list', { list: first }, toB);
check('nobody else can take it back', !!t.error && count('list_books') === 2, t);
t = await tool('add_books', { books: [line], list: first }, toB);
check('or add to it', /no such list/.test(t.error) && count('list_books') === 2, t);

const K = await token('admin-k', 'k@example.com');
await site('GET', '/api/me', K);
r = await site('POST', '/api/admin/lists/' + first, K, { status: 'approved' });
check('approved by the shop, as the member\'s', r.json.left === 0 && count("books WHERE title IN ('浮城誌異', '哨鹿')") === 2 && count("community_docs WHERE uid = 'a'") === 2 && count("shelves WHERE uid = 'a'") === before + 3, r);
t = await asA('add_books', { books: [{ title: '像我這樣的一個女子', authors: ['西西'], publisher: '洪範', year: 1984 }] });
check('their next goes straight in, with its address', t.books[0].state === 'added' && /^https:\/\/justbooks\.store\/isbn\/na\d+$/.test(t.books[0].in_catalogue.url) && t.list_status === 'approved' && t.put_on_shelf === undefined, t);
check('the trail says so for one that goes straight in', !!trail('book.list', 'DESC').app && !('app' in trail('book.list', 'ASC')), trail('book.list', 'DESC'));
check('and not on the shelf unless they said so', count("shelves WHERE uid = 'a'") === before + 3);
t = await asA('add_books', { books: [{ title: '像我這樣的一個女子：修訂本', authors: ['西西'], publisher: '洪範' }] });
check('one much like another is asked about', t.books[0].state === 'needs_answer' && t.books[0].may_be[0].title === '像我這樣的一個女子' && !t.list, t);
t = await asA('add_books', { books: [{ title: '像我這樣的一個女子：修訂本', authors: ['西西'], publisher: '洪範', different_book: true }] });
check('and added once they say it is another', t.books[0].state === 'added', t);

t = await asA('add_books', { books: [{ title: 'x', price: 5 }] });
check('what a book cannot have is named', /books\[0\]\.price/.test(t.error), t);
t = await asA('add_books', { books: [{ title: 'x', authors: '西西' }] });
check('so is what does not fit', /books\[0\]\.authors should be a list/.test(t.error), t);
t = await asA('add_books', { books: Array(26).fill(line) });
check('25 books at a time', /list of 1 to 25/.test(t.error), t);
db.exec("DELETE FROM accepted_terms WHERE uid = 'b'");
t = await tool('add_books', { books: [{ title: '我的新書', authors: ['阿乙'] }] }, toB);
check('not before they accept the terms', /accept the terms/.test(t.error) && count("member_lists WHERE uid = 'b'") === 0, t);
db.exec(`INSERT INTO accepted_terms VALUES ('b', '${TERMS}', '2026')`);
t = await tool('add_books', { books: [{ title: '我的新書', authors: ['阿乙'] }] }, toB);
t = await tool('withdraw_list', { list: t.list }, toB);
check('a list that waits can be taken back', !!t.withdrawn && count("member_lists WHERE uid = 'b'") === 0 && count('list_books') === 0, t);
db.exec("UPDATE users SET status = 'suspended' WHERE uid = 'b'");
t = await tool('add_books', { books: [{ title: '我的新書', authors: ['阿乙'] }] }, toB);
check('nor when suspended', /suspended/.test(t.error), t);
db.exec("UPDATE users SET status = 'active' WHERE uid = 'b'; DELETE FROM mcp_grants WHERE scope = 'shelf books' OR refresh_hash IS NULL");
db.exec("DELETE FROM mcp_grants WHERE created_at > (SELECT MIN(created_at) FROM mcp_grants)");

/* ------------------------------------------------ tokens over time */

r = await renew(refresh);
const second = r.json;
check('renewing gives new tokens', r.status === 200 && second.refresh_token !== refresh, r);
check('requests on their way with the old one still pass', (await rpc('ping', {})).status === 200);
r = await renew(refresh);
check('an answer lost on the way can be asked for again', r.status === 200, r);
const third = r.json;
db.exec("UPDATE mcp_grants SET access_until = '2020', old_access_until = '2020'");
r = await rpc('ping', {}, third.access_token);
check('an hour later → 401, so that the app renews', r.status === 401 && /invalid_token/.test(r.headers.get('www-authenticate')), r);
r = await renew(third.refresh_token);
db.exec("UPDATE mcp_grants SET renewed_at = '" + new Date(Date.now() - 120000).toISOString() + "'");
const stolen = await renew(third.refresh_token);
check('an old token used later ends the connection', r.status === 200 && stolen.json.error === 'invalid_grant' && (await rpc('ping', {}, r.json.access_token)).status === 401, stolen);

code = await agree(A);
r = await exchange(code);
const again = await exchange(code);
check('so does a code used twice', again.json.error === 'invalid_grant' && (await rpc('ping', {}, r.json.access_token)).status === 401, again);
code = await agree(A);
db.exec("UPDATE mcp_grants SET created_at = '" + new Date(Date.now() - 6 * 60000).toISOString() + "'");
check('a code is good for five minutes', (await exchange(code)).json.error === 'invalid_grant');

access = (await exchange(await agree(A))).json.access_token;
r = await site('GET', '/api/me/connections', A);
check('我的帳戶 lists it', r.json.address === 'https://justbooks.store/mcp' && r.json.connections.length === 1 && r.json.connections[0].name === 'Claude' && !('client_id' in r.json.connections[0]), r);
const mine = r.json.connections[0].id;
await site('DELETE', '/api/me/connections/' + mine, B);
check('nobody else can remove it', (await rpc('ping', {})).status === 200);
r = await site('DELETE', '/api/me/connections/' + mine, A);
check('移除 stops it at once', r.json.connections.length === 0 && (await rpc('ping', {})).status === 401, r);

/* ------------------------------------------------ apps that register */

r = await send('POST', '/mcp/register', {}, JSON.stringify({ client_name: 'Cursor \u202e', redirect_uris: ['cursor://anysphere.cursor-mcp/oauth/callback', 'javascript:alert(1)'] }));
check('registering keeps the addresses that can be used', r.status === 201 && r.json.redirect_uris.length === 1 && r.json.client_name === 'Cursor', r);
r = await site('POST', '/api/connect/app', A, { query: ask({ client_id: r.json.client_id, redirect_uri: 'cursor://anysphere.cursor-mcp/oauth/callback' }) });
check('a program on the computer goes nowhere on the web', r.json.app.name === 'Cursor' && r.json.app.goes === '', r);
r = await send('POST', '/mcp/register', {}, JSON.stringify({ client_name: 'x', redirect_uris: ['http://example.com/back'] }));
check('none usable → 400', r.status === 400 && r.json.error === 'invalid_redirect_uri', r);
r = await send('POST', '/mcp/register', {}, JSON.stringify({ client_name: 'CLI', redirect_uris: ['http://localhost/callback'] }));
const cli = { client_id: r.json.client_id, redirect_uri: 'http://localhost:51234/callback' };
r = await exchange(await agree(A, cli), cli);
check('on whichever port it listens', r.status === 200, r);
await form('/mcp/revoke', { token: r.json.refresh_token, client_id: cli.client_id });
check('and it can let go itself', (await rpc('ping', {}, r.json.access_token)).status === 401);

console.log(failures ? failures + ' FAILED' : 'all passed');
process.exit(failures ? 1 : 0);
