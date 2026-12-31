// @ts-check
/**
 * Lists of books from members who run no publisher's page: a collector's
 * spreadsheet, sent in pieces by 批量新增 (site/market.js).
 *
 * Nobody has vetted these members, so a list waits, in `list_books`, until one
 * of the shop's admins approves it. Someone whose last decided list was
 * approved, and not hidden since, is trusted: their next goes straight in.
 * docs/adding-books.md says how it behaves.
 */
import AuthorNames from '../../site/author-names.js';
import ScopePath from '../../site/scope-path.js';
import { findBook, sameBookIds } from './book.js';
import { BookError, checkLines, LIST_ROWS, recordOf, save } from './books.js';
import { coverFromList } from './covers.js';
import { bookRow } from './record.js';
import { findSimilar, likely } from './similar.js';
import { added, decide, decision, LIST_DECISIONS, sent, start, unguarded } from './states.js';

/** Books one member may send in a rolling day. */
export const MEMBER_BOOKS_DAILY = 2000;
export const SHELF_MAX = 3000;
const NOTE_CHARS = 500;
/* Written where a line does not say. Neither gets a page, or counts as
   something two books have in common: AuthorNames and ScopePath know them. */
const NO_AUTHOR = '佚名';
const NO_PUBLISHER = '不詳';

const now = () => new Date().toISOString();
const holes = (list) => list.map(() => '?').join(',');
const all = (env, sql, ...params) => env.DB.prepare(sql).bind(...params).all().then((r) => r.results || []);
const isAdmin = (user) => user.role === 'admin';

/* ------------------------------------------------------------------ sending */

async function trusted(env, user) {
  if (isAdmin(user)) return true;
  const last = await env.DB.prepare(
    "SELECT status FROM member_lists WHERE uid = ? AND status IN ('approved', 'hidden') ORDER BY decided_at DESC LIMIT 1"
  ).bind(user.uid).first('status');
  return last === 'approved';
}

/** This member's books that are still waiting, of those with these titles. */
async function waitingBooks(env, uid, titles) {
  if (!titles.length) return [];
  const rows = await all(env, 'SELECT b.doc FROM list_books b JOIN member_lists l ON l.id = b.list WHERE l.uid = ? AND b.title IN (' + holes(titles) + ')', uid, ...titles);
  return rows.map((r) => bookRow(JSON.parse(r.doc)));
}

/** The statements that put books on a member's shelf, leaving out those it has
 * under any record and those it has no room for. */
export async function shelve(env, uid, ids) {
  const wanted = [...new Set(ids)];
  if (!wanted.length) return { statements: [], ids: [], n: 0, full: false };
  const [held, records] = await Promise.all([all(env, 'SELECT book_id FROM shelves WHERE uid = ?', uid), sameBookIds(env, wanted)]);
  const has = new Set(held.map((r) => r.book_id));
  const add = [];
  for (const id of wanted) {
    const same = records.get(id) || [id];
    if (same.some((one) => has.has(one))) continue;
    same.forEach((one) => has.add(one));
    add.push(id);
  }
  const fits = add.slice(0, Math.max(0, SHELF_MAX - held.length));
  return { statements: fits.map((id) => onShelf(env, uid, id)), ids: fits, n: fits.length, full: fits.length < add.length };
}

const onShelf = (env, uid, id) => env.DB.prepare('INSERT OR IGNORE INTO shelves (uid, book_id, price, added_at) VALUES (?, ?, NULL, ?)').bind(uid, id, now());

/** What to write for the author and publisher a line leaves out, or null if it
 * names neither: such a book could not be told from others of its title. */
function namesMissing(row) {
  const author = row.authors && !AuthorNames.nobody(row.authors);
  const publisher = row.publisher && !ScopePath.isPlaceholder(row.publisher) && !/^(?:未[詳详]|佚名|[無无]|n\/?a|unknown)$/i.test(row.publisher);
  if (!author && !publisher) return null;
  return { ...(row.authors ? {} : { authors: NO_AUTHOR }), ...(publisher ? {} : { publisher: NO_PUBLISHER }) };
}

/**
 * POST /api/lists: up to LIST_ROWS books of a member's list. Answers for each
 * line as addList() in books.js does, and besides:
 *
 *   have     also a book without an ISBN whose title, and publisher or author,
 *            are those of `book`: `guess` is then true, and `new: true` on the
 *            line overrules it
 *   have     also when the line says which book it is: `same`, an id
 *   waiting  it is in a list of theirs that waits: `sent` if this request put it there
 *
 * With `own` the books go on the member's shelf too, those the catalogue has
 * at once and the new ones when they are added. Not a line with `own: false`:
 * a book on their wish list, or one they gave away.
 *
 * A line with `picture` has a cover to come: if it has to wait, `cover` is where
 * to, /api/lists/covers/<cover>. For any other, /api/books/<id>/cover.
 */
export async function addMemberList(ctx, write, newId, input) {
  const { env, user } = ctx;
  if (user.status !== 'active') throw new BookError(403, 'this account is suspended');
  const given = Array.isArray(input.books) ? input.books : [];
  if (!given.length || given.length > LIST_ROWS) throw new BookError(400, 'send 1 to ' + LIST_ROWS + ' books');
  const waiting = await waitingBooks(env, user.uid, [...new Set(given.map((one) => recordTitle(one)).filter(Boolean))]);

  const { results, fresh } = await checkLines(given, async (one) => {
    if (one && one.same) {
      const have = await env.DB.prepare('SELECT * FROM books WHERE id = ?').bind(String(one.same)).first();
      if (!have) throw new BookError(404, 'no such book');
      return { have };
    }
    let rec = recordOf(one || {});
    let row = bookRow(rec);
    const sure = !!(one && one.new);
    const found = await findSimilar(env, row);
    if (found.have) return found;
    if (!sure && found.numbered) return { have: found.numbered, guess: true };
    if (!sure && found.same) return { have: found.same, guess: true };
    // 1 is the same title and nothing else to go by.
    if (!sure && waiting.some((w) => likely(row, w) > 1)) return { waiting: true };
    // Asked last: a book the catalogue has needs no more details.
    if (!found.similar.length || sure) {
      const missing = namesMissing(row);
      if (!missing) throw new BookError(400, 'an author or a publisher is required');
      if (Object.keys(missing).length) {
        rec = recordOf({ ...one, ...missing });
        row = bookRow(rec);
      }
    }
    return { rec, row, sure, similar: found.similar };
  });
  let list = await listOf(env, user, input.list);
  if (!input.save) return { list: list ? list.id : '', status: list ? list.status : start('list', (await trusted(env, user)) ? 'approved' : 'open'), results, shelved: 0 };

  const own = !!input.own;
  const had = own ? await shelve(env, user.uid, results.flatMap((r, i) => (r.state === 'have' && theirs(given[i]) ? [r.book.id] : []))) : { statements: [], n: 0, full: false };
  let shelved = had.n;
  let full = had.full;
  if (!fresh.length) {
    if (had.statements.length) await env.DB.batch(had.statements);
    return { list: list ? list.id : '', status: list ? list.status : '', results, shelved, full };
  }

  if (!isAdmin(user)) {
    const since = new Date(Date.now() - 86400000).toISOString();
    const n = await env.DB.prepare("SELECT SUM(n) AS n FROM member_lists WHERE uid = ? AND created_at > ? AND status <> 'refused'").bind(user.uid, since).first('n');
    if ((n || 0) + fresh.length > MEMBER_BOOKS_DAILY) throw new BookError(429, 'daily limit reached; try again tomorrow');
  }
  const statements = [...had.statements];
  if (!list) {
    const at = now();
    const status = start('list', (await trusted(env, user)) ? 'approved' : 'open');
    list = { id: newId(), status };
    statements.push(env.DB.prepare('INSERT INTO member_lists (id, uid, status, own, created_at, decided_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(list.id, user.uid, status, own ? 1 : 0, at, status === 'approved' ? at : null));
  }
  const recs = fresh.map(([c]) => c.rec);
  if (list.status === 'approved') {
    statements.push(env.DB.prepare('UPDATE member_lists SET n = n + ?1, added = added + ?1 WHERE id = ?2').bind(recs.length, list.id));
    const room = own ? await roomLeft(env, user.uid, had.n) : 0;
    const wanted = (rows) => rows.filter((row, k) => theirs(given[fresh[k][1]]));
    const rows = await save(ctx, write, newId, recs, 'book.list', () => 'list:' + list.id, (saved) => ({ ...listAfter(saved), ...sentBy(ctx) }),
      { also: (saved) => [...statements, ...wanted(saved).slice(0, room).map((row) => onShelf(env, user.uid, row.id))] });
    fresh.forEach(([, i, line], k) => { results[i] = added(line, rows[k].id); });
    if (own) {
      const n = wanted(rows).length;
      shelved += Math.min(room, n);
      full = full || room < n;
    }
  } else {
    const pictures = fresh.map(([, i]) => (given[i].picture ? newId() : ''));
    statements.push(
      env.DB.prepare('UPDATE member_lists SET n = n + ? WHERE id = ?').bind(recs.length, list.id),
      ...pictures.filter(Boolean).map((id) => env.DB.prepare('INSERT INTO list_covers (id, list) VALUES (?, ?)').bind(id, list.id)),
      ...fresh.map(([c, i], k) => env.DB.prepare('INSERT INTO list_books (list, title, sure, doc) VALUES (?, ?, ?, ?)')
        .bind(list.id, c.row.title, c.sure ? 1 : 0, JSON.stringify({ ...c.rec, ...(theirs(given[i]) ? {} : { own: false }), ...(pictures[k] ? { picture: pictures[k] } : {}) })))
    );
    await write(ctx, 'list.send', 'list:' + list.id, null, { n: recs.length, ...sentBy(ctx) }, statements);
    fresh.forEach(([, i, line], k) => { results[i] = { ...sent(line), ...(pictures[k] ? { cover: pictures[k] } : {}) }; });
  }
  return { list: list.id, status: list.status, results, shelved, full };
}

/** Whether a line, or a record that waits, is a book the member has in hand. */
const theirs = (one) => !one || one.own !== false;

/** Which AI app sent it for them (mcp.js), for the trail; nothing for the site. */
const sentBy = ({ app }) => (app ? { app } : {});

const listAfter = (recs) => ({ n: recs.length, ids: recs.map((r) => r.id) });

const roomLeft = async (env, uid, taken) =>
  Math.max(0, SHELF_MAX - taken - await env.DB.prepare('SELECT COUNT(*) AS n FROM shelves WHERE uid = ?').bind(uid).first('n'));

/** A line's title as its record will have it, or '' if it has none that can be. */
function recordTitle(one) {
  try { return recordOf({ title: one && one.title }).title; } catch (err) { return ''; }
}

/** The list the earlier pieces went to, which may have been decided since. */
async function listOf(env, user, id) {
  if (!id) return null;
  const list = await env.DB.prepare('SELECT id, status FROM member_lists WHERE id = ? AND uid = ?').bind(String(id), user.uid).first();
  if (!list) throw new BookError(404, 'no such list');
  if (list.status !== 'open' && list.status !== 'approved') throw new BookError(409, 'this list was refused');
  return list;
}

/* ------------------------------------------------------------------ the member's own */

/** GET /api/me/lists: those that wait, and the latest decided. */
export async function myLists(ctx) {
  const lists = await all(ctx.env, 'SELECT id, status, own, n, added, note, news, created_at, decided_at, (SELECT COUNT(*) FROM list_books b WHERE b.list = l.id) AS left FROM member_lists l WHERE uid = ? ORDER BY created_at DESC LIMIT 20', ctx.user.uid);
  return { lists };
}

/** POST /api/me/lists/seen: they have read what was decided. */
export async function seenLists(ctx) {
  await ctx.env.DB.prepare('UPDATE member_lists SET news = 0 WHERE uid = ? AND news = 1').bind(ctx.user.uid).run();
  return { ok: true };
}

/** DELETE /api/me/lists/<id>: takes back a list that waits. */
export async function withdrawList(ctx, id) {
  const { env, user } = ctx;
  const mine = "SELECT id FROM member_lists WHERE id = ? AND uid = ? AND status = 'open'";
  if (!(await env.DB.prepare(mine).bind(id, user.uid).first())) throw new BookError(409, 'this list was already dealt with');
  await env.DB.batch([
    env.DB.prepare('DELETE FROM list_covers WHERE list IN (' + mine + ')').bind(id, user.uid),
    env.DB.prepare('DELETE FROM list_books WHERE list IN (' + mine + ')').bind(id, user.uid),
    env.DB.prepare("DELETE FROM member_lists WHERE id = ? AND uid = ? AND status = 'open'").bind(id, user.uid),
  ]);
  return myLists(ctx);
}

/** For the dot on the site: lists decided since the member looked. */
export async function listNews({ env, user }) {
  const lists = await env.DB.prepare('SELECT COUNT(*) AS n FROM member_lists WHERE uid = ? AND news = 1').bind(user.uid).first('n');
  return { lists: lists || 0 };
}

/* ------------------------------------------------------------------ the shop's admins */

/** GET /api/admin/lists: those that wait, or were not added to the end. */
export async function waitingLists({ env }) {
  const lists = await all(env,
    'SELECT l.id, l.uid, l.status, l.own, l.n, l.added, l.created_at, p.name, p.username, p.email, p.status AS by_status,' +
    ' (SELECT COUNT(*) FROM list_books b WHERE b.list = l.id) AS left,' +
    " (SELECT COUNT(*) FROM list_covers c WHERE c.list = l.id AND c.small <> '') AS covers" +
    " FROM member_lists l LEFT JOIN people p ON p.uid = l.uid WHERE l.status = 'open' OR (l.status = 'approved' AND EXISTS (SELECT 1 FROM list_books b WHERE b.list = l.id))" +
    ' ORDER BY l.created_at LIMIT 100');
  return { lists };
}

/** GET /api/admin/lists/<id>: the books of one that still wait. */
export async function listBooks({ env }, id) {
  const books = await all(env, 'SELECT doc FROM list_books WHERE list = ? ORDER BY id', id);
  return { books: books.map((b) => bookRow(JSON.parse(b.doc))).map(({ title, subtitle, authors, publisher, year, isbn }) => ({ title, subtitle, authors, publisher, year, isbn })) };
}

/**
 * POST /api/admin/lists/<id> { status: 'approved' | 'refused', note }
 *
 * Approving adds the first LIST_ROWS books, and each further call the next,
 * until `left` is 0: one request cannot make the queries a whole list takes.
 */
export async function decideList(ctx, write, newId, id, input) {
  const { env, user } = ctx;
  const status = decision(LIST_DECISIONS, String(input.status || ''));
  if (!status) throw new BookError(400, 'status is approved or refused');
  const list = await env.DB.prepare('SELECT * FROM member_lists WHERE id = ?').bind(id).first();
  if (!list) throw new BookError(404, 'no such list');
  const decided = decide(LIST_DECISIONS, status, list.status);
  if (!decided) throw new BookError(409, 'this list was already dealt with');
  const at = now();
  if (decided.to === 'refused') {
    const note = String(input.note || '').trim().slice(0, NOTE_CHARS);
    await write(ctx, 'list.refuse', 'list:' + id, null, { note }, [
      env.DB.prepare(unguarded('list', decided.from, decided.to, ['note = ?', 'news = 1', 'decided_at = ?', 'decided_by = ?'], 'id = ?')).bind(note, at, user.uid, id),
      env.DB.prepare('DELETE FROM list_covers WHERE list = ?').bind(id),
      env.DB.prepare('DELETE FROM list_books WHERE list = ?').bind(id),
    ]);
    return { left: 0 };
  }
  if (decided.from === 'open') {
    await write(ctx, 'list.approve', 'list:' + id, null, null, [
      env.DB.prepare(unguarded('list', decided.from, decided.to, ['decided_at = ?', 'decided_by = ?'], 'id = ?')).bind(at, user.uid, id),
    ]);
  }
  return publish(ctx, newId, list);
}

/** Adds the next books of an approved list, in its sender's name. */
async function publish(ctx, newId, list) {
  const { env } = ctx;
  const next = await all(env, 'SELECT id, sure, doc FROM list_books WHERE list = ? ORDER BY id LIMIT ' + LIST_ROWS, list.id);
  const owner = await env.DB.prepare('SELECT uid, name FROM people WHERE uid = ?').bind(list.uid).first() || { uid: list.uid, name: '' };
  // The catalogue may have got some of them while the list waited.
  const looked = await Promise.all(next.map(async (b) => {
    const { own, picture, ...rec } = JSON.parse(b.doc);
    const found = await findSimilar(env, bookRow(rec));
    const have = found.have || (b.sure ? null : found.numbered || found.same);
    const book = have && picture ? await findBook(env, have.id) : null;
    return { rec, own, picture, have, bare: book && !book.row.cover ? book.same.map((r) => r.id) : null };
  }));
  const adding = looked.filter((b) => !b.have);
  const recs = adding.map((b) => b.rec);
  const had = list.own ? await shelve(env, list.uid, looked.filter((b) => b.have && theirs(b)).map((b) => b.have.id)) : { statements: [], n: 0 };
  const room = list.own ? await roomLeft(env, list.uid, had.n) : 0;
  const also = (saved) => [
    ...had.statements,
    ...adding.flatMap((b, k) => (b.picture ? coverFromList(ctx, newId, b.picture, list.uid, [saved[k].id]) : [])),
    ...looked.filter((b) => b.have && b.picture).flatMap((b) => (b.bare ? coverFromList(ctx, newId, b.picture, list.uid, b.bare)
      : [env.DB.prepare('DELETE FROM list_covers WHERE id = ?').bind(b.picture)])),
    ...saved.filter((row, k) => theirs(adding[k])).slice(0, room).map((row) => onShelf(env, list.uid, row.id)),
    ...(next.length ? [env.DB.prepare('DELETE FROM list_books WHERE id IN (' + holes(next) + ')').bind(...next.map((b) => b.id))] : []),
    env.DB.prepare('UPDATE member_lists SET added = added + ? WHERE id = ?').bind(saved.length, list.id),
    // Told once all of it is there.
    env.DB.prepare('UPDATE member_lists SET news = 1 WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM list_books WHERE list = ?1)').bind(list.id),
  ];
  // Kept in the trail as the sender's, and not counted as writes of the admin.
  const keep = (_ctx, action, target, before, after, statements) => env.DB.batch([...statements,
    env.DB.prepare('INSERT INTO revisions (uid, action, target, after, at) VALUES (?, ?, ?, ?, ?)').bind(list.uid, action, target, JSON.stringify(after), now())]);
  if (recs.length) await save(ctx, keep, newId, recs, 'book.list', () => 'list:' + list.id, listAfter, { owner, also });
  else await env.DB.batch(also([]));
  return { left: await env.DB.prepare('SELECT COUNT(*) AS n FROM list_books WHERE list = ?').bind(list.id).first('n') };
}

/** When the shop hides a list: nothing more of it is added, and its sender's
 * next one waits again. */
export function hideList(env, id) {
  return [
    env.DB.prepare(unguarded('list', 'approved', 'hidden', ['decided_at = ?'], 'id = ?')).bind(now(), id),
    env.DB.prepare('DELETE FROM list_covers WHERE list = ?').bind(id),
    env.DB.prepare('DELETE FROM list_books WHERE list = ?').bind(id),
  ];
}
