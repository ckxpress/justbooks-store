/**
 * The top of the page of a member, an author or a publisher. All three are
 * laid out the same. What tells them apart is the tag under the name, with its
 * own icon and color, and the picture: round for a person, square for a
 * publisher, and the icon of the kind when there is none.
 *
 * Shared by the browser, which draws members' pages (market.js), and the
 * Worker, which draws authors' and publishers' (tools/lib/scope-page.js).
 */
(function (root) {
  'use strict';

  var KINDS = {
    member: { label: '書友', icon: '<path d="M12 6.5C10 5 7 4.5 3 4.5v13c4 0 7 .5 9 2 2-1.5 5-2 9-2v-13c-4 0-7 .5-9 2zM12 6.5v13"/>' },
    author: { label: '作者', icon: '<path d="M4 20l1.2-5L16.5 3.7a1.7 1.7 0 0 1 2.4 0l1.4 1.4a1.7 1.7 0 0 1 0 2.4L9 18.8zM14 6.2l3.8 3.8"/>' },
    publisher: { label: '出版者', icon: '<path d="M5 21V4h9v17M14 9h5v12M3 21h18M8 8h3M8 12h3M8 16h3"/>' }
  };

  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function icon(kind) {
    return '<svg viewBox="0 0 24 24" aria-hidden="true">' + KINDS[kind].icon + '</svg>';
  }

  function tag(kind, name, href) {
    var inside = icon(kind) + '<span>' + KINDS[kind].label + (name ? ' ' + esc(name) : '') + '</span>';
    return href
      ? '<a class="page-tag page-tag-' + kind + '" href="' + esc(href) + '">' + inside + '<span aria-hidden="true">›</span></a>'
      : '<span class="page-tag page-tag-' + kind + '">' + inside + '</span>';
  }

  /**
   * `picture` is an address, or ''. `also` are the other pages of the same
   * person, as { kind, name, href }. `about` is plain text. `line` and
   * `contacts` are HTML.
   */
  function html(page) {
    var more = (page.about ? '<p class="page-about">' + esc(page.about) + '</p>' : '') +
      (page.contacts ? '<div class="scope-contacts">' + page.contacts + '</div>' : '');
    return '<header class="page-head">' +
      '<span class="page-face page-face-' + page.kind + (page.picture ? ' has-picture' : '') + '">' +
      (page.picture ? '<img src="' + esc(page.picture) + '" alt="">' : icon(page.kind)) + '</span>' +
      '<div class="page-name"><h1>' + esc(page.name) + '</h1><div class="page-tags">' + tag(page.kind) +
      (page.also || []).map(function (a) { return tag(a.kind, a.name, a.href); }).join('') + '</div>' +
      (page.line ? '<div class="page-line">' + page.line + '</div>' : '') + '</div>' +
      (more ? '<div class="page-more">' + more + '</div>' : '') + '</header>';
  }

  var api = { html: html };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.PageHead = api;
})(typeof window !== 'undefined' ? window : null);
