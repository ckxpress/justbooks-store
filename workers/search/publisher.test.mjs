// Publisher pages: what each address answers, and the page itself.
// Real SQLite, real schema. Run: npm run test:publishers
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import worker from './index.js';
import { publisherPage } from './page.js';
import job from '../../tools/d1/publishers.js';
import claims from '../../tools/d1/claims.js';
import names from '../../tools/publishers/names.js';
import Tokenize from '../../site/tokenize.js';
import Contacts from '../../tools/lib/contacts.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
const db = new DatabaseSync(':memory:');
for (const f of ['schema.sql', 'migrate.sql', 'indexes.sql', 'marketplace.sql']) db.exec(read('tools', 'd1', f));
const stmt = (sql, params) => ({
  bind: (...p) => stmt(sql, p),
  all: async () => ({ results: db.prepare(sql).all(...params), meta: { rows_read: 0 } }),
  first: async () => db.prepare(sql).get(...params) || null,
});
const env = { DB: { prepare: (sql) => stmt(sql, []) } };

let rowid = 0;
function add(publisher, count, isbn = '') {
  for (let i = 0; i < count; i++) {
    rowid++;
    db.prepare(`INSERT INTO books (rowid, id, dataset, title, title_display, zh_first, subtitle, parallel_title, authors, publisher, year, isbn, classification, language, series, ref, src, price, currency, cover)
      VALUES (?, ?, 'hkpl-2025', ?, ?, 0, '', '', '', ?, 2025, ?, '', 'zh', '', '', 0, NULL, '', '')`)
      .run(rowid, 'hkpl-2025:' + rowid, '書 ' + rowid, '書 ' + rowid, publisher, i ? '' : isbn);
    db.prepare('INSERT INTO books_fts (rowid, search) VALUES (?, ?)').run(rowid, Tokenize.indexTokens('書 ' + rowid + ' ' + publisher).join(' '));
  }
}
/** What tools/d1/publishers.js would do, against this database. */
function makeTable() {
  db.exec(read('tools', 'd1', 'publishers.sql'));
  const books = new Map();
  for (const r of db.prepare("SELECT publisher, isbn FROM books WHERE publisher <> ''").all()) {
    if (!books.has(r.publisher)) books.set(r.publisher, { n: 0, ranges: new Set() });
    books.get(r.publisher).n++;
    if (names.registrant(r.isbn)) books.get(r.publisher).ranges.add(names.registrant(r.isbn));
  }
  const held = new Map(db.prepare('SELECT * FROM publishers').all().map((r) => [r.name, r]));
  const plan = job.statements(held, job.wanted(books, held));
  for (const sql of plan.sql) db.exec(sql);
  return plan;
}

let failures = 0;
function check(name, ok, got) {
  if (!ok) failures++;
  console.log((ok ? 'PASS' : 'FAIL') + ' — ' + name + (ok ? '' : '\n       got ' + JSON.stringify(got)));
}
const get = async (name, method = 'GET', raw, query = '') => {
  const res = await publisherPage(new Request('https://justbooks.store/publisher/' + (raw ?? encodeURIComponent(name) + '/') + query, { method }),
    env, async () => read('site', 'index.html'));
  return { status: res.status, to: res.headers.get('location'), html: await res.text() };
};
const at = (slug) => 'https://justbooks.store/publisher/' + encodeURIComponent(slug) + '/';

add('突破出版社', 70, '9789888392001');
add('突破出版', 5, '9789888392018');
add("O'Reilly & <b>Sons</b>, Inc.", 2);
add('一本書店', 1);
add('[s.n.]', 3);
add('1984', 1);

let r = await get('一本書店');
check('a page before the table is made', r.status === 200 && r.html.includes('<h1>一本書店</h1>'), r.status);
makeTable();
check('a second run has nothing to write', makeTable().sql.length === 0);

r = await get('突破出版社');
check('a publisher\'s page', r.status === 200 && r.html.includes('<link rel="canonical" href="' + at('突破出版社') + '"'), r.status);
const ids = (html) => JSON.parse(/id="scope-rows">([^]*?)<\/script>/.exec(html)[1]).map((b) => b.id);
check('counts every spelling', r.html.includes('<strong>75</strong> · 第 1 頁，共 2 頁') && ids(r.html).length === 50);
check('and leads to the next page', r.html.includes('href="/publisher/' + encodeURIComponent('突破出版社') + '/2">下一頁') && !r.html.includes('上一頁') && !r.html.includes('顯示全部'));
check('and it links to others', /scope-near[^]*一本書店/.test(r.html));
const first = ids(r.html);
r = await get('', 'GET', encodeURIComponent('突破出版社') + '/2');
check('which has the rest', r.status === 200 && ids(r.html).length === 25 && !ids(r.html).some((id) => first.includes(id)) &&
  r.html.includes('上一頁') && !r.html.includes('下一頁') && r.html.includes('rel="canonical" href="' + at('突破出版社') + '2"'), r.status);
for (const n of ['3', '0', '-1', '1.5', '2/2']) check('no page ' + n, (await get('', 'GET', encodeURIComponent('突破出版社') + '/' + n)).status === 404);
for (const [what, name, rest, query, to] of [
  ['the older address of a page', '突破出版社', '/', '?page=2', '2'],
  ['and of the first', '突破出版社', '/', '?page=1', ''],
  ['keeping the rest of it', '突破出版社', '/', '?page=2&utm_source=news', '2?utm_source=news'],
  ['a page with a slash after it', '突破出版社', '/2/', '', '2'],
  ['page 1', '突破出版社', '/1', '', ''],
  ['a page under another spelling', '突破出版', '/2', '', '2'],
  ['and its older address', '突破出版', '/', '?page=2', '2'],
]) {
  r = await get('', 'GET', encodeURIComponent(name) + rest, query);
  check(what + ' moves', r.status === 301 && r.to === at('突破出版社') + to, r.to);
}

// Two records of one book, by its ISBN, and two formats of another.
db.exec("CREATE TABLE IF NOT EXISTS editions (id TEXT PRIMARY KEY, lead TEXT NOT NULL) WITHOUT ROWID");
db.exec("SAVEPOINT merged");
db.exec("UPDATE books SET isbn = '9789888392001', title = '書 1' WHERE id = 'hkpl-2025:2'");
db.exec("INSERT INTO editions VALUES ('hkpl-2025:3', 'hkpl-2025:3'), ('hkpl-2025:4', 'hkpl-2025:3')");
r = await get('突破出版社');
check('a book is one of the fifty, however many records it has', ids(r.html).length === 50 && r.html.includes('<strong>73</strong> · 第 1 頁'), ids(r.html).length);
r = await get('', 'GET', encodeURIComponent('突破出版社') + '/2');
check('and the last page has what is left', ids(r.html).length === 23, ids(r.html).length);
db.exec("ROLLBACK TO merged");
db.exec("RELEASE merged");
r = await get('突破出版');
check('another spelling moves', r.status === 301 && r.to === at('突破出版社'), r);
r = await get('', 'GET', encodeURIComponent('突破出版社'));
check('so does an address without the last slash', r.status === 301 && r.to === at('突破出版社'), r);
r = await get('一本書店');
check('one book is enough', r.status === 200 && r.html.includes('<strong>1</strong>'), r.status);

r = await get('', 'GET', "O'Reilly-b-Sons-b-%2C-Inc./");
check('an unknown address is a 404 that opens the app', r.status === 404 && r.html.includes('app.js') && r.html.includes('noindex'), r.status);
const slug = db.prepare("SELECT slug FROM publishers WHERE name LIKE 'O''%'").get().slug;
r = await get(slug);
check('a hostile name stays text', r.status === 200 && !r.html.includes('<b>Sons') && r.html.includes('O\'Reilly &amp; &lt;b&gt;'), [slug, r.status]);
r = await get('', 'GET', encodeURIComponent(slug).replace(/%2C/g, ',') + '/');
check('however it is encoded', r.status === 200, r);
r = await get('1984');
check('a name that is a number is not a page number', r.status === 200 && r.html.includes('<h1>1984</h1>'), r.status);
r = await get('', 'GET', '1984');
check('without the last slash either', r.status === 301 && r.to === at('1984'), r);
r = await get('[s.n.]');
check('no page for no name', r.status === 404, r.status);
r = await get('', 'GET', '');
check('/publisher/ is the list', r.status === 301 && r.to === 'https://justbooks.store/browse/', r);
r = await get('突破出版社', 'HEAD');
check('HEAD', r.status === 200 && r.html === '', r.status);
r = await get('', 'GET', '%E0%A4%A/');
check('a broken address is a 404', r.status === 404, r.status);

add('Kubrick', 3);
add('PAGE Press', 1, '9789620400018');
add('Page Press', 2, '9789888392025');
makeTable();
for (const typed of ['Kubrick', 'KUBRICK']) {
  r = await get(typed);
  check(typed + ' moves to kubrick', r.status === 301 && r.to === at('kubrick'), r.to);
}
r = await get('', 'GET', 'Kubrick/2', '?utm_source=news');
check('with the rest of the address', r.status === 301 && r.to === at('kubrick') + '2?utm_source=news', r.to);
r = await get('kubrick');
check('which does not move, and shows the name as it is', r.status === 200 && r.html.includes('<h1>Kubrick</h1>') && r.html.includes('rel="canonical" href="' + at('kubrick') + '"'), r.status);
check('names that differ only in capitals are one publisher', (await get('page-press')).html.includes('<strong>3</strong>') && (await get('PAGE-Press')).to === at('page-press'));
db.exec("UPDATE publishers SET slug = 'Kubrick' WHERE name = 'Kubrick'");
check('also until the table has the small letters', (await get('kubrick')).status === 200);
makeTable();
check('by an index', /idx_publishers_anycase/.test(db.prepare("EXPLAIN QUERY PLAN SELECT main FROM publishers WHERE slug = ? COLLATE NOCASE ORDER BY total DESC LIMIT 1").all('x').map((p) => p.detail).join()));

add('新 書店', 1);
add('New Press', 1);
r = await get('新-書店');
check('a publisher added since', r.status === 200, r.status);
check('in small letters too', (await get('new-press')).status === 200 && (await get('New-Press')).to === at('new-press') && (await get('press')).status === 404);
const list = await (await worker.fetch(new Request('https://api.test/api/publishers?min=5'), env, {})).json();
check('the list for the build', JSON.stringify(list.publishers) === JSON.stringify([['突破出版社', 75, ['突破出版']]]), list);
db.exec("DELETE FROM books WHERE publisher = '一本書店'");
r = await get('一本書店');
check('a publisher with no books left', r.status === 404, r.status);
makeTable();
check('goes from the table', !db.prepare("SELECT 1 FROM publishers WHERE name = '一本書店'").get());

// What a publisher's admin set, when the table is made again.
{
  const publishers = new Map([['甲社', { n: 3, ranges: new Set() }], ['甲文化', { n: 1, ranges: new Set() }]]);
  check('books that arrive under a chosen name join that publisher',
    job.wanted(publishers, new Map(), [['甲社', '甲文化']]).get('甲文化').main === '甲社' && job.wanted(publishers, new Map()).get('甲文化').main === '甲文化');
  db.exec("INSERT INTO publisher_pages (publisher, name, created_at, updated_at) VALUES ('舊寫法', '某某', '2026', '2026')");
  db.exec("INSERT INTO publisher_profiles (publisher, slug) VALUES ('舊寫法', 'some')");
  const row = (name, main) => [name, { name, main }];
  const held = new Map([row('舊寫法', '舊寫法'), row('新寫法', '舊寫法')]);
  for (const sql of claims.moves('publisher', ['舊寫法'], held, new Map([row('新寫法', '新寫法')]))) db.exec(sql);
  check('a page follows its publisher when the spelling it was under is gone',
    db.prepare('SELECT publisher FROM publisher_pages').get().publisher === '新寫法' &&
    db.prepare('SELECT publisher FROM publisher_profiles').get().publisher === '新寫法');
}

// What each contact may hold, and where it leads. null is refused.
for (const [kind, typed, href] of [
  ['website', 'Example.com', 'https://example.com/'],
  ['website', 'http://www.example.com/a?b=1#c', 'http://www.example.com/a?b=1#c'],
  ['website', 'https://書店.香港/關於', 'https://xn--hxt89p.xn--j6w193g/%E9%97%9C%E6%96%BC'],
  ['website', 'example', null],
  ['website', 'my site.com', null],
  ['website', 'someone@example.com', null],
  ['website', 'https://192.0.2.1/', null],
  ['website', 'javascript:alert(1)', null],
  ['website', 'ftp://example.com/', null],
  ['email', ' Info@Example.com ', 'mailto:Info@Example.com'],
  ['email', 'mailto:a+b@example.com.hk', 'mailto:a%2Bb@example.com.hk'],
  ['email', 'a@b', null],
  ['email', 'a@example.com?bcc=x@example.com', null],
  ['whatsapp', '+852 9123-4567', 'https://wa.me/85291234567'],
  ['whatsapp', '２１２３４５６７', 'https://wa.me/85221234567'],
  ['whatsapp', '+886 912 345 678', 'https://wa.me/886912345678'],
  ['whatsapp', 'wa.me/85291234567?text=hi', 'https://wa.me/85291234567'],
  ['whatsapp', 'https://api.whatsapp.com/send?phone=85291234567', 'https://wa.me/85291234567'],
  ['whatsapp', 'https://wa.me/message/ABC123', 'https://wa.me/message/ABC123'],
  ['whatsapp', '0912345678', null],
  ['whatsapp', '+852 123', null],
  ['signal', '91234567', 'https://signal.me/#p/+85291234567'],
  ['signal', 'https://signal.me/#p/+85291234567', 'https://signal.me/#p/+85291234567'],
  ['signal', 'https://signal.me/', null],
  ['instagram', '@some.one_', 'https://www.instagram.com/some.one_/'],
  ['instagram', 'https://instagram.com/p/abc', null],
  ['instagram', 'https://evil.example/someone', null],
  ['threads', 'https://www.threads.net/@someone', 'https://www.threads.com/@someone'],
  ['facebook', 'https://zh-hk.facebook.com/some.page/', 'https://www.facebook.com/some.page'],
  ['facebook', 'https://www.facebook.com/profile.php?id=100012&x=1', 'https://www.facebook.com/profile.php?id=100012'],
  ['facebook', 'https://www.facebook.com/people/山火/6155/', 'https://www.facebook.com/people/%E5%B1%B1%E7%81%AB/6155'],
  ['facebook', 'https://facebook.com.evil.example/a', null],
  ['facebook', 'javascript:alert(1)', null],
]) {
  const value = Contacts.read(kind, typed);
  const got = value && Contacts.links({ [kind]: value })[0].href;
  check(kind + ' ' + typed, got === href && (!value || Contacts.read(kind, value) === value), [value, got]);
}
check('nothing typed is no contact', Contacts.read('email', '  ') === '' && Contacts.read('email', null) === '');

process.exit(failures ? 1 : 0);
