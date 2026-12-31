# The connector for AI apps

Members can add 義守書店 to Claude, ChatGPT, Cursor and other apps that take a
remote MCP server, by pasting one address:

> `https://justbooks.store/mcp`

It is on 我的帳戶 → 連接 AI 助手, with the apps connected so far and 移除.
Every app signs in as the member who added it, so only members can use it.

## Turning it on

Two routes, set once in the Cloudflare dashboard, as for the
[book pages](book-urls.md):

> justbooks.store → Workers Routes → Add route
> - `justbooks.store/mcp*` → Worker `jimbocho-search`
> - `justbooks.store/.well-known/oauth-*` → Worker `jimbocho-search`

Until they exist the address answers 404 from GitHub Pages and no app can
connect. `curl -i -X POST https://justbooks.store/mcp` should answer 401 with
a `www-authenticate` header.

## What an app can do

| Tool | |
|---|---|
| `search_books` | the catalogue, by words, ISBN and year |
| `get_book` | one book, the copies for sale, and whether it is on the member's shelf |
| `find_copies_for_sale` | what members are selling |
| `get_my_shelf` | the member's own shelf, also when it is private |
| `add_to_my_shelf`, `remove_from_my_shelf` | up to 20 books at a time; not for a suspended member |

It cannot list, buy or pay, and no tool returns an email, a phone number,
payout details or an order. One connection may make 3,000 requests a day.

Tools for publishers, authors and sellers would each get a scope of their own
beside `shelf`, so that apps connected today do not gain them unasked.

## How it works

- `workers/search/mcp.js` is the protocol and the tools. It answers both the
  2026-07-28 version, where each request stands alone, and the ones before,
  which begin with `initialize`. There are no sessions and no streams.
- `workers/search/oauth.js` is signing in: OAuth 2.1 with PKCE. An app is known
  by the document it publishes about itself, or registers; registering stores
  nothing. `/mcp/authorize` leads to `#/connect` on the site, where the member
  is signed in and agrees.
- The app's name is its own claim. The page therefore also shows the site the
  member will be sent to, which the app must have named beforehand.
- An access token lasts an hour. Renewing replaces both tokens; using an old
  one more than a minute later ends the connection. 90 days unused ends it too.
- `mcp_grants` in D1 has a row for each connection, with hashes of the tokens.
  移除 and deleting the account delete it.

Test: `npm run test:mcp`.
