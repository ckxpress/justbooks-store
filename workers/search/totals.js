/**
 * The day's totals, for the KPI dashboard in PostHog: how many members, books,
 * covers, sellers and orders there are. Counts of everyone together, never
 * who, which book or which order; /privacy says so.
 *
 * site/analytics.js counts visits in the browser, where it cannot see these
 * and a blocker can hide the rest. Here they come from the database, with the
 * daily email at 8 in the morning, one `daily_totals` event for each day in
 * Hong Kong that has ended and was not sent yet. So the first run also sends
 * the days since the first member, and a failed one is made up for the next.
 */

// PostHog's public token, as in site/analytics.js: it can only send events.
const TOKEN = 'phc_zsgPTep3mJrcmSe3DBUFN4DAtXUkm7dgrNffzP4nJULK';
const URL = 'https://us.i.posthog.com/batch/';
const DAY = 86400000;
const HK = 8 * 3600000;

/* What can be counted for any day: ?1 is its start, ?2 its end, ?3 six days
 * before its start. Those who have left since are not in the past either. */
const ANY_DAY = {
  members: "SELECT COUNT(*) FROM users WHERE status = 'active' AND created_at < ?2",
  members_new: "SELECT COUNT(*) FROM users WHERE status = 'active' AND created_at >= ?1 AND created_at < ?2",
  // Who changed anything: a shelf alone is not in `revisions`.
  members_active: "SELECT COUNT(DISTINCT uid) FROM (" + did('?1') + ')',
  members_active_7d: "SELECT COUNT(DISTINCT uid) FROM (" + did('?3') + ')',
  members_with_shelf: "SELECT COUNT(DISTINCT uid) FROM shelves WHERE COALESCE(added_at, '') < ?2",
  shelf_books: "SELECT COUNT(*) FROM shelves WHERE COALESCE(added_at, '') < ?2",
  books_by_members: "SELECT COUNT(*) FROM community_docs WHERE status = 'live' AND created_at < ?2",
  covers_by_members: "SELECT COUNT(*) FROM covers WHERE small <> '' AND at < ?2",
  publishers_joined: "SELECT COUNT(DISTINCT publisher) FROM publisher_claims WHERE status = 'approved' AND decided_at < ?2",
  authors_joined: "SELECT COUNT(DISTINCT author) FROM author_claims WHERE status = 'approved' AND decided_at < ?2",
  listed: 'SELECT COUNT(*) FROM copies WHERE created_at >= ?1 AND created_at < ?2',
  orders: 'SELECT COUNT(*) FROM requests WHERE created_at >= ?1 AND created_at < ?2',
  orders_received: "SELECT COUNT(*) FROM revisions WHERE action = 'request.received' AND at >= ?1 AND at < ?2",
  sales_hkd: "SELECT COALESCE(SUM(amount), 0) FROM payments WHERE status IN ('payout_due', 'paid_out') AND released_at >= ?1 AND released_at < ?2",
};
/* What the database only knows as it is now, so only for the day just ended. */
const NOW = {
  books: 'SELECT COUNT(*) FROM books',
  books_with_cover: "SELECT COUNT(*) FROM books WHERE cover <> ''",
  for_sale: "SELECT COUNT(*) FROM copies WHERE status = 'available'",
  sellers: "SELECT COUNT(DISTINCT uid) FROM copies WHERE status = 'available'",
};

function did(since) {
  return "SELECT uid FROM revisions WHERE uid <> 'system' AND action <> 'user.delete' AND at >= " + since + ' AND at < ?2' +
    ' UNION SELECT uid FROM shelves WHERE added_at >= ' + since + ' AND added_at < ?2';
}

/** The day in Hong Kong that `at` falls on, as the time it began. */
const startOf = (at) => Math.floor((at + HK) / DAY) * DAY - HK;
const nameOf = (start) => new Date(start + HK).toISOString().slice(0, 10);
const iso = (at) => new Date(at).toISOString();

async function totalsOf(env, start, latest) {
  const wanted = latest ? { ...ANY_DAY, ...NOW } : ANY_DAY;
  const keys = Object.keys(wanted);
  const found = await env.DB.batch(keys.map((key) => {
    const given = [iso(start), iso(start + DAY), iso(start - 6 * DAY)];
    const uses = Math.max(0, ...[1, 2, 3].filter((n) => wanted[key].includes('?' + n)));
    const query = env.DB.prepare(wanted[key].replace(/^SELECT (.*?) FROM/, 'SELECT $1 AS n FROM'));
    return uses ? query.bind(...given.slice(0, uses)) : query;
  }));
  return Object.fromEntries(keys.map((key, i) => [key, found[i].results[0].n]));
}

/** Sends the days that are due. `at` is when the trigger was. */
export async function sendTotals(env, at) {
  const today = startOf(at);
  const first = await env.DB.prepare('SELECT MIN(created_at) AS at FROM users').first('at');
  if (!first) return 0;
  const res = await env.DB.prepare('SELECT day FROM totals_sent').all();
  const sent = new Set((res.results || []).map((r) => r.day));
  const batch = [];
  for (let start = startOf(Date.parse(first)); start < today; start += DAY) {
    const day = nameOf(start);
    if (sent.has(day)) continue;
    batch.push({
      event: 'daily_totals',
      // The same for a day sent twice, which PostHog then keeps once.
      uuid: day.replace(/-/g, '') + '-0000-4000-8000-000000000000',
      distinct_id: 'justbooks.store',
      timestamp: iso(start + DAY / 2),
      properties: { ...(await totalsOf(env, start, start + DAY === today)), day, $process_person_profile: false, $geoip_disable: true },
    });
  }
  if (!batch.length) return 0;
  const send = env.__fetch || fetch;
  const answer = await send(URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ api_key: TOKEN, batch }),
  });
  if (!answer.ok) throw new Error('totals not sent: PostHog said ' + answer.status);
  await env.DB.batch(batch.map((e) => env.DB.prepare('INSERT OR IGNORE INTO totals_sent (day) VALUES (?)').bind(e.properties.day)));
  console.log('daily totals', batch.length + ' sent');
  return batch.length;
}
