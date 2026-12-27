/**
 * Publishers' own admins: a member asks to run a publisher's page, one of the
 * shop's admins approves it, and from then on the member can set the name, logo
 * and description the page shows. Nobody gets any rights before that approval.
 *
 * A publisher has one admin at most. Besides them, the shop's admins can edit
 * every page, and end anyone's role. See docs/publisher-pages.md.
 */
import ScopePath from '../../site/scope-path.js';
import { publisherNamed } from './publisher.js';
import { offensive } from './words.js';

/** Claims one member may have waiting. */
export const OPEN_CLAIMS = 10;
const NAME_MAX = 80;
const NOTE_MAX = 1000;
const DESCRIPTION_MAX = 1000;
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
const holes = (list) => list.map(() => '?').join(',');
const rows = (res) => res.results || [];

async function find(ctx, name) {
  const found = await publisherNamed(ctx.env, String(name || ''));
  if (!found) throw new ClaimError(404, 'no such publisher');
  return found;
}

/** This member's claim on it that is waiting or approved, or null. */
function claimOf(ctx, { names }) {
  return ctx.env.DB.prepare(
    "SELECT id, status FROM publisher_claims WHERE uid = ? AND status IN ('open', 'approved') AND publisher IN (" + holes(names) +
    ') ORDER BY status LIMIT 1' // approved first
  ).bind(ctx.user.uid, ...names).first();
}

/** Whose page it is, or null. Two publishers with an admin each can turn out to
 * be one (tools/d1/publishers.js): then the first approved is the one. */
function adminOf(env, { names }) {
  return env.DB.prepare("SELECT id, uid FROM publisher_claims WHERE status = 'approved' AND publisher IN (" + holes(names) +
    ') ORDER BY decided_at, id LIMIT 1').bind(...names).first();
}

/** What the page's buttons need to know. */
async function answer(ctx, found) {
  const [claim, admin] = await Promise.all([claimOf(ctx, found), adminOf(ctx.env, found)]);
  return {
    publisher: found.main,
    name: found.name,
    names: found.names,
    description: found.page.description,
    logo: found.page.logo,
    href: ScopePath.scopeHref('publisher', found.name),
    claim: claim ? claim.status : '',
    claimed: !!admin,
    can_edit: ctx.user.role === 'admin' || (!!admin && admin.uid === ctx.user.uid),
  };
}

export async function publisherFor(ctx, name) {
  return answer(ctx, await find(ctx, name));
}

/** The publishers this member runs or has asked to, for 我的帳戶. */
export async function myPublishers(ctx) {
  const claims = rows(await ctx.env.DB.prepare(
    "SELECT publisher, status FROM publisher_claims WHERE uid = ? AND status IN ('open', 'approved') ORDER BY created_at LIMIT 50"
  ).bind(ctx.user.uid).all());
  return { publishers: await Promise.all(claims.map(async (c) => ({ status: c.status, ...(await shown(ctx.env, c.publisher)) }))) };
}

/** How a recorded name is shown and where. One with no books left has no page. */
async function shown(env, publisher) {
  const found = await publisherNamed(env, publisher);
  return found
    ? { publisher, name: found.name, href: ScopePath.scopeHref('publisher', found.name), total: found.total }
    : { publisher, name: publisher, href: '', total: 0 };
}

export async function addClaim(ctx, write, id, input) {
  const { env, user } = ctx;
  const found = await find(ctx, input.publisher);
  const note = String(input.note || '').trim();
  if (!note) throw new ClaimError(400, 'say who you are at the publisher');
  if (note.length > NOTE_MAX) throw new ClaimError(400, 'note is too long');
  if (await claimOf(ctx, found)) return answer(ctx, found);
  if (await adminOf(env, found)) throw new ClaimError(409, 'this publisher already has an admin');
  const open = await env.DB.prepare("SELECT COUNT(*) AS n FROM publisher_claims WHERE uid = ? AND status = 'open'").bind(user.uid).first('n');
  if (open >= OPEN_CLAIMS) throw new ClaimError(429, 'too many claims waiting');
  // OR IGNORE: the button pressed twice.
  await write(ctx, 'publisher.claim', 'publisher:' + found.page.anchor, null, { claim: id }, [
    env.DB.prepare('INSERT OR IGNORE INTO publisher_claims (id, uid, publisher, note, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(id, user.uid, found.page.anchor, note, now()),
  ]);
  return answer(ctx, found);
}

/** Takes back a claim, or gives up the role. */
export async function dropClaim(ctx, write, input) {
  const found = await find(ctx, input.publisher);
  await write(ctx, 'publisher.leave', 'publisher:' + found.page.anchor, null, null, [
    ctx.env.DB.prepare("UPDATE publisher_claims SET status = 'ended', decided_at = ?, decided_by = ? WHERE uid = ? AND status IN ('open', 'approved')" +
      ' AND publisher IN (' + holes(found.names) + ')').bind(now(), ctx.user.uid, ctx.user.uid, ...found.names),
  ]);
  return answer(ctx, found);
}

/* ------------------------------------------------------------------ editing */

/** Whether another publisher has this name, or an address made from it. */
async function taken(env, found, name, slug) {
  const { names, main, page } = found;
  const [listed, address, book] = await Promise.all([
    env.DB.prepare('SELECT 1 AS yes FROM publishers WHERE slug = ? AND main <> ? LIMIT 1').bind(slug, main).first()
      .catch((err) => { if (/no such table/.test(String(err && err.message))) return null; throw err; }),
    env.DB.prepare('SELECT publisher FROM publisher_addresses WHERE slug = ?').bind(slug).first('publisher'),
    // One added since the table of publishers was last made.
    names.includes(name) ? null : env.DB.prepare('SELECT 1 AS yes FROM books WHERE publisher = ? LIMIT 1').bind(name).first(),
  ]);
  return !!listed || (!!address && address !== page.anchor && !names.includes(address)) || !!book;
}

function jpeg(image) {
  let head = '';
  try { head = atob(image).slice(0, 3); } catch (err) { /* not base64 */ }
  if (head !== '\xff\xd8\xff') throw new ClaimError(400, 'the picture should be a JPEG');
  if (image.length > LOGO_CHARS) throw new ClaimError(413, 'the picture is too large');
  return image;
}

/** Any of `name` ('' for the usual one), `description` and `logo` (a JPEG in
 * base64, '' for none). What is left out stays as it is. */
export async function editPublisher(ctx, write, id, input) {
  const { env } = ctx;
  const found = await find(ctx, input.publisher);
  if (!(await answer(ctx, found)).can_edit) throw new ClaimError(403, 'not an admin of this publisher');
  const { page, main } = found;
  const at = now();
  const before = { name: page.chosen, description: page.description };
  const after = { ...before };
  const statements = [];

  if ('name' in input) {
    let name = String(input.name || '').normalize('NFC').replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim();
    if (name === main) name = '';
    if (name && name !== page.chosen) {
      const slug = ScopePath.scopeSlug(name);
      if ([...name].length > NAME_MAX) throw new ClaimError(400, 'name is too long');
      if (ScopePath.isPlaceholder(name) || (slug === 'x' && name.toLowerCase() !== 'x')) throw new ClaimError(400, 'that is not a name');
      if (offensive(name)) throw new ClaimError(400, 'offensive words');
      if (await taken(env, found, name, slug)) throw new ClaimError(409, 'another publisher has that name');
      statements.push(env.DB.prepare('INSERT OR IGNORE INTO publisher_addresses (slug, publisher) VALUES (?, ?)').bind(slug, page.anchor));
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
    'INSERT INTO publisher_pages (publisher, name, description, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)' +
    ' ON CONFLICT(publisher) DO UPDATE SET name = ?2, description = ?3, updated_at = ?4'
  ).bind(page.anchor, after.name, after.description, at));
  if ('logo' in input) {
    const image = input.logo ? jpeg(String(input.logo)) : '';
    after.logo = image ? id : '';
    statements.push(env.DB.prepare('UPDATE publisher_pages SET logo_id = ?, logo_jpeg = ? WHERE publisher = ?')
      .bind(after.logo, image, page.anchor));
  }
  await write(ctx, 'publisher.update', 'publisher:' + page.anchor, before, after, statements);
  return publisherFor(ctx, main);
}

/** GET /api/publisher-logos/<id>: the picture itself. */
export async function logoImage(env, id) {
  const image = id && await env.DB.prepare("SELECT logo_jpeg FROM publisher_pages WHERE logo_id = ? AND logo_id <> ''").bind(id).first('logo_jpeg');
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

export function openClaims(env) {
  return env.DB.prepare("SELECT COUNT(*) AS n FROM publisher_claims WHERE status = 'open'").first('n');
}

/** What is waiting, oldest first, then who runs what now. */
export async function listClaims(ctx) {
  const { env } = ctx;
  const claims = rows(await env.DB.prepare(
    'SELECT c.id, c.uid, c.publisher, c.note, c.status, c.created_at, p.name AS by_name, p.username, p.email, p.status AS by_status' +
    " FROM publisher_claims c LEFT JOIN people p ON p.uid = c.uid WHERE c.status IN ('open', 'approved')" +
    " ORDER BY c.status = 'approved', c.created_at LIMIT 100"
  ).all());
  return { claims: await Promise.all(claims.map(async (c) => ({ ...c, page: await shown(env, c.publisher) }))) };
}

const DECISIONS = { approved: 'open', refused: 'open', ended: 'approved' };

/** Approving one refuses the others waiting for that publisher. */
export async function decideClaim(ctx, write, id, input) {
  const { env, user } = ctx;
  const to = String(input.status || '');
  if (!Object.hasOwn(DECISIONS, to)) throw new ClaimError(400, 'status is approved, refused or ended');
  const claim = await env.DB.prepare('SELECT publisher, status FROM publisher_claims WHERE id = ?').bind(id).first();
  if (!claim) throw new ClaimError(404, 'no such claim');
  if (claim.status !== DECISIONS[to]) throw new ClaimError(409, 'this claim was already dealt with');
  const at = now();
  const statements = [
    env.DB.prepare('UPDATE publisher_claims SET status = ?, decided_at = ?, decided_by = ? WHERE id = ? AND status = ?')
      .bind(to, at, user.uid, id, claim.status),
  ];
  if (to === 'approved') {
    const found = await find(ctx, claim.publisher);
    if (await adminOf(env, found)) throw new ClaimError(409, 'this publisher already has an admin');
    statements.push(env.DB.prepare("UPDATE publisher_claims SET status = 'refused', decided_at = ?, decided_by = ? WHERE status = 'open' AND id <> ?" +
      ' AND publisher IN (' + holes(found.names) + ')').bind(at, user.uid, id, ...found.names));
  }
  try {
    await write(ctx, 'publisher.' + to, 'publisher:' + claim.publisher, null, { claim: id }, statements);
  } catch (err) {
    // Another approval landed between the check and here.
    if (!/UNIQUE/i.test(String(err && err.message))) throw err;
    throw new ClaimError(409, 'this publisher already has an admin');
  }
  return listClaims(ctx);
}
