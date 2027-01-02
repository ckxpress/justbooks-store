// A backup of a made-up shop, and back again. Run: npm run test:backup (Node 22.13+).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { d1, exportTo } from './export.mjs';
import { restore } from './restore.mjs';
import { LEFT_OUT } from './tables.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-test-'));
let failed = 0;
const check = (what, ok) => { console.log((ok ? '✓ ' : '✗ ') + what); if (!ok) failed++; };

const live = new DatabaseSync(':memory:');
for (const f of ['schema.sql', 'docs.sql', 'editions.sql', 'publishers.sql', 'authors.sql', 'marketplace.sql']) live.exec(fs.readFileSync(path.join(root, 'tools/d1', f), 'utf8'));
// Made by hand in the live database, so this repository does not know of them.
live.exec('CREATE TABLE "made by hand" (a TEXT PRIMARY KEY, n REAL) WITHOUT ROWID; CREATE VIEW by_hand AS SELECT a FROM "made by hand";');
const put = (table, row) => live.prepare('INSERT INTO "' + table + '" (' + Object.keys(row).map((c) => '"' + c + '"').join(',') + ') VALUES (' + Object.keys(row).map(() => '?').join(',') + ')').run(...Object.values(row));

const at = '2027-01-02T00:00:00.000Z';
put('users', { uid: 'u1', email: 'a@example.com', name: "O'Neil 陳大文 🦊", bio: 'line one\nline two\r\n"quoted"; -- not a comment', created_at: at, updated_at: at });
put('users', { uid: 'u2', email: 'b@example.com', name: '', status: 'suspended', created_at: at, updated_at: at });
put('users', { uid: 'u3', email: null, status: 'deleted', created_at: at, updated_at: at });
const big = Buffer.alloc(300000, 7).toString('base64');
put('covers', { id: 'c1', book: 'x', uid: 'u1', kind: 'member', large: big, small: '', at });
put('covers', { id: 'c2', book: 'x', uid: 'u1', kind: 'member', large: '🦊'.repeat(40000) + "'".repeat(40000), small: '書'.repeat(40000), at });
for (let i = 0; i < 6000; i++) put('book_numbers', { n: i * 3 + 1, id: 'hk:' + i });
put('book_numbers', { n: 90001, id: 'last' });
for (let i = 0; i < 60; i++) put('made by hand', { a: 'k' + i, n: i / 7 });
put('revisions', { uid: 'u1', action: 'x', target: 'y', before: null, after: 'a\0b', at });
const book = (rowid, id, title) => put('books', { rowid, id, dataset: id.split(':')[0], title, authors: '西西', isbn: '', cover: '' });
book(1, 'hk:1', '我城');
book(500000000001, 'open-library:1', 'Nobody has this');
book(500000000002, 'open-library:2', 'On a shelf');
book(1000000000000, 'community:1', '會員加的書');
put('shelves', { uid: 'u1', book_id: 'open-library:2', price: 80.5, added_at: at });
put('shelves', { uid: 'u1', book_id: 'community:1', price: null, added_at: at });
put('signin_codes', { id_hash: 'h', email: 'a@example.com', code_hash: 'c', tries: 0, created_at: at, expires_at: at });

// Cloudflare's API, over that database. The third answer is an error.
let asked = 0;
const send = async (url, init) => {
  const { sql } = JSON.parse(init.body);
  if (!/^SELECT /.test(sql)) throw new Error('the export may only read: ' + sql);
  if (++asked === 3) return new Response('{"success":false,"errors":[{"code":7500,"message":"secret"}]}', { status: 500 });
  return Response.json({ success: true, result: [{ results: live.prepare(sql).all() }] });
};
const file = path.join(tmp, 'b.ndjson.gz');
await exportTo(file, d1('acc', 'db', 'token', send, 1));
const text = zlib.gunzipSync(fs.readFileSync(file)).toString();
check('sign-in codes are not in it', !text.includes('"signin_codes"'));
check('the catalogue in git is not in it', !text.includes('我城') && !text.includes('Nobody has this'));
check('only the owner can read the file', (fs.statSync(file).mode & 0o077) === 0);
for (const name of LEFT_OUT) if (!live.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(name)) check('left out, but no such table: ' + name, false);

const dir = path.join(tmp, 'out');
const done = await restore(file, dir);
const back = new DatabaseSync(path.join(dir, 'members.db'));
const same = (sql) => JSON.stringify(live.prepare(sql).all()) === JSON.stringify(back.prepare(sql).all());
const tables = live.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'books%'").all().map((r) => r.name).filter((n) => !LEFT_OUT.has(n));
const differ = tables.filter((t) => !same('SELECT * FROM "' + t + '" ORDER BY 1, 2'));
check(tables.length + ' tables come back the same' + (differ.length ? ', not ' + differ : ''), !differ.length);
check('views and indexes come back', same("SELECT type, name FROM sqlite_master WHERE type = 'view' OR (type = 'index' AND name LIKE 'idx_%' AND name <> 'idx_id' AND tbl_name IN ('covers', 'users', 'payments', 'author_claims')) ORDER BY name"));
check('members\' books and the one on a shelf come back', back.prepare('SELECT group_concat(id) AS ids FROM (SELECT id FROM books ORDER BY rowid)').get().ids === 'open-library:2,community:1');
check('and are found by search', back.prepare("SELECT rowid FROM books_fts WHERE books_fts MATCH '\"會員\"'").all().length === 1);
check('the next number follows the last', back.prepare("INSERT INTO book_numbers (id) VALUES ('new') RETURNING n").get().n === 90002);
const files = fs.readdirSync(path.join(dir, 'sql')).map((f) => path.join(dir, 'sql', f));
check('no statement is over 100 KB', files.every((f) => fs.readFileSync(f, 'utf8').split(/;\n/).every((s) => Buffer.byteLength(s) < 100000)));
const before = JSON.stringify(back.prepare('SELECT * FROM covers').all());
for (const f of files) back.exec(fs.readFileSync(f, 'utf8'));
check('the files can be run twice', before === JSON.stringify(back.prepare('SELECT * FROM covers').all()) &&
  back.prepare("SELECT rowid FROM books_fts WHERE books_fts MATCH '\"會員\"'").all().length === 1);
check('sign-ins keep their ids', JSON.stringify(JSON.parse(fs.readFileSync(path.join(dir, 'firebase-users.json'), 'utf8')).users.map((u) => [u.localId, u.disabled])) === '[["u1",false],["u2",true]]');
check('every row was counted', done.rows === text.trim().split('\n').length - 2);

const fails = async (run) => { try { await run(); return ''; } catch (err) { return err.message; } };
const cut = path.join(tmp, 'cut.ndjson.gz');
fs.writeFileSync(cut, zlib.gzipSync(text.trim().split('\n').slice(0, -1).join('\n')));
check('a file cut short is refused', /cut short/.test(await fails(() => restore(cut, path.join(tmp, 'cut')))));
const refused = await fails(() => exportTo(path.join(tmp, 'no'), d1('acc', 'db', 'token', async () => new Response('{"errors":[{"code":10000,"message":"secret"}]}', { status: 403 }), 1)));
check('an error says the code, not the message', /403, code 10000/.test(refused) && !/secret/.test(refused));

fs.rmSync(tmp, { recursive: true, force: true });
if (failed) { console.error(failed + ' failed'); process.exit(1); }
