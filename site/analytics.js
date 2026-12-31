/**
 * PostHog: which pages are opened, by how many readers, from where, and how
 * many get from a shelf or a purchase's first step to its last (STEPS).
 *
 * Addresses here can hold what a reader typed or who they are looking at:
 * search words, order numbers, usernames, invite and sign-in codes. So nothing
 * PostHog's library collects is sent as it stands. clean() writes each event
 * anew, from page() and a short list of harmless properties, and drops every
 * kind of event but those below. What is not named here is not sent.
 *
 * The random number that tells one browser from another is kept in
 * localStorage, not a cookie, and is never joined to an account: do not call
 * identify(). /privacy says all of this; change them together.
 */
(function (root) {
  'use strict';

  // Public by design, like the Firebase key: it can only send events.
  var TOKEN = 'phc_zsgPTep3mJrcmSe3DBUFN4DAtXUkm7dgrNffzP4nJULK';
  var HOST = 'justbooks.store'; // nothing is counted anywhere else
  var EVENTS = ['$pageview', '$pageleave'];
  // Counted by step() once the server has agreed. Only that it happened is
  // sent: not which book, order or price, nor the page it happened on.
  // book_shelved is once per press, however many books, and leaves out what
  // the site itself puts on a shelf: a book bought, or taken off sale.
  var STEPS = ['book_shelved', 'book_listed', 'order_placed', 'order_paid', 'order_completed'];
  var KEPT = [
    'token', 'distinct_id', '$device_id', '$session_id', '$window_id', '$pageview_id', '$insert_id', '$time',
    '$is_identified', '$process_person_profile', '$lib', '$lib_version',
    '$browser', '$browser_version', '$browser_language', '$os', '$os_version', '$device_type',
    '$screen_height', '$screen_width', '$viewport_height', '$viewport_width',
    '$prev_pageview_id', '$prev_pageview_duration',
    'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  ];
  // Views on '/' whose name says nothing about the reader. Any more of the
  // address after it, such as an order number, is left off.
  var VIEWS = ['about', 'search', 'shelf', 'scan', 'signin', 'signin-confirm', 'me', 'requests', 'request', 'add', 'invite', 'connect'];

  /** The page an address is counted as. */
  function page(pathname, hash) {
    if (/^\/(@|%40)/i.test(pathname)) return '/@';
    // Books and the lists of them: public pages, named after no reader.
    if (/^\/(isbn|book|publisher|author|category|year|language)\/[^/]+\/?$/.test(pathname) || pathname === '/browse/') return pathname;
    // The later pages of a publisher or an author count as the first.
    var numbered = /^(\/(publisher|author)\/[^/]+\/)\d+\/?$/.exec(pathname);
    if (numbered) return numbered[1];
    if (pathname !== '/' && pathname !== '/index.html') return '/404';
    var view = String(hash || '').replace(/^#\/?/, '').split(/[/?]/)[0];
    if (!view) return '/';
    if (view === 'u') return '/@';
    return VIEWS.indexOf(view) === -1 ? '/' : '/' + view;
  }

  /** The site a reader came from, without the page they were on there. */
  function siteOf(referrer) {
    try { return new URL(referrer).origin; } catch (e) { return '$direct'; }
  }

  /** What is sent of an event, or null for nothing. */
  function clean(event, now, before) {
    var isStep = !!event && STEPS.indexOf(event.event) !== -1;
    if (!isStep && (!event || EVENTS.indexOf(event.event) === -1)) return null;
    var from = event.properties || {};
    var props = {};
    KEPT.forEach(function (key) {
      if (isStep && /pageview/.test(key)) return;
      if (from[key] !== undefined && from[key] !== null) props[key] = from[key];
    });
    props.$host = HOST;
    if (!isStep) {
      props.$pathname = now;
      props.$current_url = 'https://' + HOST + now;
    }
    var site = siteOf(from.$referrer);
    props.$referrer = site;
    props.$referring_domain = site === '$direct' ? site : new URL(site).host;
    // The page the time in $prev_pageview_duration was spent on.
    if (props.$prev_pageview_id) props.$prev_pageview_pathname = event.event === '$pageleave' ? now : before;
    return { uuid: event.uuid, event: event.event, timestamp: event.timestamp, properties: props };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { page: page, clean: clean };
  if (!root) return;

  var library = null;
  var now = null;    // the page last counted
  var before = null; // and the one before it

  function load() {
    return import('./vendor/posthog/posthog-1.467.13.js').then(function (m) {
      m.default.init(TOKEN, {
        api_host: 'https://us.i.posthog.com',
        ui_host: 'https://us.posthog.com',
        persistence: 'localStorage',
        cross_subdomain_cookie: false,
        person_profiles: 'identified_only',
        capture_pageview: false, // view() does it
        capture_pageleave: true,
        // The build in vendor/ has none of these. Said again in case it is
        // ever replaced by one that does: PostHog's settings turn them on.
        disable_session_recording: true,
        autocapture: false,
        rageclick: false,
        capture_heatmaps: false,
        capture_dead_clicks: false,
        capture_performance: false,
        capture_exceptions: false,
        disable_surveys: true,
        disable_external_dependency_loading: true,
        advanced_disable_flags: true,
        before_send: function (event) { return clean(event, now, before); },
      });
      return m.default;
    });
  }

  /** Counts the page on screen, unless it is the one last counted: a search
   * changes the address with every word. */
  function view() {
    if (location.hostname !== HOST) return;
    // app.js shows some views just before it changes the address.
    setTimeout(function () {
      var next = page(location.pathname, location.hash);
      if (!library) library = load();
      library.then(function (posthog) {
        if (next === now) return;
        before = now;
        now = next;
        posthog.capture('$pageview');
      }).catch(function () { /* blocked, or offline: not counted */ });
    }, 0);
  }

  /** Counts one of STEPS. */
  function step(name) {
    if (location.hostname !== HOST) return;
    if (!library) library = load();
    library.then(function (posthog) { posthog.capture(name); }).catch(function () { /* as in view() */ });
  }

  root.Analytics = { view: view, step: step };
})(typeof window !== 'undefined' ? window : null);
