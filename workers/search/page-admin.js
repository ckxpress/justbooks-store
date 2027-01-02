// @ts-check
/**
 * The admins of publishers' and authors' pages: a member asks to run a page,
 * one of the shop's admins approves it, and from then on the member can set the
 * name, picture and description it shows, its address, and how to reach them.
 * Nobody gets any rights before that approval.
 *
 * A publisher's page can have several admins, all with the same rights; an
 * author's has one at most. Besides them, the shop's admins can edit every
 * page, and end anyone's role. See docs/publisher-pages.md and
 * docs/author-pages.md.
 *
 * `kind` is 'publisher' or 'author' throughout (chosen.js). It is part of table
 * and column names, so it never comes from a request unchecked.
 */
import AuthorNames from '../../site/author-names.js';
import ScopePath from '../../site/scope-path.js';
import Contacts from '../../tools/lib/contacts.js';
import { allAuthorBooks, authorNamed, findAuthor } from './author.js';
import { all, holes, orNone } from './chosen.js';
import { FROM, letter, SITE } from './letter.js';
import { addedSince, allPublisherBooks, publisherNamed } from './publisher.js';
import { change, changeRow, CLAIM_DECISIONS, decide, decision } from './states.js';
import { offensive } from './words.js';

const NAMED = { publisher: publisherNamed, author: authorNamed };
const BOOKS = { publisher: allPublisherBooks, author: allAuthorBooks };
const KINDS = Object.keys(NAMED);
const CLAIMS = /** @type {const} */ ({ publisher: 'publisher_claims', author: 'author_claims' });
const LEFT = change('claim', ['open', 'approved'], 'ended');
const PASSED_OVER = change('claim', 'open', 'refused');
/* Whose pages have one admin at most. */
const ONE_ADMIN = { publisher: false, author: true };

/** Claims one member may have waiting. */
export const OPEN_CLAIMS = 10;
const NAME_MAX = 80;
const NOTE_MAX = 1000;
const DESCRIPTION_MAX = 1000;
const SLUG_MAX = 80;
/* Words and numbers of any language, with single marks between them. */
const SLUG = /^[\p{L}\p{N}][\p{L}\p{N}\p{M}]*([-_.][\p{L}\p{N}][\p{L}\p{N}\p{M}]*)*$/u;
/* The site sends at most 400 px a side, about 30 KB. */
const LOGO_BYTES = 200 * 1024;
export const LOGO_CHARS = Math.ceil(LOGO_BYTES / 3) * 4;

class ClaimError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const now = () => new Date().toISOString();
const rows = (res) => res.results || [];

async function find(ctx, kind, name) {
  const found = await NAMED[kind](ctx.env, String(name || ''));
  if (!found) throw new ClaimError(404, 'no such ' + kind);
  return found;
}

/** This member's claim on it that is waiting or approved, or null. */
function claimOf(ctx, kind, { names }) {
  return ctx.env.DB.prepare(
    `SELECT id, status FROM ${kind}_claims WHERE uid = ? AND status IN ('open', 'approved') AND ${kind} IN (${holes(names)})` +
    ' ORDER BY status LIMIT 1' // approved first
  ).bind(ctx.user.uid, ...names).first();
}

/** The page's first admin, or null. Two authors' pages with an admin each can
 * turn out to be of one author (tools/d1): then this is the one who runs it. */
function adminOf(env, kind, { names }) {
  return env.DB.prepare(`SELECT id, uid FROM ${kind}_claims WHERE status = 'approved' AND ${kind} IN (${holes(names)})` +
    ' ORDER BY decided_at, id LIMIT 1').bind(...names).first();
}

/** Whether this member runs the page, from what claimOf and adminOf found. */
function runs(ctx, kind, claim, admin) {
  return ONE_ADMIN[kind] ? !!admin && admin.uid === ctx.user.uid : !!claim && claim.status === 'approved';
}

/** What the page's buttons need to know. */
async function answer(ctx, kind, found) {
  const [claim, admin] = await Promise.all([claimOf(ctx, kind, found), adminOf(ctx.env, kind, found)]);
  return {
    [kind]: found.main,
    name: found.name,
    names: found.names,
    description: found.page.description,
    logo: found.page.logo,
    href: ScopePath.slugHref(kind, found.slug),
    slug: found.slug,
    contacts: found.page.contacts,
    claim: claim ? claim.status : '',
    claimed: !!admin,
    can_edit: ctx.user.role === 'admin' || runs(ctx, kind, claim, admin),
  };
}

export async function pageFor(ctx, kind, name) {
  return answer(ctx, kind, await find(ctx, kind, name));
}

/** GET /api/publisher or /api/author: the same, for a member looking at the
 * page, who then knows what became of their claim. `told` is whether that was news. */
export async function openPage(ctx, kind, name) {
  const found = await find(ctx, kind, name);
  const [page, seen] = await Promise.all([
    answer(ctx, kind, found),
    ctx.env.DB.prepare(`DELETE FROM claim_news WHERE uid = ? AND claim IN (SELECT id FROM ${kind}_claims WHERE uid = ? AND ${kind} IN (${holes(found.names)}))`)
      .bind(ctx.user.uid, ctx.user.uid, ...found.names).run(),
  ]);
  return { ...page, told: seen.meta.changes > 0 };
}

/** GET /api/publisher/books or /api/author/books: every book on a page, for its
 * admin's browser to find in it the books of the covers they add. */
export async function pageBooks(ctx, kind, name) {
  const found = await find(ctx, kind, name);
  if (!(await answer(ctx, kind, found)).can_edit) throw new ClaimError(403, 'not an admin of this ' + kind);
  const books = await BOOKS[kind](ctx.env, found);
  return {
    books: books.map((b) => ({
      id: b.id, title: b.title, parallel_title: b.parallel_title, subtitle: b.subtitle, authors: b.authors,
      publisher: b.publisher, year: b.year, isbn: b.isbn, has_cover: !!b.cover,
    })),
  };
}

/** The pages this member runs or has asked to, for 我的帳戶. */
export async function myPages(ctx, kind) {
  const [claims, linked] = await Promise.all([
    all(ctx.env, `SELECT id, ${kind} AS recorded, status FROM ${kind}_claims WHERE uid = ? AND status IN ('open', 'approved') ORDER BY created_at LIMIT 50`, ctx.user.uid),
    kind === 'author' ? all(ctx.env, 'SELECT claim FROM shown_authors WHERE uid = ?', ctx.user.uid).catch(orNone) : [],
  ]);
  return {
    [kind + 's']: await Promise.all(claims.map(async (c) => ({
      status: c.status,
      ...(await shown(ctx.env, kind, c.recorded)),
      // Whether it and the member's own page link to each other (showAuthor).
      ...(kind === 'author' && c.status === 'approved' ? { shown: linked.some((l) => l.claim === c.id) } : {}),
    }))),
  };
}

/* A member who runs an author's page can have it and their own page link to
 * each other. Off until they turn it on: that a page's admin is not named is
 * what /privacy promises, and some run a page for someone else. */

/** PUT /api/me/authors: turns that on or off. */
export async function showAuthor(ctx, input) {
  const { env, user } = ctx;
  if (typeof input.shown !== 'boolean') throw new ClaimError(400, 'shown is true or false');
  const found = await find(ctx, 'author', input.author);
  const admin = await adminOf(env, 'author', found);
  if (!admin || admin.uid !== user.uid) throw new ClaimError(403, 'not an admin of this author');
  await (input.shown
    ? env.DB.prepare('INSERT OR IGNORE INTO shown_authors (claim, uid) VALUES (?, ?)').bind(admin.id, user.uid)
    : env.DB.prepare('DELETE FROM shown_authors WHERE claim = ?').bind(admin.id)).run();
  return myPages(ctx, 'author');
}

/** The username of the member an author's page links to, or ''. */
export async function memberOf(env, { names }) {
  const [admin] = await all(env,
    'SELECT u.username, s.claim FROM author_claims c JOIN people u ON u.uid = c.uid LEFT JOIN shown_authors s ON s.claim = c.id' +
    ` WHERE c.status = 'approved' AND u.status = 'active' AND c.author IN (${holes(names)}) ORDER BY c.decided_at, c.id LIMIT 1`, ...names).catch(orNone);
  return (admin && admin.claim && admin.username) || '';
}

/** The authors' pages a member's own page links to, as { name, href }. */
export async function authorsOf(env, uid) {
  const claims = await all(env,
    "SELECT c.id, c.author FROM shown_authors s JOIN author_claims c ON c.id = s.claim WHERE s.uid = ? AND c.status = 'approved' ORDER BY c.decided_at, c.id LIMIT 10",
    uid).catch(orNone);
  const pages = await Promise.all(claims.map(async (c) => {
    const found = await authorNamed(env, c.author);
    const admin = found && await adminOf(env, 'author', found);
    return admin && admin.id === c.id ? { name: found.name, href: ScopePath.slugHref('author', found.slug) } : null;
  }));
  return pages.filter(Boolean);
}

/** How a recorded name is shown and where. One with no books left has no page. */
async function shown(env, kind, recorded) {
  const found = await NAMED[kind](env, recorded);
  return found
    ? { [kind]: recorded, name: found.name, href: ScopePath.slugHref(kind, found.slug), total: found.total }
    : { [kind]: recorded, name: recorded, href: '', total: 0 };
}

/** Whether this member runs any page: only then are they offered to correct books. */
export async function runsAny(env, uid) {
  return !!(await env.DB.prepare(
    KINDS.map((kind) => `SELECT 1 AS yes FROM ${kind}_claims WHERE uid = ?1 AND status = 'approved'`).join(' UNION ALL ') + ' LIMIT 1'
  ).bind(uid).first());
}

/**
 * Whether a book with this publisher and these authors is on a page this
 * member runs. Every page is, for the shop's admins. An author's page is that
 * of everyone with the name, so its admin reaches the books of all of them.
 */
export async function runsPageOf(ctx, { publisher, authors }) {
  const { env, user } = ctx;
  if (user.role === 'admin') return true;
  const recorded = { publisher: [publisher], author: AuthorNames.names(authors) };
  for (const kind of KINDS) {
    const claims = rows(await env.DB.prepare(`SELECT ${kind} AS recorded FROM ${kind}_claims WHERE uid = ? AND status = 'approved'`).bind(user.uid).all());
    for (const claim of claims) {
      const found = await NAMED[kind](env, claim.recorded);
      if (!found || !recorded[kind].some((name) => found.names.includes(name))) continue;
      if (!ONE_ADMIN[kind] || (await adminOf(env, kind, found))?.uid === user.uid) return true;
    }
  }
  return false;
}

export async function addClaim(ctx, write, kind, id, input) {
  const { env, user } = ctx;
  const found = await find(ctx, kind, input[kind]);
  const note = String(input.note || '').trim();
  if (!note) throw new ClaimError(400, 'say who you are');
  if (note.length > NOTE_MAX) throw new ClaimError(400, 'note is too long');
  if (await claimOf(ctx, kind, found)) return answer(ctx, kind, found);
  if (ONE_ADMIN[kind] && await adminOf(env, kind, found)) throw new ClaimError(409, 'this ' + kind + ' already has an admin');
  const open = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${kind}_claims WHERE uid = ? AND status = 'open'`).bind(user.uid).first('n');
  if (open >= OPEN_CLAIMS) throw new ClaimError(429, 'too many claims waiting');
  // OR IGNORE: the button pressed twice.
  await write(ctx, kind + '.claim', kind + ':' + found.page.anchor, null, { claim: id }, [
    env.DB.prepare(`INSERT OR IGNORE INTO ${kind}_claims (id, uid, ${kind}, note, created_at) VALUES (?, ?, ?, ?, ?)`)
      .bind(id, user.uid, found.page.anchor, note, now()),
  ]);
  return answer(ctx, kind, found);
}

/** Takes back a claim, or gives up the role. */
export async function dropClaim(ctx, write, kind, input) {
  const found = await find(ctx, kind, input[kind]);
  await write(ctx, kind + '.leave', kind + ':' + found.page.anchor, null, null, [
    ctx.env.DB.prepare(LEFT.sql(['decided_at = ?', 'decided_by = ?'], 'uid = ? AND ',
      ` AND ${kind} IN (${holes(found.names)})`, CLAIMS[kind])).bind(now(), ctx.user.uid, ctx.user.uid, ...found.names),
    ctx.env.DB.prepare(`DELETE FROM claim_news WHERE uid = ? AND claim IN (SELECT id FROM ${kind}_claims WHERE uid = ? AND ${kind} IN (${holes(found.names)}))`)
      .bind(ctx.user.uid, ctx.user.uid, ...found.names),
  ]);
  return answer(ctx, kind, found);
}

/* ------------------------------------------------------------------ editing */

/** Whether another publisher or author has this name or this address. */
async function taken(env, kind, found, name, slug) {
  const { names, page } = found;
  const [addresses, other] = await Promise.all([
    all(env, `SELECT ${kind} AS recorded FROM ${kind}_addresses WHERE slug = ? COLLATE NOCASE`, slug),
    OTHERS[kind](env, found, name, slug),
  ]);
  return other || addresses.some((a) => a.recorded !== page.anchor && !names.includes(a.recorded));
}

const OTHERS = {
  async publisher(env, { names, main }, name, slug) {
    const [[listed], ...added] = await Promise.all([
      all(env, 'SELECT 1 AS yes FROM publishers WHERE slug = ? COLLATE NOCASE AND main <> ? LIMIT 1', slug, main).catch(orNone),
      // Those added since the table was last made.
      addedSince(env, name),
      addedSince(env, slug),
    ]);
    return !!listed || added.some((n) => n && !names.includes(n));
  },
  async author(env, { main }, name, slug) {
    const other = await findAuthor(env, slug);
    return !!other && other.main !== main;
  },
};

function jpeg(image) {
  let head = '';
  try { head = atob(image).slice(0, 3); } catch (err) { /* not base64 */ }
  if (head !== '\xff\xd8\xff') throw new ClaimError(400, 'the picture should be a JPEG');
  if (image.length > LOGO_CHARS) throw new ClaimError(413, 'the picture is too large');
  return image;
}

/** The address a page has after an edit. A new name does not change it:
 * only `slug` does, '' for the one the name gives. */
async function newSlug(env, kind, found, name, input) {
  const { page, main } = found;
  const renamed = name !== page.chosen;
  if (!('slug' in input)) return renamed ? found.slug : page.slug;
  const typed = String(input.slug || '').normalize('NFC').trim().replace(/\s+/g, '-').toLowerCase();
  const slug = typed || ScopePath.nameSlug(name || main);
  if (slug === found.slug) return slug;
  if (typed && (typed.length > SLUG_MAX || !SLUG.test(typed))) throw new ClaimError(400, 'the address has other than words, numbers and dashes');
  if (offensive(slug.replace(/[-_.]/g, ' '))) throw new ClaimError(400, 'offensive words');
  if (await taken(env, kind, found, slug, slug)) throw new ClaimError(409, 'another ' + kind + ' has that address');
  return slug;
}

/** `contacts` with the ones in `given` changed, '' for none. */
function newContacts(contacts, given) {
  const out = {};
  for (const kind of Contacts.KINDS) {
    const value = given && kind in given ? Contacts.read(kind, given[kind]) : contacts[kind];
    if (value === null) throw new ClaimError(400, 'not a contact: ' + kind);
    if (value) out[kind] = value;
  }
  return out;
}

/** Any of `name` ('' for the usual one), `slug`, `description`, `contacts` and
 * `logo` (a JPEG in base64, '' for none). What is left out stays as it is. */
export async function editPage(ctx, write, kind, id, input) {
  const { env } = ctx;
  const found = await find(ctx, kind, input[kind]);
  if (!(await answer(ctx, kind, found)).can_edit) throw new ClaimError(403, 'not an admin of this ' + kind);
  const { page, main } = found;
  const at = now();
  const before = { name: page.chosen, description: page.description, slug: page.slug, contacts: page.contacts };
  /** @type {Record<string, any>} */
  const after = { ...before };
  const statements = [];

  if ('name' in input) {
    let name = String(input.name || '').normalize('NFC').replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim();
    if (name === main) name = '';
    if (name && name !== page.chosen) {
      const slug = ScopePath.nameSlug(name);
      if ([...name].length > NAME_MAX) throw new ClaimError(400, 'name is too long');
      if (ScopePath.isPlaceholder(name) || (kind === 'author' && AuthorNames.nobody(name)) || (slug === 'x' && name.toLowerCase() !== 'x')) throw new ClaimError(400, 'that is not a name');
      if (offensive(name)) throw new ClaimError(400, 'offensive words');
      if (await taken(env, kind, found, name, slug)) throw new ClaimError(409, 'another ' + kind + ' has that name');
      statements.push(env.DB.prepare(`INSERT OR IGNORE INTO ${kind}_addresses (slug, ${kind}) VALUES (?, ?)`).bind(slug, page.anchor));
    }
    after.name = name;
  }
  if ('description' in input) {
    const text = String(input.description || '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    if (text.length > DESCRIPTION_MAX) throw new ClaimError(400, 'description is too long');
    if (text !== page.description && offensive(text)) throw new ClaimError(400, 'offensive words');
    after.description = text;
  }
  statements.unshift(env.DB.prepare(
    `INSERT INTO ${kind}_pages (${kind}, name, description, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)` +
    ` ON CONFLICT(${kind}) DO UPDATE SET name = ?2, description = ?3, updated_at = ?4`
  ).bind(page.anchor, after.name, after.description, at));
  after.slug = await newSlug(env, kind, found, after.name, input);
  after.contacts = newContacts(page.contacts, input.contacts);
  if (after.slug) statements.push(env.DB.prepare(`INSERT OR IGNORE INTO ${kind}_addresses (slug, ${kind}) VALUES (?, ?)`).bind(after.slug, page.anchor));
  statements.push(env.DB.prepare(
    `INSERT INTO ${kind}_profiles (${kind}, slug, contacts) VALUES (?1, ?2, ?3) ON CONFLICT(${kind}) DO UPDATE SET slug = ?2, contacts = ?3`
  ).bind(page.anchor, after.slug, JSON.stringify(after.contacts)));
  // Whose it is, for when they delete their account. An edit by the shop does
  // not make it the shop's.
  if (kind === 'author' && ctx.user.role !== 'admin') {
    statements.push(env.DB.prepare('UPDATE author_pages SET uid = ? WHERE author = ?').bind(ctx.user.uid, page.anchor));
  }
  if ('logo' in input) {
    const image = input.logo ? jpeg(String(input.logo)) : '';
    after.logo = image ? id : '';
    statements.push(env.DB.prepare(`UPDATE ${kind}_pages SET logo_id = ?, logo_jpeg = ? WHERE ${kind} = ?`)
      .bind(after.logo, image, page.anchor));
  }
  try {
    await write(ctx, kind + '.update', kind + ':' + page.anchor, before, after, statements);
  } catch (err) {
    // Another page took the address between the check and here.
    if (!/UNIQUE/i.test(String(err && err.message))) throw err;
    throw new ClaimError(409, 'another ' + kind + ' has that address');
  }
  return pageFor(ctx, kind, main);
}

/** GET /api/publisher-logos/<id> or /api/author-photos/<id>: the picture itself. */
export async function picture(env, kind, id) {
  const image = id && await env.DB.prepare(`SELECT logo_jpeg FROM ${kind}_pages WHERE logo_id = ? AND logo_id <> ''`).bind(id).first('logo_jpeg');
  if (!image) return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
  return new Response(Uint8Array.from(atob(image), (c) => c.charCodeAt(0)), {
    headers: {
      'content-type': 'image/jpeg',
      'x-content-type-options': 'nosniff',
      'cache-control': 'public, max-age=31536000, immutable',
    },
  });
}

/* ------------------------------------------------------------------ the shop's admins */

/** What is waiting, oldest first, then who runs what now. */
export async function listClaims(ctx) {
  const { env } = ctx;
  const claims = rows(await env.DB.prepare(
    'SELECT c.*, p.name AS by_name, p.username, p.email, p.status AS by_status FROM (' +
    KINDS.map((kind) => `SELECT '${kind}' AS kind, id, uid, ${kind} AS recorded, note, status, created_at FROM ${kind}_claims WHERE status IN ('open', 'approved')`).join(' UNION ALL ') +
    ") c LEFT JOIN people p ON p.uid = c.uid ORDER BY c.status = 'approved', c.created_at LIMIT 100"
  ).all());
  return { claims: await Promise.all(claims.map(async (c) => ({ ...c, page: await shown(env, c.kind, c.recorded) }))) };
}

/** Approving one for an author refuses the others waiting for that page. */
export async function decideClaim(ctx, write, id, input) {
  const { env, user } = ctx;
  const to = decision(CLAIM_DECISIONS, String(input.status || ''));
  if (!to) throw new ClaimError(400, 'status is approved, refused or ended');
  const claim = await env.DB.prepare(
    KINDS.map((kind) => `SELECT '${kind}' AS kind, ${kind} AS recorded, status FROM ${kind}_claims WHERE id = ?1`).join(' UNION ALL ')
  ).bind(id).first();
  if (!claim) throw new ClaimError(404, 'no such claim');
  const decided = decide(CLAIM_DECISIONS, to, claim.status);
  if (!decided) throw new ClaimError(409, 'this claim was already dealt with');
  const { kind } = claim;
  const at = now();
  const statements = [
    changeRow(env.DB, 'claim', decided, ['decided_at = ?', 'decided_by = ?'], [at, user.uid], 'id = ? AND ', [id], CLAIMS[kind]),
  ];
  if (decided.to === 'approved' && ONE_ADMIN[kind]) {
    const found = await find(ctx, kind, claim.recorded);
    if (await adminOf(env, kind, found)) throw new ClaimError(409, 'this ' + kind + ' already has an admin');
    statements.push(env.DB.prepare(PASSED_OVER.sql(['decided_at = ?', 'decided_by = ?'], '',
      ` AND id <> ? AND ${kind} IN (${holes(found.names)})`, CLAIMS[kind])).bind(at, user.uid, id, ...found.names));
  }
  // Last, so that it finds what the others changed: every claim decided here,
  // but for one of the admin's own.
  statements.push(to === 'ended'
    ? env.DB.prepare('DELETE FROM claim_news WHERE claim = ?').bind(id)
    : env.DB.prepare(`INSERT OR REPLACE INTO claim_news (claim, uid, at) SELECT id, uid, decided_at FROM ${kind}_claims` +
      " WHERE decided_at = ?1 AND decided_by = ?2 AND uid <> ?2 AND status IN ('approved', 'refused')").bind(at, user.uid));
  try {
    await write(ctx, kind + '.' + decided.to, kind + ':' + claim.recorded, null, { claim: id }, statements);
  } catch (err) {
    // Another approval landed between the check and here.
    if (!/UNIQUE/i.test(String(err && err.message))) throw err;
    throw new ClaimError(409, 'this ' + kind + ' already has an admin');
  }
  if (to !== 'ended') mailDecided(ctx, kind, at);
  return listClaims(ctx);
}

/* ------------------------------------------------------------------ telling the member */

/** For the dot on the site: this member's claims decided since they looked. */
export async function claimNews({ env, user }) {
  const news = rows(await env.DB.prepare(
    KINDS.map((kind) => `SELECT c.id, '${kind}' AS kind, c.${kind} AS recorded, c.status, n.at FROM claim_news n JOIN ${kind}_claims c ON c.id = n.claim WHERE n.uid = ?1`).join(' UNION ALL ') +
    ' ORDER BY at DESC LIMIT 20'
  ).bind(user.uid).all());
  return {
    pages: await Promise.all(news.map(async ({ id, kind, recorded, status }) => {
      const { name, href } = await shown(env, kind, recorded);
      return { id, status, name, href };
    })),
  };
}

/** POST /api/me/claims/seen: they have read this one. */
export async function seenClaim(ctx, input) {
  await ctx.env.DB.prepare('DELETE FROM claim_news WHERE claim = ? AND uid = ?').bind(String(input.id || ''), ctx.user.uid).run();
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** The email. It says nothing of what they wrote, or of who decided. */
export function claimMail(kind, approved, page) {
  const name = '「' + page.name.replace(/\s+/g, ' ') + '」';
  const href = new URL(page.href || '/', SITE).href;
  const says = '你管理' + name + '頁面的申請' + (approved ? '已獲批准。' : '未獲批准。');
  const more = approved
    ? '你現在可以更改這一頁的名稱、網址、聯絡方法、' + (kind === 'author' ? '照片' : '標誌') + '和簡介，並新增和更正書目，以及上載封面。登入後，按鈕在頁內書目的下方。'
    : '如有疑問，或想補充資料，請回覆這封電郵。';
  return {
    subject: says.slice(0, -1),
    text: says + '\n\n' + more + '\n\n' + href + '\n',
    ...letter('<p style="margin:0 0 8px">' + esc(says) + '</p><p style="margin:0 0 20px">' + more + '</p>' +
      '<p style="margin:0"><a href="' + esc(href) + '" style="color:inherit;font-weight:bold">' + (approved ? '開啟頁面' : '查看頁面') + '</a></p>'),
  };
}

/** Emails those whose claims were decided at `at`. Never fails or holds up the
 * decision: if an email cannot go, the site still tells them. */
function mailDecided(ctx, kind, at) {
  const { env } = ctx;
  if (!env.EMAIL) return;
  const work = (async () => {
    const told = rows(await env.DB.prepare(
      `SELECT c.${kind} AS recorded, c.status, u.email FROM claim_news n JOIN ${kind}_claims c ON c.id = n.claim JOIN users u ON u.uid = n.uid` +
      " WHERE c.decided_at = ? AND c.decided_by = ? AND u.status = 'active' AND u.email <> ''"
    ).bind(at, ctx.user.uid).all());
    for (const { recorded, status, email } of told) {
      try {
        await env.EMAIL.send({ to: email, from: FROM, ...claimMail(kind, status === 'approved', await shown(env, kind, recorded)) });
      } catch (err) {
        console.error('claim email', (err && err.code) || (err && err.message) || err); // never the address
      }
    }
  })().catch((err) => console.error('claim email', (err && err.message) || err));
  if (ctx.later) ctx.later(work);
}
