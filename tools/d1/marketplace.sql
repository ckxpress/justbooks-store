-- The marketplace: people, the copies they hold, and the
-- exchanges between them. Additive and idempotent, so it is safe to run on
-- every deploy and every import — the same contract as migrate.sql.
--
-- Unlike everything else in this database, these rows exist nowhere else.
-- books.db in R2 is rebuilt from public datasets and D1 can always be
-- re-imported from it; a copy someone listed or a message they sent cannot.
-- So nothing in tools/d1 may DROP these tables, and import.sh refuses to run
-- schema.sql (which drops `books`) while community records exist.
--
-- Identity is Firebase Authentication's uid. Firebase holds the sign-in
-- (email link only, for now); everything else about a person is here.

CREATE TABLE IF NOT EXISTS users (
  uid TEXT PRIMARY KEY,
  email TEXT,
  name TEXT,
  district TEXT,             -- no longer used: see sf_points
  bio TEXT,
  phone TEXT,                -- for the courier and FPS; a buyer's is shown to the seller
                             -- of an accepted request. Not verified.
  role TEXT NOT NULL DEFAULT 'user',      -- 'user' | 'admin'
  status TEXT NOT NULL DEFAULT 'active',  -- 'active' | 'suspended' | 'deleted'
                             -- (deleted: an empty row, see delete-account.js)
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Members who keep 我的書架 off their public page. No row = public. Its own
-- table for the same reason as payout_accounts.
CREATE TABLE IF NOT EXISTS private_shelves (
  uid TEXT PRIMARY KEY,
  updated_at TEXT NOT NULL
);

-- The full record of a book someone added to the catalogue. Registry records
-- keep theirs in the R2 `docs` blob; a community record has no R2 copy until
-- the nightly export, so its doc lives here and the book page reads it from
-- the Worker. The browse/search row itself is in `books`, dataset 'community'.
CREATE TABLE IF NOT EXISTS community_docs (
  id TEXT PRIMARY KEY,       -- books.id, 'community:<ulid>'
  uid TEXT NOT NULL,
  doc TEXT NOT NULL,         -- JSON, the same record shape the importers build
  status TEXT NOT NULL DEFAULT 'live',    -- 'live' | 'hidden'
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_community_docs_uid ON community_docs(uid, created_at);

-- What members corrected in the catalogue: books they added, or on their pages
-- (workers/search/books.js). `books` holds the corrected values already; this
-- is what tools/build-sqlite.js and tools/d1/sync.js lay over the sources at
-- every rebuild, and what undoing one puts back. One row for each record that
-- a book's page combines.
CREATE TABLE IF NOT EXISTS corrections (
  id TEXT PRIMARY KEY,       -- books.id
  book TEXT NOT NULL,        -- the record that led the page when it was corrected
  fields TEXT NOT NULL,      -- JSON: column of books -> corrected value
  base TEXT NOT NULL,        -- JSON: the same columns as the source had them
  uid TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_corrections_book ON corrections(book);

-- Covers added on the site (workers/search/covers.js), as JPEGs in base64.
-- Both are '' once it is replaced or taken down; the row stays, to lead lists
-- that still name it to the cover the book has now.
CREATE TABLE IF NOT EXISTS covers (
  id TEXT PRIMARY KEY,       -- its address, /api/covers/<id>.jpg
  book TEXT NOT NULL,        -- books.id of the record it was added to
  uid TEXT NOT NULL,
  kind TEXT NOT NULL,        -- 'page': by an admin of the publisher's or author's
                             -- page, or of the shop. 'member': anyone else
  large TEXT NOT NULL,       -- at most 1,000 px, for the book's page
  small TEXT NOT NULL,       -- 320 px across, for lists
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_covers_uid ON covers(uid);

-- The records each was given to. `books.cover` has its address already; this is
-- what a rebuild lays over the sources, as with `corrections`.
CREATE TABLE IF NOT EXISTS cover_records (
  id TEXT PRIMARY KEY,       -- books.id
  cover TEXT NOT NULL,       -- covers.id
  base TEXT                  -- books.cover as the source had it
);
CREATE INDEX IF NOT EXISTS idx_cover_records_cover ON cover_records(cover);

-- One physical book someone has. price NULL = not priced yet (ask me),
-- 0 = free to a good home.
CREATE TABLE IF NOT EXISTS copies (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL,
  uid TEXT NOT NULL,
  condition TEXT,            -- 'new' | 'like-new' | 'good' | 'fair' | 'poor'
  price REAL,
  currency TEXT NOT NULL DEFAULT 'HKD',
  delivery TEXT NOT NULL DEFAULT 'both',  -- no longer used: every copy goes
  district TEXT,                          -- by SF to the buyer's 順豐自提點
  note TEXT,
  status TEXT NOT NULL DEFAULT 'available', -- 'available' | 'reserved' | 'gone' | 'hidden'
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_copies_book ON copies(book_id, status);
CREATE INDEX IF NOT EXISTS idx_copies_uid ON copies(uid, status);

-- B asks A for a copy. Payment is settled between them for now (FPS, PayMe,
-- cash at a meet-up); the states are the same ones a paid flow will need.
--   asked → accepted → posted → received
--   asked → declined | cancelled;  accepted → cancelled
CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY,
  copy_id TEXT NOT NULL,
  book_id TEXT NOT NULL,
  buyer_uid TEXT NOT NULL,
  seller_uid TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'asked',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_requests_buyer ON requests(buyer_uid, updated_at);
CREATE INDEX IF NOT EXISTS idx_requests_seller ON requests(seller_uid, updated_at);
CREATE INDEX IF NOT EXISTS idx_requests_copy ON requests(copy_id, status);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  sender_uid TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_request ON messages(request_id, created_at);

-- Every write, append-only: who did what to which row, and what it held
-- before. It is the moderation trail, the undo, and the per-account rate
-- limit (writes by uid in the last day).
CREATE TABLE IF NOT EXISTS revisions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  uid TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  before TEXT,
  after TEXT,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_revisions_uid ON revisions(uid, at);
CREATE INDEX IF NOT EXISTS idx_revisions_target ON revisions(target);

-- Where a seller is paid. Kept out of `users` because SQLite has no
-- ADD COLUMN IF NOT EXISTS, and this file must stay safe to run twice.
-- fps_id is an FPS proxy: a mobile number, an email or an FPS ID. Shown
-- only to admins, who make the payout.
CREATE TABLE IF NOT EXISTS payout_accounts (
  uid TEXT PRIMARY KEY,
  fps_id TEXT NOT NULL,
  name TEXT NOT NULL,        -- account holder's name, as the bank has it
  updated_at TEXT NOT NULL
);

-- A buyer's FPS payment for one request, taken through Airwallex into
-- Jimbocho's account and paid on to the seller once the book arrives.
--   pending → paid → payout_due → paid_out
--   paid → refund_due → refunded            (cancelled after paying)
-- The payment row's id is the Airwallex merchant_order_id.
CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL UNIQUE,
  buyer_uid TEXT NOT NULL,
  seller_uid TEXT NOT NULL,
  amount REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'HKD',
  fee REAL NOT NULL DEFAULT 0,  -- Jimbocho's cut; the seller gets amount - fee
  intent_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  paid_at TEXT,
  released_at TEXT,          -- buyer confirmed receipt: the seller is owed
  settled_at TEXT,           -- paid out or refunded
  settled_ref TEXT,          -- the admin's note: transfer reference
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_payments_status ON payments(status, updated_at);
CREATE INDEX IF NOT EXISTS idx_payments_intent ON payments(intent_id);

-- Each reader's 順豐自提點: the number of the SF Station or SF Locker their
-- books are sent to. Its address is looked up in site/data/sf-points.json.
-- Private: shown only to the seller of a book they have ordered. Its own
-- table for the same reason as payout_accounts.
CREATE TABLE IF NOT EXISTS sf_points (
  uid TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 我的書架 for signed-in readers: the books they own, whether or not they
-- have listed a copy. Counted in the "most readers hold it" ranking.
-- price is the asking price they noted on the shelf, NULL if none.
CREATE TABLE IF NOT EXISTS shelves (
  uid TEXT NOT NULL,
  book_id TEXT NOT NULL,
  price REAL,
  added_at TEXT,
  PRIMARY KEY (uid, book_id)
);
CREATE INDEX IF NOT EXISTS idx_shelves_book ON shelves(book_id);

-- The latest automatic payout attempt for a payment (AUTO_PAYOUT=1): the
-- Airwallex transfer it made, or why it could not, for the admin list.
CREATE TABLE IF NOT EXISTS payout_attempts (
  payment_id TEXT PRIMARY KEY,
  transfer_id TEXT,
  status TEXT,               -- Airwallex's transfer status, or 'error'
  error TEXT,
  at TEXT NOT NULL
);

-- The latest refund of a payment through Airwallex (workers/search/refunds.js):
-- the refund it made, or why it could not, for the admin list.
CREATE TABLE IF NOT EXISTS refund_attempts (
  payment_id TEXT PRIMARY KEY,
  refund_id TEXT,
  status TEXT NOT NULL,      -- Airwallex's: 'RECEIVED' | 'ACCEPTED' | 'SETTLED' | 'FAILED';
                             -- or 'error' (not made) | 'unknown' (no clear answer)
  error TEXT,
  at TEXT NOT NULL
);

-- Invite-only sign-up: a new account needs an unused invite code, unless
-- OPEN_SIGNUP is "1" or the account is an admin. Each member may hold
-- one invite (admins any number); an unused one can be withdrawn.
CREATE TABLE IF NOT EXISTS invites (
  code TEXT PRIMARY KEY,
  inviter_uid TEXT NOT NULL,
  used_by TEXT,              -- the uid that joined with it
  created_at TEXT NOT NULL,
  used_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_invites_inviter ON invites(inviter_uid);

-- How often each connection asked /api/signin-check this clock hour, to stop
-- a list of addresses being run through it. Past hours are deleted on use.
CREATE TABLE IF NOT EXISTS signin_checks (
  ip TEXT NOT NULL,
  hour TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (ip, hour)
);

-- Photos each member had read by /api/recognize today (UTC), since each one
-- costs money. Past days are deleted on use. The photos are not kept. Those of
-- a page's admin adding covers count apart, with ' covers' after the day.
CREATE TABLE IF NOT EXISTS photo_reads (
  uid TEXT NOT NULL,
  day TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (uid, day)
);

-- Members who used up today's photos (workers/search/photo-cap.js): how many an
-- admin has added for the day, and since when they wait for more, '' if they do
-- not. Past days are deleted on use.
CREATE TABLE IF NOT EXISTS photo_caps (
  uid TEXT NOT NULL,
  day TEXT NOT NULL,
  extra INTEGER NOT NULL DEFAULT 0,
  reached_at TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (uid, day)
);

-- What Open Library said about a book the catalogue lacks (/api/lookup), kept
-- for a month so that it is asked once. '[]' is a book it lacks too. A copy:
-- a member's checked version goes into `books` like any other they add.
CREATE TABLE IF NOT EXISTS outside_books (
  key TEXT PRIMARY KEY,      -- 'isbn:9780143127741' or 'title:…|author|publisher'
  answer TEXT NOT NULL,      -- JSON
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outside_books_at ON outside_books(at);

-- Questions each member had put to Open Library today (UTC).
CREATE TABLE IF NOT EXISTS outside_lookups (
  uid TEXT NOT NULL,
  day TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (uid, day)
);

-- The 6-digit codes in sign-in emails (workers/search/signin.js). Neither the
-- code nor the id the asking page holds is here, only hashes of them. Rows go
-- after a day: they are also the count of codes sent to an address.
CREATE TABLE IF NOT EXISTS signin_codes (
  id_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  tries INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE INDEX IF NOT EXISTS signin_codes_email ON signin_codes (email, created_at);

-- The ISSN of a magazine, and the barcode of that issue where it is known. Many
-- issues share an ISSN, and often a barcode too, so unlike an ISBN neither names
-- a record. `issn` is '' where a correction took it away. From members' books
-- (workers/search/books.js), and the catalogue in git (editions.js).
CREATE TABLE IF NOT EXISTS issns (
  id TEXT PRIMARY KEY,       -- books.id
  issn TEXT NOT NULL,        -- 2415-4385
  code TEXT NOT NULL         -- the barcode's 13, 15 or 18 digits, or ''
);
CREATE INDEX IF NOT EXISTS idx_issns ON issns (issn);

-- The number in /isbn/na<n>, for a book its ISBN cannot name. Handed out by
-- book-numbers.sql and by addBook(), once, and never reused: people share and
-- bookmark these addresses, and the rowids in `books` change on a re-import.
CREATE TABLE IF NOT EXISTS book_numbers (
  n INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE    -- books.id
);

-- Usernames: /@<username>. Everyone gets a random one on joining (seq 0:
-- six letters, without the i, l and o that look like digits, as on 3ook.com)
-- and may choose their own once (seq 1). The highest seq is the current one.
-- Rows are never deleted: the first name keeps leading to its owner and
-- cannot be taken by anyone else. When a member deletes their account the uid
-- is replaced ('deleted:<username>'), so the name leads nowhere. The two keys
-- are what enforce "unique" and "once", even for two requests at the same
-- instant.
CREATE TABLE IF NOT EXISTS usernames (
  username TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq IN (0, 1)),
  created_at TEXT NOT NULL,
  UNIQUE (uid, seq)
);

-- Members from before usernames. The Worker does this itself for anyone new
-- (giveUsername in market.js), so later runs find nobody. OR IGNORE: should
-- two names ever collide, the next run or the next sign-in tries again.
INSERT OR IGNORE INTO usernames (username, uid, seq, created_at)
  SELECT substr('abcdefghjkmnpqrstuvwxyz', 1 + abs(random() % 23), 1) || substr('abcdefghjkmnpqrstuvwxyz', 1 + abs(random() % 23), 1) ||
    substr('abcdefghjkmnpqrstuvwxyz', 1 + abs(random() % 23), 1) || substr('abcdefghjkmnpqrstuvwxyz', 1 + abs(random() % 23), 1) ||
    substr('abcdefghjkmnpqrstuvwxyz', 1 + abs(random() % 23), 1) || substr('abcdefghjkmnpqrstuvwxyz', 1 + abs(random() % 23), 1),
    uid, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM users WHERE status <> 'deleted' AND uid NOT IN (SELECT uid FROM usernames);

-- A profile picture: a JPEG of at most 256 px, in base64. The id is new for
-- every picture and is its address (/api/avatars/<id>), so it can be cached
-- for good.
CREATE TABLE IF NOT EXISTS avatars (
  uid TEXT PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  jpeg TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Who agreed to which version of the terms (TERMS in safety.js), and when.
CREATE TABLE IF NOT EXISTS accepted_terms (
  uid TEXT NOT NULL,
  version TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (uid, version)
);

-- uid does not want to see or deal with blocked_uid. Neither can then order
-- from the other. The blocked member is not told.
CREATE TABLE IF NOT EXISTS blocks (
  uid TEXT NOT NULL,
  blocked_uid TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (uid, blocked_uid)
);

-- What members reported to the admins. target is the id of a user, a copy, a
-- community book or a request; about_uid is the account behind it.
CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  about_uid TEXT NOT NULL,
  reason TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',    -- 'open' | 'closed'
  created_at TEXT NOT NULL,
  closed_at TEXT,
  closed_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_reports_status ON reports(status, created_at);

-- iPhones to notify (workers/search/push.js): Apple's token for the app on that
-- phone, and who is signed in there.
CREATE TABLE IF NOT EXISTS devices (
  token TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_devices_uid ON devices(uid);

-- Orders whose status changed other than by this member's own doing, until
-- they open the order (workers/search/news.js): the dot on the site.
CREATE TABLE IF NOT EXISTS order_news (
  uid TEXT NOT NULL,
  request_id TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (uid, request_id)
);

-- When each of the shop's admins last looked at 管理 (workers/search/admin-items.js).
CREATE TABLE IF NOT EXISTS admin_seen (
  uid TEXT PRIMARY KEY,
  at TEXT NOT NULL
);

-- The last day, in Hong Kong, each member was sent the daily email
-- (workers/search/daily-mail.js), so that nobody gets it twice.
CREATE TABLE IF NOT EXISTS daily_mail (
  uid TEXT PRIMARY KEY,
  day TEXT NOT NULL
);

-- The days, in Hong Kong, whose totals PostHog has (workers/search/totals.js).
CREATE TABLE IF NOT EXISTS totals_sent (
  day TEXT PRIMARY KEY       -- 2027-01-02
);

-- What a member wants done with a book on their own shelf once it is sold
-- (workers/search/sold.js). No row = not chosen yet, so the next sale asks.
CREATE TABLE IF NOT EXISTS after_sale (
  uid TEXT PRIMARY KEY,
  choice TEXT NOT NULL,      -- 'remove' | 'keep'
  updated_at TEXT NOT NULL
);

-- Finished orders whose book was on the seller's shelf. 'ask' until they answer.
CREATE TABLE IF NOT EXISTS sold_books (
  request_id TEXT PRIMARY KEY,
  uid TEXT NOT NULL,         -- the seller
  book_id TEXT NOT NULL,     -- the record their shelf had it under
  state TEXT NOT NULL,       -- 'ask' | 'remove' | 'keep'
  at TEXT NOT NULL
);

-- Members who asked to run a publisher's page (workers/search/page-admin.js).
-- An approved claim is what makes them its admin; only the shop's admins approve.
CREATE TABLE IF NOT EXISTS publisher_claims (
  id TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  publisher TEXT NOT NULL,                -- a name as in books.publisher
  note TEXT NOT NULL,                     -- who they are, for checking
  status TEXT NOT NULL DEFAULT 'open',    -- 'open' | 'approved' | 'refused' | 'ended'
  created_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_publisher_claims_live ON publisher_claims(uid, publisher) WHERE status IN ('open', 'approved');
-- A publisher had one admin at most until Dec 2026. An author still has.
DROP INDEX IF EXISTS idx_publisher_claims_admin;
CREATE INDEX IF NOT EXISTS idx_publisher_claims_publisher ON publisher_claims(publisher, status);
CREATE INDEX IF NOT EXISTS idx_publisher_claims_status ON publisher_claims(status, created_at);

-- Claims to publishers' and authors' pages that were approved or refused, until
-- the member has seen it: the dot on the site.
CREATE TABLE IF NOT EXISTS claim_news (
  claim TEXT PRIMARY KEY,                 -- publisher_claims.id or author_claims.id
  uid TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_claim_news_uid ON claim_news(uid);

-- What a publisher's admin set on its page. Kept under a recorded name, so that
-- it stays with the books when tools/d1/publishers.js picks another main one.
CREATE TABLE IF NOT EXISTS publisher_pages (
  publisher TEXT PRIMARY KEY,             -- a name as in books.publisher
  name TEXT NOT NULL DEFAULT '',          -- the name to show, '' for the usual one
  description TEXT NOT NULL DEFAULT '',
  logo_id TEXT NOT NULL DEFAULT '',       -- its address, new for every picture
  logo_jpeg TEXT NOT NULL DEFAULT '',     -- base64
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_publisher_pages_logo ON publisher_pages(logo_id) WHERE logo_id <> '';

-- More of what its admin set, by the same name: a row here has one there.
CREATE TABLE IF NOT EXISTS publisher_profiles (
  publisher TEXT PRIMARY KEY,             -- as in publisher_pages
  slug TEXT NOT NULL DEFAULT '',          -- its address now, '' for the one the name gives
  contacts TEXT NOT NULL DEFAULT '{}'     -- JSON, by the kinds in tools/lib/contacts.js
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_publisher_profiles_slug ON publisher_profiles(slug) WHERE slug <> '';

-- Every address a publisher was given, by a chosen name or by itself. Never
-- deleted, so links keep working after it changes again.
CREATE TABLE IF NOT EXISTS publisher_addresses (
  slug TEXT PRIMARY KEY,                  -- /publisher/<slug>/
  publisher TEXT NOT NULL                 -- as in publisher_pages
);

-- The same four for authors, by a name as site/author-names.js reads it from
-- books.authors. page-admin.js serves both, so the columns are named alike.
CREATE TABLE IF NOT EXISTS author_claims (
  id TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  author TEXT NOT NULL,
  note TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',    -- 'open' | 'approved' | 'refused' | 'ended'
  created_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_author_claims_live ON author_claims(uid, author) WHERE status IN ('open', 'approved');
CREATE UNIQUE INDEX IF NOT EXISTS idx_author_claims_admin ON author_claims(author) WHERE status = 'approved';
CREATE INDEX IF NOT EXISTS idx_author_claims_author ON author_claims(author, status);
CREATE INDEX IF NOT EXISTS idx_author_claims_status ON author_claims(status, created_at);

-- Authors' pages that link to the page of the member who runs them, and back.
-- Only the member turns it on. It ends with the claim.
CREATE TABLE IF NOT EXISTS shown_authors (
  claim TEXT PRIMARY KEY,                 -- author_claims.id
  uid TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_shown_authors_uid ON shown_authors(uid);

CREATE TABLE IF NOT EXISTS author_pages (
  author TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  logo_id TEXT NOT NULL DEFAULT '',       -- their photo
  logo_jpeg TEXT NOT NULL DEFAULT '',
  uid TEXT NOT NULL DEFAULT '',           -- the member who set it, '' for the shop:
                                          -- it is about a person, so it goes
                                          -- with their account
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_author_pages_logo ON author_pages(logo_id) WHERE logo_id <> '';

CREATE TABLE IF NOT EXISTS author_profiles (
  author TEXT PRIMARY KEY,
  slug TEXT NOT NULL DEFAULT '',
  contacts TEXT NOT NULL DEFAULT '{}'
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_author_profiles_slug ON author_profiles(slug) WHERE slug <> '';

CREATE TABLE IF NOT EXISTS author_addresses (
  slug TEXT PRIMARY KEY,                  -- /author/<slug>/
  author TEXT NOT NULL
);

-- A user with their current username and picture.
CREATE VIEW IF NOT EXISTS people AS
  SELECT u.*,
    (SELECT n.username FROM usernames n WHERE n.uid = u.uid ORDER BY n.seq DESC LIMIT 1) AS username,
    (SELECT MAX(n.seq) FROM usernames n WHERE n.uid = u.uid) AS renamed,
    (SELECT a.id FROM avatars a WHERE a.uid = u.uid) AS avatar
  FROM users u;

-- Lists of books from members (workers/search/lists.js). A member's first waits
-- for one of the shop's admins.
CREATE TABLE IF NOT EXISTS member_lists (
  id TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  status TEXT NOT NULL,                   -- 'open' | 'approved' | 'refused' | 'hidden'
  own INTEGER NOT NULL DEFAULT 0,         -- 1: its books go on their shelf too
  n INTEGER NOT NULL DEFAULT 0,           -- books sent
  added INTEGER NOT NULL DEFAULT 0,       -- and in the catalogue
  note TEXT NOT NULL DEFAULT '',          -- why it was refused, for the member
  news INTEGER NOT NULL DEFAULT 0,        -- 1: decided, and they have not seen it
  created_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT                         -- NULL if it went straight in
);
CREATE INDEX IF NOT EXISTS idx_member_lists_uid ON member_lists(uid, created_at);
CREATE INDEX IF NOT EXISTS idx_member_lists_status ON member_lists(status, created_at);

-- The books of a list that are not in the catalogue yet. Deleted once they are,
-- or once the list is refused.
CREATE TABLE IF NOT EXISTS list_books (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  list TEXT NOT NULL,
  title TEXT NOT NULL,
  sure INTEGER NOT NULL,                  -- 1: the member said it is none of those like it
  doc TEXT NOT NULL                       -- JSON, as in community_docs; own: false if it is not for their shelf, picture: list_covers.id
);
CREATE INDEX IF NOT EXISTS idx_list_books_list ON list_books(list, id);
CREATE INDEX IF NOT EXISTS idx_list_books_title ON list_books(title);

-- Covers for the books in list_books, which have no record to give them to yet.
-- A row is made with the book and filled when the picture comes, which can be
-- after the book was added: `book` is then its record.
CREATE TABLE IF NOT EXISTS list_covers (
  id TEXT PRIMARY KEY,                    -- `picture` in list_books.doc
  list TEXT NOT NULL,
  book TEXT,                              -- books.id, once it is added
  large TEXT NOT NULL DEFAULT '',         -- as in covers
  small TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_list_covers_list ON list_covers(list);

-- AI apps that members connected to their account (workers/search/oauth.js),
-- one row for each connection. Tokens and codes are kept as SHA-256 only.
CREATE TABLE IF NOT EXISTS mcp_grants (
  id TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  client_id TEXT NOT NULL,   -- the address of the app's own document, or 'app.…'
  name TEXT NOT NULL,        -- as the app calls itself: nobody checked it
  host TEXT NOT NULL,        -- the site it is on, '' for a program on a computer
  scope TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,   -- PKCE, S256
  code_hash TEXT NOT NULL,
  access_hash TEXT,          -- from here on NULL until the app collects its tokens
  access_until TEXT,
  old_access_hash TEXT,      -- the one before, for requests on their way: it runs out as it would have
  old_access_until TEXT,
  refresh_hash TEXT,
  old_refresh_hash TEXT,     -- the one before, good for a minute more
  created_at TEXT NOT NULL,
  renewed_at TEXT NOT NULL,
  day TEXT,                  -- the last day it was used (UTC), and how often then
  n INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_mcp_grants_uid ON mcp_grants(uid);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mcp_grants_code ON mcp_grants(code_hash);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mcp_grants_access ON mcp_grants(access_hash);
CREATE INDEX IF NOT EXISTS idx_mcp_grants_old_access ON mcp_grants(old_access_hash);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mcp_grants_refresh ON mcp_grants(refresh_hash);
CREATE INDEX IF NOT EXISTS idx_mcp_grants_old ON mcp_grants(old_refresh_hash);
