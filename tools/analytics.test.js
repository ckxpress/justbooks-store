'use strict';

/**
 * What site/analytics.js lets out: no search words, order numbers, usernames
 * or codes, whatever PostHog's library puts in an event.
 *
 *   node tools/analytics.test.js
 */

const assert = require('assert');
const { page, clean } = require('../site/analytics.js');

const pages = [
  ['/', '', '/'],
  ['/', '#/?q=%E7%A7%81%E4%BA%BA&page=2', '/'],
  ['/', '#/search?q=SECRET', '/search'],
  ['/', '#/shelf', '/shelf'],
  ['/', '#/shelf?s=SECRET', '/shelf'],
  ['/', '#/request/SECRET', '/request'],
  ['/', '#/invite/SECRET', '/invite'],
  ['/', '#/add?title=SECRET', '/add'],
  ['/', '#/u/SECRET', '/@'],
  ['/', '#carry=SECRET', '/'],
  ['/', '#/SECRET', '/'],
  ['/@secret', '', '/@'],
  ['/%40secret', '', '/@'],
  ['/isbn/9786267792230', '', '/isbn/9786267792230'],
  ['/isbn/na00048213', '#/shelf', '/isbn/na00048213'],
  ['/publisher/%E5%8F%B0/', '', '/publisher/%E5%8F%B0/'],
  ['/publisher/%E5%8F%B0/2', '', '/publisher/%E5%8F%B0/'],
  ['/author/A/2/SECRET', '', '/404'],
  ['/browse/', '', '/browse/'],
  ['/SECRET', '', '/404'],
  ['/isbn/1/SECRET', '', '/404'],
];
pages.forEach(([path, hash, want]) => assert.strictEqual(page(path, hash), want, path + hash));

const raw = 'https://justbooks.store/?oobCode=SECRET#/request/SECRET';
const sent = clean({
  uuid: 'u', event: '$pageview', timestamp: 't',
  $set: { email: 'SECRET' }, $set_once: { $initial_current_url: raw },
  properties: {
    token: 'T', distinct_id: 'D', $browser: 'Safari', utm_source: 'news', utm_term: null,
    $current_url: raw, $pathname: '/@SECRET', $session_entry_url: raw, title: 'SECRET', $raw_user_agent: 'SECRET',
    $referrer: 'https://example.com/SECRET?q=SECRET', $prev_pageview_id: 'P', $prev_pageview_pathname: '/@SECRET',
  },
}, '/request', '/shelf');
assert(!JSON.stringify(sent).includes('SECRET'), JSON.stringify(sent));
assert.deepStrictEqual(sent.properties, {
  token: 'T', distinct_id: 'D', $prev_pageview_id: 'P', $browser: 'Safari', utm_source: 'news',
  $host: 'justbooks.store', $pathname: '/request', $current_url: 'https://justbooks.store/request',
  $referrer: 'https://example.com', $referring_domain: 'example.com', $prev_pageview_pathname: '/shelf',
});
['book_shelved', 'book_listed', 'order_placed', 'order_paid', 'order_completed'].forEach((event) => {
  const step = clean({
    uuid: 'u', event, timestamp: 't', $set: { email: 'SECRET' },
    properties: {
      token: 'T', distinct_id: 'D', $session_id: 'S', book: 'SECRET', price: 'SECRET', $current_url: raw,
      $pageview_id: 'SECRET', $prev_pageview_id: 'SECRET', $prev_pageview_pathname: '/isbn/SECRET',
    },
  }, '/isbn/SECRET', '/isbn/SECRET');
  assert.deepStrictEqual(step.properties, {
    token: 'T', distinct_id: 'D', $session_id: 'S', $host: 'justbooks.store', $referrer: '$direct', $referring_domain: '$direct',
  }, event);
});
['$autocapture', '$snapshot', '$identify', '$exception', '$web_vitals'].forEach((event) =>
  assert.strictEqual(clean({ event, properties: {} }, '/', null), null, event));

console.log('analytics: ' + pages.length + ' addresses, 6 events ✓');
