/**
 * Lets a member connect an AI app (Claude, ChatGPT, Cursor…) to their account:
 * the OAuth 2.1 side of https://justbooks.store/mcp, whose tools are in mcp.js.
 * docs/ai-connector.md has the whole picture.
 *
 * An app is known by the address of a document it publishes about itself (a
 * Client ID Metadata Document), or registers. Registering stores nothing: the
 * client id handed out is the registration itself, encoded. It is worth no
 * less than a row in a table that anyone may write to.
 *
 * The member agrees on the site (#/connect, site/market.js), where they are
 * signed in. What the app then holds is tokens of our own, good for /mcp and
 * nothing else. Only their hashes are kept, one row of `mcp_grants` for each
 * connection.
 */

export const ORIGIN = 'https://justbooks.store';
export const RESOURCE = ORIGIN + '/mcp';
/* What every connection may do, and what the member may allow besides. */
export const SCOPE = 'shelf';
export const BOOKS = 'books';
const SCOPES = [SCOPE, BOOKS];

const CODE_MINUTES = 5;
const ACCESS_SECONDS = 3600;
/* An app that has not renewed its access for this long has to ask again. */
const IDLE_DAYS = 90;
/* A renewal whose answer was lost on the way may be tried again with the token
 * it replaced. After this, an old token means that someone else has a copy. */
const RETRY_SECONDS = 60;
const CLIENT_CHARS = 2000;
const DOCUMENT_BYTES = 64 * 1024;

class ConnectError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** As RFC 6749 wants errors told: `code` is one of its own. */
class OAuthError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const utf8 = (s) => new TextEncoder().encode(s);
const ago = (seconds) => new Date(Date.now() - seconds * 1000).toISOString();

function b64url(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(s) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

const secret = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
const hash = async (s) => b64url(await crypto.subtle.digest('SHA-256', utf8(s)));

/* ----------------------------------------------------------------- clients */

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])$/;
/* Editors that register a scheme without the dot RFC 8252 asks for. */
const EDITORS = /^(cursor|vscode|vscode-insiders|windsurf):$/;

/** An address a member may be sent back to. Never one that runs as a script. */
function returnable(uri) {
  let url;
  try { url = new URL(uri); } catch (err) { return false; }
  if (url.hash || url.username || url.password) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:') return LOOPBACK.test(url.hostname);
  return EDITORS.test(url.protocol) || /^[a-z][a-z0-9+-]*(\.[a-z0-9+-]+)+:$/.test(url.protocol);
}

/** Whether `uri` is one of the client's. A program on the member's own
 * computer listens on whichever port is free, so that is not compared. */
function registered(client, uri) {
  if (client.redirects.includes(uri)) return true;
  const portless = (s) => {
    const url = new URL(s);
    if (url.protocol !== 'http:' || !LOOPBACK.test(url.hostname)) return null;
    url.port = '';
    return url.href;
  };
  const asked = portless(uri);
  return !!asked && client.redirects.some((one) => portless(one) === asked);
}

const nameOf = (s) => String(s || '').replace(/[\p{C}\p{Z}\s]+/gu, ' ').trim().slice(0, 60);

function asClient(doc) {
  const redirects = (Array.isArray(doc.redirect_uris) ? doc.redirect_uris : [])
    .filter((uri) => typeof uri === 'string' && returnable(uri)).slice(0, 20);
  return { name: nameOf(doc.client_name), redirects };
}

/** The document at an https client id, read with care: whoever is signed in
 * chooses the address. A Worker cannot reach a private network. */
async function published(env, id) {
  let url;
  try { url = new URL(id); } catch (err) { throw new ConnectError(400, 'unknown app'); }
  if (url.protocol !== 'https:' || url.pathname === '/' || url.hash || url.username || url.password || url.port || url.hostname === new URL(ORIGIN).hostname) {
    throw new ConnectError(400, 'unknown app');
  }
  let doc;
  try {
    const res = await (env.__fetch || fetch)(id, {
      headers: { accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(5000),
    });
    if (res.status !== 200) throw new Error('answered ' + res.status);
    let text = '';
    let bytes = 0;
    const decoder = new TextDecoder();
    for await (const chunk of res.body) {
      bytes += chunk.length;
      if (bytes > DOCUMENT_BYTES) throw new Error('too large');
      text += decoder.decode(chunk, { stream: true });
    }
    doc = JSON.parse(text);
  } catch (err) {
    console.error('client document', url.hostname, err && err.message);
    throw new ConnectError(502, 'could not read about this app');
  }
  if (!doc || doc.client_id !== id) throw new ConnectError(400, 'unknown app');
  return { ...asClient(doc), host: url.hostname };
}

async function clientOf(env, id) {
  id = String(id || '');
  if (id.length > CLIENT_CHARS) throw new ConnectError(400, 'unknown app');
  if (id.startsWith('https://')) return published(env, id);
  try {
    if (id.startsWith('app.')) return { ...asClient(JSON.parse(fromB64url(id.slice(4)))), host: '' };
  } catch (err) { /* not one of ours */ }
  throw new ConnectError(400, 'unknown app');
}

/** POST /mcp/register (RFC 7591), for apps without a document of their own. */
function register(input) {
  const { name, redirects } = asClient(input || {});
  if (!redirects.length) throw new OAuthError('invalid_redirect_uri', 'no redirect_uris that can be used');
  const id = 'app.' + b64url(utf8(JSON.stringify({ client_name: name, redirect_uris: redirects })));
  if (id.length > CLIENT_CHARS) throw new OAuthError('invalid_client_metadata', 'too long');
  return {
    client_id: id,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: name,
    redirect_uris: redirects,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    scope: SCOPES.join(' '),
  };
}

/* ------------------------------------------------- asking the member */

const ours = (resource) => !resource || String(resource).replace(/\/$/, '') === RESOURCE;

/** What an app asked for, checked. Nothing wrong is ever sent back to it:
 * the member is told, on our own page. */
async function asked(env, input) {
  const q = input && typeof input.query === 'object' && input.query ? input.query : {};
  const client = await clientOf(env, q.client_id);
  const redirect = String(q.redirect_uri || '');
  if (!returnable(redirect) || !registered(client, redirect)) throw new ConnectError(400, 'unknown app');
  if (q.response_type !== 'code' || q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge || '')) {
    throw new ConnectError(400, 'this app does not connect safely');
  }
  if (!ours(q.resource)) throw new ConnectError(400, 'this app asked for another site');
  const url = new URL(redirect);
  return {
    client, redirect, clientId: String(q.client_id), challenge: q.code_challenge, state: q.state,
    app: {
      name: client.name || client.host || url.hostname || url.protocol,
      // Where the member ends up, which no app can lie about.
      goes: LOOPBACK.test(url.hostname) || !/^https?:$/.test(url.protocol) ? '' : url.hostname,
    },
  };
}

/** POST /api/connect/app: who is asking, for the page to show. */
export async function connectingApp({ env }, input) {
  return { app: (await asked(env, input)).app };
}

/** POST /api/connect { query, allow, books }: the member's answer, and where to go
 * with it. With `books` the app may also add books to the catalogue: theirs to
 * tick, whatever scopes the app asked for. */
export async function connect({ env, user }, newId, input) {
  if (user.status !== 'active') throw new ConnectError(403, 'this account is suspended');
  const { client, app, redirect, clientId, challenge, state } = await asked(env, input);
  const to = new URL(redirect);
  if (state !== undefined) to.searchParams.set('state', String(state));
  to.searchParams.set('iss', ORIGIN);
  if (input.allow !== true) {
    to.searchParams.set('error', 'access_denied');
    return { redirect: to.href };
  }
  const code = secret();
  await env.DB.batch([
    // Agreed to and never collected, or long unused.
    env.DB.prepare('DELETE FROM mcp_grants WHERE (refresh_hash IS NULL AND created_at < ?) OR renewed_at < ?').bind(ago(86400), ago(IDLE_DAYS * 86400)),
    env.DB.prepare(
      'INSERT INTO mcp_grants (id, uid, client_id, name, host, scope, redirect_uri, challenge, code_hash, created_at, renewed_at)' +
      ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(newId(), user.uid, clientId, app.name, client.host || app.goes, input.books === true ? SCOPES.join(' ') : SCOPE, redirect, challenge, await hash(code), ago(0), ago(0)),
  ]);
  to.searchParams.set('code', code);
  return { redirect: to.href };
}

/** Whether a connection with this scope may add books to the catalogue. */
export const mayAdd = (scope) => String(scope).split(' ').includes(BOOKS);

/** GET /api/me/connections */
export async function connections({ env, user }) {
  const res = await env.DB.prepare(
    'SELECT id, name, host, scope, created_at, day FROM mcp_grants WHERE uid = ? AND refresh_hash IS NOT NULL AND renewed_at > ? ORDER BY created_at DESC'
  ).bind(user.uid, ago(IDLE_DAYS * 86400)).all();
  return { address: RESOURCE, connections: (res.results || []).map(({ scope, ...c }) => ({ ...c, books: mayAdd(scope) })) };
}

/** DELETE /api/me/connections/<id>: its tokens stop working at once. */
export async function disconnect(ctx, id) {
  await ctx.env.DB.prepare('DELETE FROM mcp_grants WHERE id = ? AND uid = ?').bind(id, ctx.user.uid).run();
  return connections(ctx);
}

/* ------------------------------------------------------------------ tokens */

const noSuchGrant = () => new OAuthError('invalid_grant', 'connect again');

async function issue(env, grant, was) {
  const access = secret();
  const refresh = secret();
  // Only if nobody else has just used the same code or token.
  const won = await env.DB.prepare(
    'UPDATE mcp_grants SET old_access_hash = access_hash, old_access_until = access_until, access_hash = ?, access_until = ?, old_refresh_hash = refresh_hash, refresh_hash = ?, renewed_at = ?' +
    ' WHERE id = ? AND refresh_hash IS ? RETURNING id'
  ).bind(await hash(access), ago(-ACCESS_SECONDS), await hash(refresh), ago(0), grant.id, was).first();
  if (!won) throw noSuchGrant();
  return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_SECONDS, refresh_token: refresh, scope: grant.scope };
}

/** POST /mcp/token */
async function token(env, form) {
  if (!ours(form.get('resource'))) throw new OAuthError('invalid_target', 'tokens are only for ' + RESOURCE);
  const find = async (column, value) => {
    const row = value && await env.DB.prepare('SELECT * FROM mcp_grants WHERE ' + column + ' = ?').bind(await hash(value)).first();
    if (!row || row.client_id !== form.get('client_id')) throw noSuchGrant();
    return row;
  };
  const drop = async (id) => {
    await env.DB.prepare('DELETE FROM mcp_grants WHERE id = ?').bind(id).run();
    throw noSuchGrant();
  };

  if (form.get('grant_type') === 'authorization_code') {
    const grant = await find('code_hash', form.get('code'));
    // Used twice: one of the two is not the app the member agreed to.
    if (grant.refresh_hash) return drop(grant.id);
    if (grant.created_at < ago(CODE_MINUTES * 60) || grant.redirect_uri !== form.get('redirect_uri') ||
      await hash(form.get('code_verifier') || '') !== grant.challenge) throw noSuchGrant();
    return issue(env, grant, null);
  }
  if (form.get('grant_type') === 'refresh_token') {
    const given = form.get('refresh_token') || '';
    const old = await find('refresh_hash', given).catch(() => null);
    const grant = old || await find('old_refresh_hash', given);
    if (grant.renewed_at < ago(IDLE_DAYS * 86400)) return drop(grant.id);
    if (!old && grant.renewed_at < ago(RETRY_SECONDS)) return drop(grant.id);
    return issue(env, grant, grant.refresh_hash);
  }
  throw new OAuthError('unsupported_grant_type', 'authorization_code or refresh_token');
}

/** POST /mcp/revoke (RFC 7009): the app itself lets go. */
async function revoke(env, form) {
  const h = await hash(form.get('token') || '');
  await env.DB.prepare('DELETE FROM mcp_grants WHERE (refresh_hash = ?1 OR access_hash = ?1) AND client_id = ?2').bind(h, form.get('client_id') || '').run();
  return {};
}

/**
 * Whose access token this is, or null. Counts the request on the way:
 * { uid, name, scope, n }, where name is the app's and n is how many this connection made today (UTC).
 */
export async function grantOf(env, access) {
  if (!access) return null;
  return env.DB.prepare(
    'UPDATE mcp_grants SET n = CASE WHEN day = ?1 THEN n + 1 ELSE 1 END, day = ?1' +
    ' WHERE (access_hash = ?2 AND access_until > ?3) OR (old_access_hash = ?2 AND old_access_until > ?3) RETURNING uid, name, scope, n'
  ).bind(ago(0).slice(0, 10), await hash(access), ago(0)).first();
}

/* ------------------------------------------------------------------ routes */

const AT_RESOURCE = '/.well-known/oauth-protected-resource';

/** The header that tells an app where to begin. */
export const CHALLENGE = 'Bearer resource_metadata="' + ORIGIN + AT_RESOURCE + '/mcp", scope="' + SCOPES.join(' ') + '"';

/* Any page may call these: they go by tokens in the request, not by a cookie
 * the browser would add. */
export const OPEN = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, accept, mcp-protocol-version, mcp-session-id, mcp-method, mcp-name, last-event-id',
  'access-control-expose-headers': 'www-authenticate',
  'access-control-max-age': '86400',
};

const answer = (body, status = 200, cache = 'no-store') => new Response(JSON.stringify(body), {
  status, headers: { ...OPEN, 'content-type': 'application/json', 'cache-control': cache },
});

const post = (request) => { if (request.method !== 'POST') throw new OAuthError('invalid_request', 'POST only', 405); };

async function text(request) {
  const body = await request.text();
  if (body.length > 16 * 1024) throw new OAuthError('invalid_request', 'request too large', 413);
  return body;
}

/** The answer to an address of this module's, or null for any other. */
export async function oauth(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/$/, '');
  try {
    if (path === AT_RESOURCE || path === AT_RESOURCE + '/mcp') {
      return answer({
        resource: RESOURCE,
        resource_name: '義守書店 Just Books',
        authorization_servers: [ORIGIN],
        scopes_supported: SCOPES,
        bearer_methods_supported: ['header'],
        resource_policy_uri: ORIGIN + '/privacy',
      }, 200, 'public, max-age=3600');
    }
    if (path === '/.well-known/oauth-authorization-server') {
      return answer({
        issuer: ORIGIN,
        authorization_endpoint: RESOURCE + '/authorize',
        token_endpoint: RESOURCE + '/token',
        registration_endpoint: RESOURCE + '/register',
        revocation_endpoint: RESOURCE + '/revoke',
        response_types_supported: ['code'],
        response_modes_supported: ['query'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        revocation_endpoint_auth_methods_supported: ['none'],
        scopes_supported: SCOPES,
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
      }, 200, 'public, max-age=3600');
    }
    // The site takes it from here: that is where the member is signed in.
    if (path === '/mcp/authorize') {
      return new Response(null, { status: 302, headers: { location: ORIGIN + '/#/connect' + url.search, 'cache-control': 'no-store' } });
    }
    if (path === '/mcp/register') {
      post(request);
      let input;
      try { input = JSON.parse(await text(request)); } catch (err) { throw err.code ? err : new OAuthError('invalid_client_metadata', 'not JSON'); }
      return answer(register(input), 201);
    }
    if (path === '/mcp/token') { post(request); return answer(await token(env, new URLSearchParams(await text(request)))); }
    if (path === '/mcp/revoke') { post(request); return answer(await revoke(env, new URLSearchParams(await text(request)))); }
  } catch (err) {
    if (err instanceof OAuthError) return answer({ error: err.code, error_description: err.message }, err.status);
    console.error('oauth', path, err && err.message);
    return answer({ error: 'server_error' }, 500);
  }
  return null;
}
