/**
 * The marketplace, in the browser: sign in, list the copies you have, ask
 * for the ones you want, and talk to the person on the other side.
 *
 * Kept out of app.js on purpose. app.js is the catalogue, and it works with
 * no account and no server; this file adds the parts that need both. app.js
 * calls in at four points — the router, the book page, the community record
 * lookup and the menu — and if auth-config.js is empty, none of them do
 * anything, so the catalogue is exactly what it was.
 *
 * Sign-in is by email: a 6-digit code typed in here. The Worker sends it and
 * swaps a right one for the one-time code of a Firebase email link; if it
 * cannot, Firebase sends its own email, with a link to open. Firebase is spoken to over its REST API rather than
 * through its SDK. The site has no npm dependencies and no build
 * step, the SDK would be the largest script on the page, and email link needs
 * three calls: send the link, exchange the code in it for tokens, and refresh
 * the ID token hourly. The Worker verifies the token; nothing here is trusted.
 *
 * Everything a person typed is escaped on the way into the page. Book titles,
 * names, notes and messages are all written by strangers.
 */
(function () {
  'use strict';

  var CONFIG = window.JIMBOCHO_AUTH || {};
  var ENABLED = !!(CONFIG.apiKey && CONFIG.projectId);
  var STORE = 'market.auth';
  var PENDING = 'market.pendingEmail';
  var CODE = 'market.signinCode'; // the emailed code being waited for: { id, email, until }
  var NEW_EMAIL = 'market.newEmail'; // the same, for the address to change to: { id, email, until, uid }
  var api = ''; // the Worker's origin, from the manifest

  var CONDITION = { 'new': '全新', 'like-new': '近全新', good: '良好', fair: '尚可', poor: '有瑕疵' };
  var REQUEST_STATUS = {
    asked: '等待回覆', accepted: '已落單', declined: '已婉拒', cancelled: '已取消', posted: '已寄出', received: '已收到',
  };
  var PAYMENT_STATUS = {
    pending: '未付款', paid: '已付款', payout_due: '待轉賬給賣家', paid_out: '已轉賬給賣家', refund_due: '待退款', refunded: '已退款',
  };

  /* ---------------------------------------------------------------- older files */

  /* The browser may still hold a shelf-scan.js or book-list.js from before
     they had these. test:states holds what is here to what is there. */
  var COVER_START = 'ready';
  var COVER_STEPS = {
    unnumbered: 'look', repeated: 'wrong', read: 'check', unreadable: 'wrong', sent: 'saved', refused: 'wrong'
  };

  function coverStart() {
    var from = window.ShelfScan && window.ShelfScan.START;
    return from ? from.cover : COVER_START;
  }

  function coverStep(event, now) {
    var steps = window.ShelfScan;
    return steps && typeof steps.on === 'function' ? steps.on('cover', event, now) : COVER_STEPS[event];
  }

  /** Whether nothing is left to send of a line that was asked to be saved. */
  function lineSettled(result) {
    return typeof BookList.settled === 'function' ? BookList.settled(result)
      : !!result.sent || /^(added|have|filled)$/.test(result.state);
  }

  /* ---------------------------------------------------------------- utils */

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function price(p) {
    if (p === null || p === undefined) return '未定價';
    if (Number(p) === 0) return '免費送出';
    return 'HK$' + Number(p).toLocaleString('zh-HK');
  }

  function when(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    return d.toLocaleDateString('zh-HK', { year: 'numeric', month: 'short', day: 'numeric' });
  }

  function bookLink(id, title) {
    return '<a href="' + esc(BookUrl.href({ id: id })) + '">' + esc(title || id) + '</a>';
  }

  function userLink(u) {
    if (!u) return '';
    if (u.deleted) return esc(u.name); // no page to go to
    return '<a href="' + esc(UserUrl.href(u)) + '">' + esc(u.name || '書友') + '</a>';
  }

  /* The picture in front of a name. */
  function face(u, big) {
    return '<span class="mk-face' + (big ? ' mk-face-big' : '') + '" aria-hidden="true">' +
      (u && u.avatar
        ? '<img src="' + esc(api + u.avatar) + '" alt="" width="' + (big ? 96 : 28) + '" height="' + (big ? 96 : 28) + '">'
        : '<svg viewBox="0 0 24 24"><circle cx="12" cy="8.5" r="4"/><path d="M4 20.5c0-4 3.6-6 8-6s8 2 8 6z"/></svg>') + '</span>';
  }

  function person(u) {
    return u ? '<span class="mk-person">' + face(u) + userLink(u) + '</span>' : '';
  }

  /* ---------------------------------------------------------------- auth */

  function session() {
    var s = null;
    try { s = JSON.parse(localStorage.getItem(STORE) || 'null'); } catch (e) { s = null; }
    // A session from another Firebase project (the site moved from
    // jimbocho-app to justbooks-store) can never be accepted by the API.
    if (s && s.project !== CONFIG.projectId) {
      localStorage.removeItem(STORE);
      return null;
    }
    return s;
  }

  function saveSession(s) {
    if (s) localStorage.setItem(STORE, JSON.stringify(s));
    else localStorage.removeItem(STORE);
    updateMenu();
  }

  function signedIn() {
    return !!(session() && session().refreshToken);
  }

  function identity(path, body) {
    return fetch('https://identitytoolkit.googleapis.com/v1/' + path + '?key=' + encodeURIComponent(CONFIG.apiKey), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).then(function (res) {
      return res.json().then(function (data) {
        if (!res.ok) {
          var err = new Error(firebaseError(data));
          err.spent = /INVALID_OOB_CODE|EXPIRED_OOB_CODE/.test((data.error && data.error.message) || '');
          throw err;
        }
        return data;
      });
    });
  }

  function firebaseError(data) {
    var code = (data && data.error && data.error.message) || '';
    if (/INVALID_EMAIL/.test(code)) return '電郵地址格式不正確。';
    if (/INVALID_OOB_CODE|EXPIRED_OOB_CODE/.test(code)) return '登入連結已失效或用過了，請重新索取。';
    if (/TOO_MANY_ATTEMPTS/.test(code)) return '嘗試次數太多，請稍後再試。';
    if (/INVALID_LOGIN_CREDENTIALS|INVALID_PASSWORD|EMAIL_NOT_FOUND/.test(code)) return '電郵或密碼不正確。 Wrong email or password.';
    if (/OPERATION_NOT_ALLOWED/.test(code)) return '電郵連結登入尚未啟用。';
    return '登入失敗（' + (code || '未知錯誤') + '）';
  }

  /* The link in the email comes back to the site's root with ?mode=signIn
     &oobCode=… (Firebase console → Authentication → Templates → action URL
     set to the site's own address). The code is exchanged here, then removed
     from the address bar so a reload or a shared URL does not replay it. */
  function sendLink(email) {
    var back = location.origin + '/';
    // The sign-in email may be opened in another browser (a mail app's own),
    // where this one's storage is not: so the invite rides in the link too.
    var invite = localStorage.getItem(INVITE);
    if (invite) back += '?invite=' + encodeURIComponent(invite);
    // Asked for in the phone app (app/), which is where it must be finished.
    if (window.Capacitor) back += (invite ? '&' : '?') + 'app=1';
    localStorage.setItem(PENDING, email);
    return identity('accounts:sendOobCode', {
      requestType: 'EMAIL_SIGNIN',
      email: email,
      continueUrl: back,
      canHandleCodeInApp: true,
    });
  }

  /* Emails a 6-digit code to type in here. When the Worker cannot send one,
     Firebase emails a link instead. Resolves to whether there is a code.

     Sending only makes sense to a member or someone with a good invite. Any
     failure other than a clear no falls back to Firebase's email, since the
     API checks again after sign-in. */
  function sendEmail(email) {
    var invite = localStorage.getItem(INVITE) || refusedInvite;
    localStorage.removeItem(CODE);
    return call('POST', '/api/signin-email', { email: email, invite: invite }, false).catch(function (err) {
      if (err.status === 429) throw new Error('嘗試次數太多，請一小時後再試。');
      if (err.status === 400) throw new Error('電郵地址格式不正確。');
      if (err.status !== 403) return {};
      // Used or withdrawn. Asked about again if they press again, so that the
      // answer stays the same instead of turning into "no account".
      refusedInvite = invite;
      localStorage.removeItem(INVITE);
      throw new Error(
        (/used/.test(err.message) ? '這條邀請連結已經有人用過了（每條只限一人使用），而這個電郵未有帳戶。' :
          invite ? '這條邀請連結無效，而這個電郵未有帳戶。' : '這個電郵未有帳戶。') +
        '義守書店目前只限受邀加入，請向已加入的書友索取' + (invite ? '新的' : '') + '邀請連結。');
    }).then(function (d) {
      if (!d.sent) return sendLink(email).then(function () { return false; });
      localStorage.setItem(PENDING, email);
      localStorage.setItem(CODE, JSON.stringify({ id: d.id, email: email, until: Date.now() + d.minutes * 60000 }));
      return true;
    });
  }

  /* The code this browser is waiting for, if it can still be used. Kept in
     localStorage because iPhones and iPads often close a Home Screen app
     while its reader is away in their mail. */
  function awaitedCode() {
    var c = null;
    try { c = JSON.parse(localStorage.getItem(CODE) || 'null'); } catch (e) { c = null; }
    if (c && c.id && c.until > Date.now()) return c;
    localStorage.removeItem(CODE);
    return null;
  }

  function finishCode(awaited, code) {
    return call('POST', '/api/signin-code', { id: awaited.id, code: code }, false).then(function (d) {
      return finishLink(d.email, d.oobCode).catch(function () { throw new Error('未能登入，請按「重新寄出」再試。'); });
    }, function (err) {
      var left = err.status === 403 && /(\d+) left/.exec(err.message);
      var says = new Error(left ? '登入碼不正確，還可以試 ' + left[1] + ' 次。' :
        err.status === 410 ? '登入碼已失效，請按「重新寄出」。' : '未能登入，請檢查網絡後再試。');
      says.wrong = !!left || err.status === 410; // no use pressing 登入 again
      throw says;
    });
  }

  function linkCode() {
    var params = new URLSearchParams(location.search);
    if (params.get('mode') === 'signIn' && params.get('oobCode')) return params.get('oobCode');
    // Opened through Firebase's own handler, which nests the original link.
    var nested = params.get('link') || params.get('continueUrl');
    if (nested) {
      try {
        var inner = new URL(nested).searchParams;
        if (inner.get('mode') === 'signIn' && inner.get('oobCode')) return inner.get('oobCode');
      } catch (e) { /* not a URL */ }
    }
    return '';
  }

  /* The email's link goes through Firebase's own address, so on a phone it
     opens a browser even when the app asked for it. That browser has neither
     the address nor the app's storage. Where the app should take over, this is
     the address that opens it, which needs a tap: Chrome's intent: form, or on
     an iPhone the app's own scheme. */
  function appLink(code) {
    var iPhone = /iPhone|iPad|iPod/.test(navigator.userAgent);
    if (window.Capacitor || !(iPhone || /Android/.test(navigator.userAgent))) return '';
    var params = new URLSearchParams(location.search);
    var nested = params.get('link') || params.get('continueUrl');
    var asked = params.get('app');
    if (!asked && nested) {
      try { asked = new URL(nested).searchParams.get('app'); } catch (e) { /* not a URL */ }
    }
    if (asked !== '1') return '';
    var query = '/?mode=signIn&oobCode=' + encodeURIComponent(code);
    var invite = localStorage.getItem(INVITE);
    if (invite) query += '&invite=' + encodeURIComponent(invite);
    if (iPhone) return 'store.justbooks.app://open' + query;
    // The last part is for a phone the app has been removed from.
    return 'intent://' + location.host + query + '#Intent;scheme=https;package=store.justbooks.app;' +
      'S.browser_fallback_url=' + encodeURIComponent(location.origin + query) + ';end';
  }

  function signInWithLink(email, code) {
    return identity('accounts:signInWithEmailLink', { email: email, oobCode: code });
  }

  function finishLink(email, code) {
    return startSession(signInWithLink(email, code));
  }

  function startSession(asked) {
    return keepSession(asked).then(function () { history.replaceState(null, '', '/'); });
  }

  function keepSession(asked) {
    return asked.then(function (d) {
      localStorage.removeItem(PENDING);
      localStorage.removeItem(CODE);
      saveSession({
        project: CONFIG.projectId,
        email: d.email,
        idToken: d.idToken,
        refreshToken: d.refreshToken,
        exp: Date.now() + Number(d.expiresIn || 3600) * 1000,
      });
    });
  }

  function token() {
    var s = session();
    if (!s) return Promise.reject(new Error('signed-out'));
    if (s.idToken && s.exp - 60000 > Date.now()) return Promise.resolve(s.idToken);
    return fetch('https://securetoken.googleapis.com/v1/token?key=' + encodeURIComponent(CONFIG.apiKey), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=refresh_token&refresh_token=' + encodeURIComponent(s.refreshToken),
    }).then(function (res) {
      return res.json().then(function (d) {
        if (!res.ok) {
          saveSession(null);
          throw new Error('signed-out');
        }
        s.idToken = d.id_token;
        s.refreshToken = d.refresh_token;
        s.exp = Date.now() + Number(d.expires_in || 3600) * 1000;
        saveSession(s);
        return s.idToken;
      });
    });
  }

  function signOut() {
    // While the sign-in is still there to say whose phone this was.
    var sent = localStorage.getItem(NOTICES);
    localStorage.removeItem(NOTICES);
    var forget = sent && sent !== 'off'
      ? Promise.race([call('DELETE', '/api/me/devices', { token: sent.split(' ')[1] }), new Promise(function (r) { setTimeout(r, 3000); })])
      : Promise.resolve();
    forget.catch(function () {}).then(leave);
  }

  function leave() {
    localStorage.removeItem(NEW_EMAIL);
    saveSession(null);
    setPaying([]);
    me = null;
    location.hash = '#/';
    // The shelf and anything else held in memory for this account go too.
    location.reload();
  }

  /* ---------------------------------------------------------------- API */

  function call(method, path, body, needAuth) {
    var go = function (tok) {
      var headers = {};
      if (tok) headers.authorization = 'Bearer ' + tok;
      if (body) headers['content-type'] = 'application/json';
      var invite = tok && localStorage.getItem(INVITE);
      if (invite) headers['x-invite'] = invite;
      return fetch(api + path, { method: method, headers: headers, body: body ? JSON.stringify(body) : undefined })
        .then(function (res) {
          return res.json().catch(function () { return {}; }).then(function (data) {
            if (!res.ok) {
              var err = new Error(data.error || ('HTTP ' + res.status));
              err.status = res.status;
              throw err;
            }
            count(method, path, data);
            return data;
          });
        });
    };
    if (needAuth === false) return go(null);
    if (!signedIn()) {
      var e = new Error('signed-out');
      e.status = 401;
      return Promise.reject(e);
    }
    return token().then(go).catch(function (err) {
      if (!/accept the terms first/.test(err.message || '')) throw err;
      return askTerms().then(function () { return token().then(go); });
    });
  }

  /* Locks `buttons` (one or several) until `work` is over, and the style sheet
     dims them. Every press that waits for the API needs this or its own
     `disabled`: without it nothing shows that the press was taken. */
  function busy(buttons, work) {
    var all = buttons.forEach ? buttons : [buttons];
    function lock(on) { all.forEach(function (b) { b.disabled = on; }); }
    lock(true);
    work.then(function () { lock(false); }, function () { lock(false); });
    return work;
  }

  /* The steps of a sale that site/analytics.js counts, once the server has
     agreed to them. Payment is told by the bank, not by a press: see PAYING. */
  function count(method, path, data) {
    if (method !== 'POST' || !window.Analytics) return;
    if (path === '/api/copies') Analytics.step('book_listed');
    else if (path === '/api/requests' && !data.existing) Analytics.step('order_placed');
    else if (/^\/api\/requests\/[^/]+\/received$/.test(path)) Analytics.step('order_completed');
  }

  /* The orders this browser has shown a payment QR for. The buyer may have left
     before the money came in, so it is counted when they next see it has. */
  var PAYING = 'market.paying';

  function paying() {
    try { return JSON.parse(localStorage.getItem(PAYING)) || []; } catch (e) { return []; }
  }

  function setPaying(ids) {
    try {
      if (ids.length) localStorage.setItem(PAYING, JSON.stringify(ids.slice(-20)));
      else localStorage.removeItem(PAYING);
    } catch (e) { /* private mode */ }
  }

  /* ---------------------------------------------------------------- sheets */

  /* A small window over the page. Resolves with what the form's button was,
     and '' if it was closed. */
  function sheet(html, ready) {
    var dlg = document.createElement('dialog');
    dlg.className = 'install-sheet mk-sheet';
    dlg.innerHTML = '<form method="dialog">' + html + '</form>';
    document.body.appendChild(dlg);
    if (ready) ready(dlg.firstChild);
    return new Promise(function (resolve) {
      dlg.addEventListener('close', function () {
        resolve(dlg.returnValue === 'cancel' ? '' : dlg.returnValue);
        dlg.remove();
      });
      dlg.showModal();
    });
  }

  /* Asked on the first visit to 我的帳戶, and by the API at the first thing
     anyone writes. One at a time: several calls may be refused together. */
  var askingTerms = null;
  function askTerms() {
    askingTerms = askingTerms || loadMe(true).then(function (u) {
      if (!u.terms_due) return;
      return sheet('<h3>使用條款</h3>' +
        '<p>義守書店是書友之間買賣和分享書的地方。繼續前，請先看<a href="/member-terms" target="_blank">使用條款</a>。重點：</p>' +
        '<ul><li>你須年滿 16 歲。</li><li>不容許騷擾、仇恨、色情、詐騙或違法內容。違規內容會被移除，帳戶會被停用。</li>' +
        '<li>你可以舉報內容，也可以封鎖其他書友。</li>' +
        '<li>放售的書要在你手上，書況要如實說明。</li></ul>' +
        '<menu><button value="cancel" class="btn ghost" formnovalidate>暫時不要</button>' +
        '<button value="ok" class="btn primary">同意並繼續</button></menu>').then(function (answer) {
        if (!answer) throw new Error('terms declined');
        return call('POST', '/api/me/terms', { version: u.terms_due }).then(function () { u.terms_due = ''; });
      });
    }).then(function () { askingTerms = null; }, function (err) { askingTerms = null; throw err; });
    return askingTerms;
  }

  /* ---------------------------------------------------------------- report, block */

  var REPORT = { abuse: '騷擾、仇恨或不雅內容', scam: '詐騙或不實資料', illegal: '違法、盜版或侵權', impersonation: '冒充他人', other: '其他' };

  function report(kind, id, button) {
    if (!signedIn()) { handle({ status: 401 }); return; }
    var form;
    sheet('<h3>舉報</h3><p>我們會查看並處理。對方不會知道是你舉報。</p>' +
      '<label><span>原因</span><select name="reason" required><option value="">請選擇</option>' +
      Object.keys(REPORT).map(function (k) { return '<option value="' + k + '">' + REPORT[k] + '</option>'; }).join('') + '</select></label>' +
      '<label><span>詳情（可以不填）</span><textarea name="note" rows="3" maxlength="1000"></textarea></label>' +
      '<menu><button value="cancel" class="btn ghost" formnovalidate>取消</button><button value="ok" class="btn primary">舉報</button></menu>',
    function (f) { form = f; }).then(function (answer) {
      if (!answer) return;
      return busy(button, call('POST', '/api/reports', { kind: kind, id: id, reason: form.reason.value, note: form.note.value })).then(function () {
        button.replaceWith(document.createTextNode('已舉報，謝謝'));
      });
    }).catch(function (err) { handle(err); });
  }

  function reportLink(kind, id) {
    return '<button class="linkish mk-quiet" type="button" data-report="' + kind + '" data-id="' + esc(id) + '">舉報</button>';
  }

  /* Whom a signed-in member has blocked, before drawing what others wrote. */
  function knowMe() {
    return signedIn() ? loadMe().catch(function () {}) : Promise.resolve();
  }

  function blocked(uid) {
    return !!me && (me.blocked || []).some(function (b) { return b.uid === uid; });
  }

  function setBlock(uid, on) {
    if (on && !confirm('封鎖這位書友？你不會再看到對方放售的書，雙方也不能向對方買書。對方不會收到通知。')) return Promise.resolve(false);
    return call(on ? 'PUT' : 'DELETE', '/api/me/blocks/' + encodeURIComponent(uid)).then(function (d) {
      me.blocked = d.blocked;
      return true;
    });
  }

  function blockLink(uid) {
    return '<button class="linkish mk-quiet" type="button" data-block="' + esc(uid) + '">' + (blocked(uid) ? '解除封鎖' : '封鎖') + '</button>';
  }

  /* Makes the links above work; `again` draws the page after a block. */
  function safetyLinks(host, again) {
    host.querySelectorAll('[data-report]').forEach(function (b) {
      b.addEventListener('click', function () { report(b.dataset.report, b.dataset.id, b); });
    });
    host.querySelectorAll('[data-block]').forEach(function (b) {
      b.addEventListener('click', function () {
        if (!signedIn()) { handle({ status: 401 }); return; }
        busy(b, loadMe().then(function () { return setBlock(b.dataset.block, !blocked(b.dataset.block)); }))
          .then(function (done) { if (done) again(); }, function (err) { handle(err); });
      });
    });
  }

  var me = null;
  var payOn = false; // Airwallex configured on the Worker
  function loadMe(force) {
    if (me && !force) return Promise.resolve(me);
    return call('GET', '/api/me').then(function (d) {
      me = d.user;
      payOn = !!d.payments;
      localStorage.removeItem(INVITE); // a member now; the invite is spent
      updateMenu();
      refreshNotices();
      return me;
    });
  }

  /* ---------------------------------------------------------------- notifications */

  /* Only in the iPhone app from 0.2.0, which gives the page AppNotices
     (app/www/app.js). Kept here: 'off', or whose phone the API was told this
     is, as '<uid> <token>'. */
  var NOTICES = 'market.notices';

  function sendDevice(got) {
    if (got.state !== 'granted' || !got.token || !me) return Promise.resolve();
    var now = me.uid + ' ' + got.token;
    if (localStorage.getItem(NOTICES) === now) return Promise.resolve();
    return call('POST', '/api/me/devices', { token: got.token }).then(function () { localStorage.setItem(NOTICES, now); });
  }

  /* Apple may give a phone a new token at any time, and another member may
     have signed in on it since. */
  function refreshNotices() {
    if (!window.AppNotices || !signedIn() || localStorage.getItem(NOTICES) === 'off') return;
    window.AppNotices.state().then(function (got) {
      if (got.state !== 'granted') return;
      return loadMe().then(function () { return sendDevice(got); });
    }).catch(function () { /* tried again next time */ });
  }

  function renderNotices(host) {
    if (!host || !window.AppNotices) return;
    window.AppNotices.state().then(function (got) {
      if (got.state === 'denied') {
        host.innerHTML = '<p>通知已關閉。要收到新訂單和訊息的通知，請在 iPhone 的「設定」→「義守書店」→「通知」開啟。</p>';
        return;
      }
      var on = got.state === 'granted' && localStorage.getItem(NOTICES) !== 'off';
      host.innerHTML = '<label class="mk-switch"><input type="checkbox"' + (on ? ' checked' : '') + '> 新訂單、寄書進度和訊息</label>' +
        ' <span class="mk-faint" role="status"></span><p class="mk-faint">只適用於這部裝置。通知會顯示書名，不會顯示訊息內容。</p>';
      var box = host.querySelector('input');
      box.addEventListener('change', function () {
        box.disabled = true;
        (box.checked ? turnOn() : turnOff()).then(function () { renderNotices(host); }, function (err) {
          box.checked = !box.checked;
          box.disabled = false;
          host.querySelector('[role=status]').textContent = '未能更改，請稍後再試。';
          console.error(err);
        });
      });
    }).catch(function (err) { console.error(err); host.innerHTML = '<p class="mk-faint">暫時未能開啟通知。</p>'; });
  }

  function turnOn() {
    return window.AppNotices.ask().then(function (got) {
      localStorage.removeItem(NOTICES);
      return sendDevice(got);
    });
  }

  function turnOff() {
    return window.AppNotices.state().then(function (got) {
      return got.token ? call('DELETE', '/api/me/devices', { token: got.token }) : null;
    }).then(function () { localStorage.setItem(NOTICES, 'off'); });
  }

  /* Refused because the profile lacks what a buyer or seller must have. */
  function needsProfile(err) {
    return !!err && /(phone number|FPS ID|SF pickup point) to your profile/.test(err.message || '');
  }

  /** What is wrong with a book someone typed, in words. */
  function bookError(msg) {
    if (/title is required/.test(msg)) return '請填寫書名。';
    if (/author or a publisher is required/.test(msg)) return '作者和出版社至少要填一項。';
    if (/not 10 or 13 digits/.test(msg)) return 'ISBN 應該是 10 或 13 位數字，ISSN 是 8 位，或者 977 開頭的整個條碼。';
    if (/wrong check digit/.test(msg)) return '號碼不正確，請對照書上的號碼。';
    if (/not an ISSN/.test(msg)) return 'ISSN 不正確，請對照刊物上的號碼，或輸入 977 開頭的整個條碼。';
    if (/year should be/.test(msg)) return '出版年份不正確。';
    if (/unknown language/.test(msg)) return '語言不正確，請填寫中文、英文、日文或韓文等。';
    if (/^too long/.test(msg)) return '內容太長：' + msg.replace(/^too long: /, '');
    if (/offensive words/.test(msg)) return '內容含有冒犯字眼，請修改後再試。';
    if (/not on a page you run/.test(msg)) return '這本書不是你新增的，也不在你管理的頁面。';
    if (/must stay on a page you run/.test(msg)) return '這樣更改後，這本書便不再屬於你管理的頁面。請保留你管理的出版社或作者名稱。';
    if (/another book has that ISBN/.test(msg)) return '目錄已有另一本書使用這個 ISBN。';
    if (/no such book/.test(msg)) return '目錄沒有這本書。';
    if (/this book has a cover/.test(msg)) return '這本書已經有封面。';
    if (/could not check the cover/.test(msg)) return '暫時未能加入封面，請稍後再試。';
    if (/picture is too small/.test(msg)) return '圖片太小，請拍近一點，或選擇較大的圖片。';
    if (/daily limit reached/.test(msg)) return '今天的上載次數已用完，請明天再試。';
    if (/another volume has that title/.test(msg)) return '同一個 ISBN 下已有另一冊使用這個書名，請加上冊次以作區分。';
    return msg;
  }

  /* Errors the reader can act on get said in words; a signed-out error
     sends them to sign in and back again. */
  function handle(err, host) {
    if (err && err.status === 403 && /invite only/.test(err.message || '')) {
      // Signed in with Firebase, but not a member: forget the sign-in.
      saveSession(null);
      me = null;
      host.innerHTML = '<h1>只限受邀加入</h1>' +
        '<p>義守書店目前只接受書友邀請加入。請向已加入的朋友索取邀請連結，打開連結後再登入。</p>' +
        (/used/.test(err.message) ? '<p class="mk-faint">這條邀請連結已經有人用過了。</p>' : '');
      return;
    }
    if (err && (err.status === 401 || err.message === 'signed-out')) {
      // The API refused the token: forget it, or the sign-in page (which
      // sends a signed-in reader to their account) and the account page
      // would bounce between each other for ever.
      if (err.status === 401) saveSession(null);
      sessionStorage.setItem('market.after', Nav.here());
      location.hash = '#/signin';
      return;
    }
    if (needsProfile(err)) {
      // Buying or listing a book needs a phone number for the courier, buying
      // a 順豐自提點 to send it to, and listing a priced one an FPS ID. Send them to fill it
      // in, and back here afterwards.
      var needPoint = /SF pickup point/.test(err.message);
      alert(/FPS/.test(err.message)
        ? '請先在「我的帳戶」填寫手機號碼及收款戶口名稱，買家付款後我們會轉賬給你。填好後會帶你回到這裏。'
        : needPoint
          ? '請先在「我的帳戶」' + (/phone/.test(err.message) ? '填寫手機號碼及' : '') + '選擇順豐自提點，賣家會把書寄到那裏。填好後會帶你回到這裏。'
          : '請先在「我的帳戶」填寫手機號碼，方便速遞聯絡。填好後會帶你回到這裏。');
      if (/FPS/.test(err.message)) sessionStorage.setItem('market.needPayout', '1');
      else sessionStorage.removeItem('market.needPayout');
      if (needPoint) sessionStorage.setItem('market.needPoint', '1');
      else sessionStorage.removeItem('market.needPoint');
      sessionStorage.setItem('market.after', Nav.here());
      location.hash = '#/me';
      return;
    }
    var msg = String((err && err.message) || err);
    if (msg === 'terms declined') msg = '同意使用條款後才可以繼續。';
    else if (/cannot (order from|write to) this member/.test(msg)) msg = '你們其中一方封鎖了對方，不能買書或傳送訊息。';
    else if (/offensive words/.test(msg)) msg = '內容含有冒犯字眼，請修改後再試。';
    else if (/terms have changed/.test(msg)) msg = '使用條款剛剛更新，請重新載入網頁。';
    else if (/phone number/.test(msg)) msg = '請先在「我的帳戶」填寫手機號碼，方便速遞聯絡。';
    else if (/no such SF pickup point/.test(msg)) msg = '找不到這個順豐自提點，請重新搜尋並選擇。';
    else if (/waiting for the buyer to pay/.test(msg)) msg = '買家付款後才可以寄出。';
    else if (/pay for the book first/.test(msg)) msg = '請先付款。';
    else if (/not a valid Hong Kong mobile/.test(msg)) msg = '這不是有效的香港手機號碼（8 位數字，以 4 至 9 開頭）。如果是其他地區的手機，請更改區號。';
    else if (/needs a country code/.test(msg)) msg = '請在手機號碼前面的格子填寫區號，例如 +852。';
    else if (/FPS ID should be/.test(msg)) msg = '收款 FPS 應該是手機號碼（連區號）、電郵或 FPS 識別碼。';
    else if (/name on the receiving account/.test(msg)) msg = '請填寫收款戶口名稱。';
    else if (/payment provider/.test(msg)) msg = '付款服務暫時出錯，請稍後再試。';
    else if (/just bought this copy|not available/.test(msg)) msg = '這本書剛剛被其他書友買了。';
    else if (/cannot take orders/.test(msg)) msg = '這位賣家暫時未能接單。';
    else if (/just changed this listing/.test(msg)) msg = '賣家剛剛更改了這本書的價錢或資料，請看過後再決定。';
    else if (/no longer listed/.test(msg)) msg = '這本書已不再放售，不能更改。';
    else if (/already been sent/.test(msg)) msg = '書已經寄出，不能再標記為沒有了。';
    else if (/only mark it gone/.test(msg)) msg = '這本書已有人落單，只可以標記為「已沒有了」。';
    else if (/username is taken/.test(msg)) msg = '此用戶名已被使用，請另選一個。';
    else if (/username was already changed/.test(msg)) msg = '你已更改過一次用戶名，無法再次更改。';
    else if (/invalid username/.test(msg)) msg = USERNAME_RULE;
    else if (/picture is too large|request too large/.test(msg)) msg = '圖片太大，請換另一張。';
    else if (/finish your open orders/.test(msg)) msg = '你還有未完成的交易或款項，請先在「交易」處理好，再刪除帳戶。';
    else if (/admin account cannot be deleted/.test(msg)) msg = '管理員帳戶不能在這裏刪除。';
    else if (/could not delete the sign-in|deleting accounts is not set up/.test(msg)) msg = '暫時未能刪除帳戶，請稍後再試。你的資料沒有改變。';
    else if (/another publisher has that name/.test(msg)) msg = '這個名稱已屬於另一家出版社。如果兩者其實是同一家，請寫信到 staff@justbooks.store。';
    else if (/another publisher has that address/.test(msg)) msg = '這個網址已屬於另一家出版社，請另選一個。';
    else if (/another author has that address/.test(msg)) msg = '這個網址已屬於另一位作者，請另選一個。';
    else if (/the address has other than/.test(msg)) msg = '網址只可以用文字和數字，中間可以加連字號（-），最多 80 個字。';
    else if (/not a contact: (\w+)/.test(msg)) msg = CONTACTS[/not a contact: (\w+)/.exec(msg)[1]].wrong;
    else if (/another author has that name/.test(msg)) msg = '這個名稱已屬於另一位作者。如果兩者其實是同一人，請寫信到 staff@justbooks.store。';
    else if (/that is not a name/.test(msg)) msg = '請填寫名稱。';
    else if (/this author already has an admin/.test(msg)) msg = '這位作者的頁面已有管理員，每頁只限一位。';
    else if (/not an admin of this publisher/.test(msg)) msg = '你不是這家出版社的管理員。';
    else if (/not an admin of this author/.test(msg)) msg = '你不是這位作者頁面的管理員。';
    else if (/no such publisher/.test(msg)) msg = '找不到這家出版社。';
    else if (/no such author/.test(msg)) msg = '找不到這位作者。';
    else if (/too many claims waiting/.test(msg)) msg = '你有太多申請等待批核，請稍後再試。';
    else if (/claim was already dealt with/.test(msg)) msg = '這項申請已經處理過，請重新載入網頁。';
    else if (/cap was already dealt with/.test(msg)) msg = '這位書友的次數已經處理過或已重設，請重新載入網頁。';
    else if (/list was refused/.test(msg)) msg = '這份書單未獲批准，不能再加入書。';
    else if (/list was already dealt with/.test(msg)) msg = '這份書單已經處理過，請重新載入網頁。';
    else if (/daily limit/.test(msg)) msg = '今天的操作次數已達上限，請明天再試。';
    else if (/could not read about this app/.test(msg)) msg = '暫時未能核對這個 app，請稍後再試。';
    else if (/unknown app|does not connect safely|asked for another site/.test(msg)) msg = '這條連結未能連接。請在你的 AI 助手重新開始，或改用另一個 app。';
    // The site is published a few minutes ahead of the API it asks.
    else if (msg === 'not found') msg = '網站正在更新，請過幾分鐘再重新載入網頁。';
    else if (/suspended/.test(msg)) msg = '此帳戶已被暫停。';
    else msg = bookError(msg);
    if (host) {
      var p = document.createElement('p');
      p.className = 'mk-error';
      p.textContent = msg;
      // A page that never loaded keeps its error; a placeholder alone after
      // the message fades reads as a page still loading.
      if (/^\s*載入中…\s*$/.test(host.textContent)) {
        host.innerHTML = '';
        host.appendChild(p);
        return;
      }
      host.prepend(p);
      // On a phone the top of the box can be a screen away from the button
      // that was pressed; an error out of sight reads as nothing happening.
      if (p.scrollIntoView) p.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setTimeout(function () { p.remove(); }, 10000);
    } else {
      alert(msg);
    }
  }

  /* ---------------------------------------------------------------- menu */

  function updateMenu() {
    var account = document.getElementById('account-link');
    if (!account) return;
    var member = ENABLED && signedIn();
    account.hidden = !ENABLED;
    account.setAttribute('href', member ? '#/me' : '#/signin');
    // The member's own picture in place of the plain figure. Only touched
    // when it changes, as this runs on every token refresh too.
    var picture = member && me && me.avatar ? face(me) : '';
    if ((account.dataset.picture || '') !== picture) {
      account.dataset.picture = picture;
      var old = account.querySelector('.mk-face');
      if (old) old.remove();
      account.insertAdjacentHTML('afterbegin', picture);
    }
    document.getElementById('admin-tab').hidden = !(member && me && me.role === 'admin');
    if (!member) {
      document.getElementById('my-tabs').hidden = true;
      showNews(0, {});
    }
    // Signing in or out decides whether the reader's own theme applies.
    if (window.Theme) Theme.apply();
  }

  /* ---------------------------------------------------------------- views */

  var ROUTES = ['/signin', '/signin-confirm', '/me', '/requests', '/admin', '/add', '/list', '/connect'];
  var INVITE = 'market.invite'; // an invite code waiting to be spent on joining
  var refusedInvite = ''; // the one the API just turned down, see sendEmail
  var pendingCode = '';
  var pendingApp = ''; // where to finish it instead, see appLink

  function handles(path) {
    if (!ENABLED) return false;
    return ROUTES.indexOf(path) !== -1 || /^\/request\/[^/]+$/.test(path) || /^\/u\/[^/]+$/.test(path) ||
      /^\/invite\/[^/]+$/.test(path);
  }

  function render(path, host) {
    host.innerHTML = '<div class="mk"><p class="mk-faint">載入中…</p></div>';
    var box = host.firstChild;
    if (path === '/signin') return renderSignIn(box);
    if (path === '/signin-confirm') {
      if (!pendingCode) { location.hash = '#/signin'; return; }
      return renderConfirmEmail(host, pendingCode);
    }
    if (path === '/me') return renderMe(box);
    if (path === '/requests') return renderRequests(box);
    if (path === '/admin') return renderAdminPage(box);
    if (path === '/add') return renderAdd(box);
    if (path === '/list') return renderList(box);
    if (path === '/connect') return renderConnect(box);
    var m = /^\/request\/(.+)$/.exec(path);
    if (m) return renderRequest(box, decodeURIComponent(m[1]));
    m = /^\/u\/(.+)$/.exec(path);
    if (m) return renderUser(box, decodeURIComponent(m[1]));
    m = /^\/invite\/(.+)$/.exec(path);
    if (m) return renderInvite(box, decodeURIComponent(m[1]));
  }

  /* A chat app takes whatever follows an address without a space, such as
     「。」 or the next words, as part of the link. Codes are a-z and 0-9. */
  function keepInvite(text) {
    var code = /^[0-9a-z]*/.exec(text.trim().toLowerCase())[0].slice(0, 40);
    if (code) localStorage.setItem(INVITE, code);
  }

  /* #/invite/<code>: keep the code, then sign in as usual. */
  function renderInvite(box, code) {
    keepInvite(code);
    if (signedIn()) {
      box.innerHTML = '<h1>邀請</h1><p>你已經登入，不需要邀請。<a href="#/me">前往我的帳戶</a></p>';
      return;
    }
    location.hash = '#/signin';
  }

  var SENT = '已寄出。請打開最新一封電郵中的連結完成登入（可能在垃圾郵件匣）。';

  function renderSignIn(box) {
    if (signedIn()) { location.hash = '#/me'; return; }
    if (awaitedCode()) return renderCode(box, awaitedCode());
    var invited = !!localStorage.getItem(INVITE);
    box.innerHTML =
      '<h1>' + (invited ? '你獲邀加入義守書店' : '登入') + '</h1>' +
      '<p>輸入電郵地址，我們會寄一個 6 位數字登入碼給你，不用密碼。登入後可以放售你手上的書、索取別人的書。</p>' +
      (invited ? '' : '<p class="mk-faint">義守書店目前只限受邀加入：新書友請先打開朋友給你的邀請連結，或<button class="linkish" id="mk-has-invite" type="button">在這裏貼上</button>。已加入的書友直接登入即可。</p>') +
      '<form class="mk-form" id="mk-signin">' +
      '<label><span>電郵</span><input type="email" name="email" required autocomplete="email" inputmode="email"></label>' +
      '<button class="btn primary" type="submit">寄出登入碼</button>' +
      '</form><p class="mk-status" id="mk-status"></p>' +
      '<p class="mk-faint">登入前請先看<a href="/member-terms">使用條款</a>。我們怎樣處理你的個人資料：<a href="/privacy">私隱政策</a></p>' +
      '<p class="mk-faint"><button class="linkish mk-quiet" type="button" id="mk-reviewer" lang="en">App reviewer sign-in</button></p>';
    box.querySelector('#mk-reviewer').addEventListener('click', function () { renderReviewer(box); });
    var form = box.querySelector('#mk-signin');
    form.email.value = localStorage.getItem(PENDING) || '';
    // An invite link opens in the browser, which the iPhone app cannot see
    // into: there the link is pasted instead.
    var has = box.querySelector('#mk-has-invite');
    if (has) has.addEventListener('click', function () {
      if (!form.invite) {
        form.insertAdjacentHTML('afterbegin', '<label><span>邀請連結</span><input type="text" name="invite" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="https://justbooks.store/#/invite/…"></label>');
      }
      form.invite.focus();
    });
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var status = box.querySelector('#mk-status');
      var btn = form.querySelector('button');
      btn.disabled = true;
      status.textContent = '寄出中…';
      var email = form.email.value.trim();
      if (form.invite) keepInvite(form.invite.value.split('/invite/').pop());
      sendEmail(email).then(function (hasCode) {
        if (hasCode) return renderCode(box, awaitedCode());
        status.textContent = SENT;
      }, function (err) {
        status.textContent = err.message;
        if (refusedInvite) box.querySelector('h1').textContent = '登入'; // not invited after all
      }).then(function () { btn.disabled = false; });
    });
  }

  /* The field for a 6-digit code. The six boxes are drawn: over them lies one
     field that shows nothing itself, so that pasting, deleting, a phone's
     autofill and screen readers work as in any other field. */
  function codeField(label, status) {
    return '<label><span>' + label + '</span><span class="mk-code"><input type="text" name="code" required autocomplete="one-time-code" inputmode="numeric" aria-describedby="' + status + '">' +
      '<i aria-hidden="true"></i>'.repeat(6) + '</span></label>';
  }

  /* Makes codeField() work in `form`. `finish(code)` is the work to do with
     six digits; it has gone on to another page, or redrawn this one, by the
     time it is done. */
  function wireCode(form, status, doing, finish) {
    var btn = form.querySelector('[type=submit]');
    var boxes = form.querySelectorAll('.mk-code i');
    var busy = false;

    function digits() { return form.code.value.normalize('NFKC').replace(/\D/g, '').slice(0, 6); }

    function draw() {
      var typed = digits();
      boxes.forEach(function (b, i) {
        b.textContent = typed.charAt(i);
        b.className = i === Math.min(typed.length, 5) ? 'next' : '';
      });
    }

    // Digits are added and deleted at the end, whichever box is pressed.
    function toEnd() {
      var n = form.code.value.length;
      if (form.code.selectionStart !== n || form.code.selectionEnd !== n) form.code.setSelectionRange(n, n);
    }

    function submit() {
      if (busy) return;
      if (form.code.value.length !== 6) { status.textContent = '請輸入 6 位數字。'; return; }
      busy = btn.disabled = true;
      status.textContent = doing;
      finish(form.code.value).catch(function (err) {
        busy = btn.disabled = false;
        status.textContent = err.message;
        if (err.wrong) form.code.value = '';
        draw();
        form.code.focus();
      });
    }

    // Pasted with a space, or typed full-width by a Chinese keyboard. While a
    // keyboard is still composing, its text is left alone.
    form.code.addEventListener('input', function (e) {
      draw();
      if (e.isComposing) return;
      if (digits() !== form.code.value) form.code.value = digits();
      if (form.code.value.length === 6) submit();
    });
    ['focus', 'click', 'keyup'].forEach(function (type) { form.code.addEventListener(type, toEnd); });
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      form.code.value = digits();
      draw();
      submit();
    });
    draw();
    form.code.focus();
  }

  /* The email is on its way: take the code here. */
  function renderCode(box, awaited) {
    box.innerHTML =
      '<h1>輸入登入碼</h1>' +
      '<p>我們已把 6 位數字登入碼寄到 <strong>' + esc(awaited.email) + '</strong>，10 分鐘內有效（可能在垃圾郵件匣）。</p>' +
      '<form class="mk-form" id="mk-code">' +
      codeField('登入碼', 'mk-status') +
      '<button class="btn primary" type="submit">登入</button>' +
      '</form><p class="mk-status" id="mk-status" role="status"></p>' +
      '<p class="mk-faint"><button class="linkish" id="mk-resend" type="button">重新寄出</button> · ' +
      '<button class="linkish" id="mk-other" type="button">改用其他電郵</button></p>';
    var form = box.querySelector('#mk-code');
    var status = box.querySelector('#mk-status');
    var resend = box.querySelector('#mk-resend');
    wireCode(form, status, '登入中…', function (code) { return finishCode(awaited, code).then(afterSignIn); });
    resend.addEventListener('click', function () {
      resend.disabled = true;
      status.textContent = '寄出中…';
      sendEmail(awaited.email).then(function (hasCode) {
        if (hasCode) {
          renderCode(box, awaitedCode());
          box.querySelector('#mk-status').textContent = '已寄出新的登入碼，請用最新一封電郵。';
        } else {
          status.textContent = '這次只能寄出登入連結，不是登入碼。請打開最新一封電郵中的連結完成登入。';
        }
      }, function (err) {
        status.textContent = err.message;
      }).then(function () { resend.disabled = false; });
    });
    box.querySelector('#mk-other').addEventListener('click', function () {
      localStorage.removeItem(CODE);
      renderSignIn(box);
    });
  }

  /* The link was opened on a device that did not ask for it, so the address
     is not in localStorage. Firebase requires it to match; ask for it.
     A link works once, so a second press while the first is under way would
     be told it is used: the button waits. And a link that is spent can be
     replaced from here, by one that this browser can finish by itself. */
  function renderConfirmEmail(host, code) {
    if (pendingApp) {
      host.innerHTML =
        '<div class="mk"><h1>完成登入</h1><p>你在義守書店 app 索取了這條登入連結，請返回 app 完成登入。</p>' +
        '<p><a class="btn primary" href="' + esc(pendingApp) + '">在 app 登入</a></p>' +
        '<p><button type="button" class="btn ghost">改為在這個瀏覽器登入</button></p></div>';
      host.querySelector('button').addEventListener('click', function () {
        pendingApp = '';
        renderConfirmEmail(host, code);
      });
      return;
    }
    host.innerHTML =
      '<div class="mk"><h1>完成登入</h1><p>請再輸入一次你的電郵地址，以確認是你本人。</p>' +
      '<form class="mk-form" id="mk-confirm"><label><span>電郵</span>' +
      '<input type="email" name="email" required autocomplete="email"></label>' +
      '<button class="btn primary" type="submit">登入</button></form><p class="mk-status" role="status"></p>' +
      '<p><button class="btn" type="button" id="mk-resend" hidden>重新寄出登入電郵</button></p></div>';
    var form = host.querySelector('#mk-confirm');
    var btn = form.querySelector('button');
    var status = host.querySelector('.mk-status');
    var resend = host.querySelector('#mk-resend');
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (btn.disabled) return;
      btn.disabled = true;
      status.textContent = '登入中…';
      finishLink(form.email.value.trim(), code).then(afterSignIn, function (err) {
        status.textContent = err.message;
        btn.disabled = false;
        if (err.spent) resend.hidden = false;
      });
    });
    resend.addEventListener('click', function () {
      if (!form.reportValidity()) return;
      var email = form.email.value.trim();
      resend.disabled = true;
      status.textContent = '寄出中…';
      sendEmail(email).then(function (hasCode) {
        if (hasCode) { location.hash = '#/signin'; return; } // which asks for it
        status.textContent = SENT;
        // This link is finished with, and so is the request to confirm it.
        form.hidden = form.previousElementSibling.hidden = true;
        resend.hidden = true;
      }, function (err) {
        status.textContent = err.message;
        resend.disabled = false;
      });
    });
  }

  /* Back to what they were doing when asked to sign in, or else to the home
     page. The API is asked first, as that is when a newcomer joins: if it says
     no, the account page is where the reason is shown. */
  function afterSignIn() {
    var next = sessionStorage.getItem('market.after') || '';
    sessionStorage.removeItem('market.after');
    return loadMe(true).then(function () { return next; }, function () { return '#/me'; }).then(function (to) {
      Nav.go(to.charAt(0) === '/' ? to : '/' + to);
    });
  }

  /* The app stores' reviewers have no way to open the email we send, so their
     account has a password. It is an ordinary member's in every other way; no
     one else's account has one. See docs/marketplace.md. */
  function renderReviewer(box) {
    box.innerHTML = window.BackLink('#/signin', '返回登入') + '<h1 lang="en">App reviewer sign-in</h1>' +
      '<p lang="en">For app store review only. Use the email and password in the review notes.</p>' +
      '<form class="mk-form" lang="en"><label><span>Email</span><input type="email" name="email" required autocomplete="username"></label>' +
      '<label><span>Password</span><input type="password" name="password" required autocomplete="current-password"></label>' +
      '<button class="btn primary" type="submit">Sign in</button></form><p class="mk-status" role="status"></p>';
    box.querySelector('.backlink').addEventListener('click', function (e) { e.preventDefault(); renderSignIn(box); });
    var form = box.querySelector('form');
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var btn = form.querySelector('button');
      btn.disabled = true;
      startSession(identity('accounts:signInWithPassword', {
        email: form.email.value.trim(), password: form.password.value, returnSecureToken: true,
      })).then(function () { location.reload(); }, function (err) {
        btn.disabled = false;
        box.querySelector('.mk-status').textContent = err.message;
      });
    });
  }

  /* ------------------------------------------------------------- 順豐自提點 */

  var SF_KIND = { station: '順豐站', locker: '智能櫃', partner: '合作點' };
  var SF_SITE = 'https://hk.sf-express.com/hk/tc/more/sf-locker';
  var sfPoints = null;
  function loadSfPoints() {
    if (!sfPoints) {
      sfPoints = fetch('data/sf-points.json').then(function (r) {
        if (!r.ok) throw new Error('sf-points ' + r.status);
        return r.json();
      }).then(function (d) { return d.points; });
      sfPoints.catch(function () { sfPoints = null; }); // let the next try fetch again
    }
    return sfPoints;
  }

  function pointHtml(p) {
    return '<strong>' + esc(p.code) + '</strong>' +
      (p.unlisted ? '<div class="mk-faint">不在我們的名單上，請先到<a href="' + SF_SITE + '" target="_blank" rel="noopener">順豐網站</a>核對點碼和地址。</div>'
        : ' <span class="mk-tag">' + (SF_KIND[p.kind] || '') + '</span> ' + (p.kind === 'partner' ? esc(p.name || '') : '') +
          '<div>' + esc(p.address) + '</div>' + (p.hours ? '<div class="mk-faint">' + esc(p.hours) + '</div>' : ''));
  }

  /* Search by address, area or number, then tap one. Returns a function
     giving the chosen number, '' for none. */
  function pointPicker(host, current) {
    var chosen = current || null;
    host.innerHTML = '<label><span>順豐自提點</span><input type="search" autocomplete="off" enterkeyhint="search"' +
      ' placeholder="輸入地址、地區或點碼搜尋"></label>' +
      '<div class="mk-sf-chosen"></div><p class="mk-faint" role="status"></p><ul class="mk-sf-list"></ul>';
    var input = host.querySelector('input');
    var status = host.querySelector('[role=status]');
    var list = host.querySelector('.mk-sf-list');
    var timer = null;

    function drawChosen() {
      var el = host.querySelector('.mk-sf-chosen');
      el.innerHTML = chosen ? pointHtml(chosen) + '<button class="linkish" type="button">移除</button>' : '';
      if (chosen) el.querySelector('button').addEventListener('click', function () { chosen = null; drawChosen(); });
      if (!input.value) status.textContent = chosen ? '' : '買書時寄到這裏。只有你買書的賣家看得到。';
    }

    function search() {
      var q = input.value;
      if (!q.trim()) { list.innerHTML = ''; status.textContent = ''; drawChosen(); return; }
      loadSfPoints().then(function (points) {
        if (input.value !== q) return; // typed on since
        var r = window.searchSfPoints(points, q, 20);
        // A full number we do not have: a new locker, most likely.
        var typed = window.sfCode(q);
        if (typed && !(r.exact && r.total)) r = { exact: true, total: 1, points: [{ code: typed, unlisted: true }] };
        status.textContent = !r.total
          ? (q.trim().length < 2 ? '請輸入最少兩個字。' : '找不到。試試輸入地區、街名或屋苑名稱。')
          : r.exact ? '找到 ' + r.total + ' 個' + (r.total > r.points.length ? '，顯示首 ' + r.points.length + ' 個；加上街名可收窄' : '') + '。按一下選擇。'
            : '沒有完全相符的地址，以下是最接近的自提點。';
        list.innerHTML = r.points.map(function (p, i) {
          return '<li><button type="button" data-i="' + i + '">' +
            (p.unlisted ? '<strong>' + esc(p.code) + '</strong><div class="mk-faint">不在我們的名單上，仍然使用這個點碼</div>' : pointHtml(p)) +
            '</button></li>';
        }).join('');
        list.querySelectorAll('button').forEach(function (b) {
          b.addEventListener('click', function () {
            chosen = r.points[Number(b.dataset.i)];
            input.value = '';
            list.innerHTML = '';
            drawChosen();
            status.textContent = '已選擇。請按「儲存」。順豐的自提點會變動，請到順豐網站核對是否仍然營業。';
          });
        });
      }, function () { status.textContent = '未能載入順豐自提點名單，請稍後再試。'; });
    }

    input.addEventListener('input', function () { clearTimeout(timer); timer = setTimeout(search, 200); });
    // Enter would submit the profile with the search half done.
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); clearTimeout(timer); search(); }
    });
    drawChosen();
    return function () { return chosen ? chosen.code : ''; };
  }

  /* A mobile is a country code and a number. The code starts at +852 and can
     be changed. `other` is a saved FPS that is not a mobile: an email or an
     FPS ID, from before the two fields became one. */
  function splitMobile(id) {
    id = String(id || '');
    var hk = id.match(/^(?:\+?852-?)?(\d{8})$/);
    if (hk) return { code: '+852', number: hk[1] };
    var abroad = id.match(/^(\+\d{1,3})-(\d+)$/);
    if (abroad) return { code: abroad[1], number: abroad[2] };
    return { code: '+852', number: /^\+/.test(id) ? id : '', other: id };
  }

  function joinMobile(code, number) {
    number = number.trim();
    code = code.replace(/\D/g, '').replace(/^0+/, '');
    // A number typed with its own + keeps that code.
    if (!number || !code || number.charAt(0) === '+') return number;
    return '+' + code + '-' + number.replace(/\D/g, '');
  }

  function renderMe(box) {
    if (!signedIn()) { location.hash = '#/signin'; return; }
    box.classList.add('mk-me', 'mk-account');
    Promise.all([loadMe(true), call('GET', '/api/me/copies')])
      .then(function (r) {
        var u = r[0];
        var copies = r[1].copies;
        var paid = u.payout ? splitMobile(u.payout.fps_id) : null;
        // Someone paid by FPS but with no phone saved: offer that mobile.
        var tel = splitMobile(u.phone || (paid && !paid.other ? u.payout.fps_id : ''));
        // Paid somewhere other than this mobile, from when there were two
        // fields. It stays so until they tick the box to change it.
        // The account name is asked for with the first priced listing
        // (listForm). Here it is only for correcting it, or when something
        // else was refused for want of it.
        var askName = payOn && (u.payout || sessionStorage.getItem('market.needPayout'));
        var elsewhere = payOn && paid && (paid.other || paid.code !== tel.code || paid.number !== tel.number);
        box.innerHTML =
          '<h1 class="sr-only">我的帳戶</h1><div id="mk-identity"></div>' +
          '<form class="mk-form" id="mk-profile">' +
          '<label><span>手機號碼</span><span class="mk-mobile">' +
          '<input name="phone_code" type="tel" maxlength="6" aria-label="區號" value="' + esc(tel.code) + '">' +
          '<input name="phone" type="tel" aria-label="手機號碼" value="' + esc(tel.number) + '"></span></label>' +
          '<p class="mk-faint">' + (payOn ? '用於 FPS 收款或順豐收貨' : '用於順豐收貨') + '。買書時，賣家會看到這個號碼，方便寄出；賣書時，我們不會向買家顯示。</p>' +
          (elsewhere
            ? '<div class="mk-elsewhere"><p>你現時的 FPS 收款是 <strong>' + esc(u.payout.fps_id) + '</strong>，與手機號碼不同。</p>' +
              '<label><input type="checkbox" name="payout_switch"> 改用上面的手機號碼收款</label></div>'
            : '') +
          '<div class="mk-sf" id="mk-sf"></div>' +
          '<label><span>簡介</span><textarea name="bio" maxlength="500" rows="2">' + esc(u.bio) + '</textarea></label>' +
          (askName
            ? '<label><span>收款戶口名稱</span><input name="payout_name" maxlength="80" placeholder="銀行戶口上的英文名" value="' +
              esc(u.payout ? u.payout.name : '') + '"></label>' +
              '<p class="mk-faint">須與銀行戶口姓名相同，只用於轉賬給你。</p>'
            : '') +
          '<button class="btn primary" type="submit">儲存</button> <span class="mk-status"></span></form>' +
          '<h2 class="section-title">書架</h2>' +
          '<label class="mk-switch"><input type="checkbox" role="switch" id="mk-shelf-public"' + (u.shelf_private ? '' : ' checked') + '>' +
          ' 在個人主頁顯示我的書架</label> <span class="mk-faint" id="mk-shelf-status" role="status"></span>' +
          '<p class="mk-faint">其他人會看到你有甚麼書。關閉後，你放售的書仍會顯示。</p>' +
          '<div id="mk-after-sale"><p>書賣出後：<span class="mk-faint" role="status"></span></p>' +
          '<div class="mk-theme" role="radiogroup" aria-label="書賣出後">' +
          [['', '問我'], ['remove', '從書架移除'], ['keep', '保留在書架']].map(function (t) {
            return '<label class="mk-switch"><input type="radio" name="after_sale" value="' + t[0] + '"' +
              ((u.after_sale || '') === t[0] ? ' checked' : '') + '> ' + t[1] + '</label>';
          }).join('') + '</div></div>' +
          '<button class="btn" type="button" id="mk-shelf-export">匯出書架</button> <span class="mk-faint" id="mk-export-status" role="status"></span>' +
          '<h2 class="section-title">外觀</h2>' +
          '<div class="mk-theme" id="mk-theme" role="radiogroup" aria-label="外觀">' +
          [['', '跟隨裝置'], ['light', '淺色'], ['dark', '深色']].map(function (t) {
            return '<label class="mk-switch"><input type="radio" name="theme" value="' + t[0] + '"' +
              (Theme.get() === t[0] ? ' checked' : '') + '> ' + t[1] + '</label>';
          }).join('') + '</div>' +
          '<p class="mk-faint">只適用於這部裝置。</p>' +
          (window.AppNotices ? '<h2 class="section-title">通知</h2><div id="mk-notices"></div>' : '') +
          '<h2 class="section-title">邀請朋友</h2><div id="mk-invites"><p class="mk-faint">載入中…</p></div>' +
          '<h2 class="section-title">連接 AI 助手</h2><div id="mk-connections"><p class="mk-faint">載入中…</p></div>' +
          '<h2 class="section-title">我放售的書（' + copies.length + '）</h2>' +
          (copies.length ? '<ul class="mk-list" id="mk-mine">' + copies.map(function (c) { return copyRowMine(c); }).join('') + '</ul>'
            : '<p class="mk-faint">還沒有。在我的書架，按書下面的「放售」。</p>') +
          '<div id="mk-publishers"></div><div id="mk-authors"></div>' +
          (u.blocked.length ? '<h2 class="section-title">已封鎖的書友（' + u.blocked.length + '）</h2><ul class="mk-list">' + u.blocked.map(function (b) {
            return '<li>' + userLink(b) + ' ' + blockLink(b.uid) + '</li>';
          }).join('') + '</ul>' : '') +
          '<h2 class="section-title">幫助</h2><p>有問題或意見，請寫信到 <a href="mailto:staff@justbooks.store">staff@justbooks.store</a>。</p>' +
          '<p><a href="/member-terms">使用條款</a> · <a href="/privacy">私隱政策</a></p>' +
          '<h2 class="section-title">刪除帳戶</h2><div id="mk-delete"></div>';

        renderIdentity(box);
        renderNotices(box.querySelector('#mk-notices'));
        var shelfSwitch = box.querySelector('#mk-shelf-public');
        shelfSwitch.addEventListener('change', function () {
          var status = box.querySelector('#mk-shelf-status');
          shelfSwitch.disabled = true;
          status.textContent = '儲存中…';
          call('PATCH', '/api/me', { shelf_private: !shelfSwitch.checked }).then(function (d) {
            me = u = d.user;
            status.textContent = u.shelf_private ? '已儲存，書架不公開' : '已儲存，書架公開';
          }, function (err) {
            shelfSwitch.checked = !shelfSwitch.checked;
            status.textContent = '';
            handle(err, shelfSwitch.parentNode.parentNode);
          }).then(function () { shelfSwitch.disabled = false; });
        });
        var sale = box.querySelector('#mk-after-sale');
        sale.addEventListener('change', function (e) {
          var status = sale.querySelector('[role="status"]');
          var all = sale.querySelectorAll('input');
          all.forEach(function (x) { x.disabled = true; });
          status.textContent = '儲存中…';
          call('PATCH', '/api/me', { after_sale: e.target.value }).then(function (d) {
            me = u = d.user;
            status.textContent = '已儲存';
          }, function (err) {
            all.forEach(function (x) { x.checked = x.value === (u.after_sale || ''); });
            status.textContent = '';
            handle(err, sale);
          }).then(function () { all.forEach(function (x) { x.disabled = false; }); });
        });
        var exporting = box.querySelector('#mk-shelf-export');
        exporting.addEventListener('click', function () {
          var status = box.querySelector('#mk-export-status');
          exporting.disabled = true;
          status.textContent = '';
          shelfGet().then(function (items) {
            if (!Object.keys(items).length) status.textContent = '書架還是空的。';
            else saveShelf(items);
          }).catch(function (err) { handle(err, exporting.parentNode); })
            .then(function () { exporting.disabled = false; });
        });
        box.querySelector('#mk-theme').addEventListener('change', function (e) { Theme.set(e.target.value); });
        var form = box.querySelector('#mk-profile');
        var sfPoint = pointPicker(box.querySelector('#mk-sf'), u.sf_point);
        form.addEventListener('submit', function (e) {
          e.preventDefault();
          var change = {
            phone: joinMobile(form.phone_code.value, form.phone.value), bio: form.bio.value,
          };
          change.sf_point = sfPoint();
          // Paid at the mobile, unless they are paid elsewhere and have not
          // asked to change. No account name yet: they are not selling.
          if (askName && (u.payout || form.payout_name.value.trim())) {
            var keep = elsewhere && !(form.payout_switch.checked && change.phone);
            if (!keep || form.payout_name.value.trim() !== u.payout.name) {
              change.payout_fps = keep ? u.payout.fps_id : change.phone;
              change.payout_name = form.payout_name.value;
            }
          }
          form.querySelector('.mk-status').textContent = ''; // an earlier 已儲存
          busy(form.querySelector('[type=submit]'), call('PATCH', '/api/me', change)).then(function (d) {
            me = u = d.user;
            if (elsewhere && change.payout_fps && change.payout_fps === change.phone) {
              elsewhere = false;
              form.querySelector('.mk-elsewhere').remove();
            }
            form.querySelector('.mk-status').textContent = '已儲存';
            var back = sessionStorage.getItem('market.after');
            var ready = d.user.phone && (!sessionStorage.getItem('market.needPayout') || d.user.payout) && (!sessionStorage.getItem('market.needPoint') || d.user.sf_point);
            if (back && ready) {
              sessionStorage.removeItem('market.needPayout');
              sessionStorage.removeItem('market.needPoint');
              sessionStorage.removeItem('market.after');
              Nav.go(back.charAt(0) === '/' ? back : '/' + back);
            }
          }, function (err) { handle(err, form); });
        });
        var mineList = box.querySelector('#mk-mine');
        if (mineList) mineList.addEventListener('click', function (e) {
          var b = e.target.closest('[data-withdraw], [data-edit]');
          if (!b) return;
          if (b.dataset.edit) {
            var c = copies.filter(function (x) { return x.id === b.dataset.edit; })[0];
            var row = b.closest('li');
            editCopy(mineList, row, c, false, function (now) {
              Object.assign(c, now);
              row.outerHTML = copyRowMine(c, '已儲存');
            });
            return;
          }
          withdraw(b, function () { renderMe(box); }, b.closest('li'));
        });
        renderMyPages(box.querySelector('#mk-publishers'), 'publisher');
        renderMyPages(box.querySelector('#mk-authors'), 'author');
        renderInvites(box.querySelector('#mk-invites'));
        renderConnections(box.querySelector('#mk-connections'));
        renderDelete(box.querySelector('#mk-delete'));
        safetyLinks(box, function () { renderMe(box); });
        if (u.terms_due) askTerms().catch(function () { /* asked again when they write something */ });
      })
      .catch(function (err) { handle(err, box); });
  }

  /* What it says is what workers/search/delete-account.js does, and what
     delete-account.html and privacy.html tell everyone else. */
  function renderDelete(host) {
    host.innerHTML = '<p class="mk-faint">永久刪除你的帳戶和個人資料。</p>' +
      '<button class="btn" type="button">刪除帳戶…</button>';
    host.querySelector('button').addEventListener('click', function () {
      host.innerHTML = '<div class="mk-form mk-elsewhere"><p><strong>確定刪除帳戶？刪除後無法復原。</strong></p>' +
        '<p>會刪除：電郵、名稱、頭像、簡介、手機號碼、自提點、收款資料、書架、放售的書、等待批核的書單、管理出版社或作者頁面的申請和身分、你為作者頁面設定的內容，以及你寫的訊息。</p>' +
        '<p>會保留：已完成的訂單和付款紀錄，以及你新增到目錄的書，但不再顯示你的名稱。你的用戶名不會再給其他人使用。</p>' +
        '<p>想保留書單，請先按上面的「匯出書架」。日後想再加入，需要新的邀請。</p>' +
        '<div class="mk-actions"><button class="btn mk-delete" type="button">永久刪除</button>' +
        '<button class="btn ghost" type="button">取消</button></div><p class="mk-status" role="status"></p></div>';
      var form = host.firstChild;
      var go = form.querySelector('.mk-delete');
      var stop = form.querySelector('.ghost');
      var status = form.querySelector('[role=status]');
      stop.addEventListener('click', function () { renderDelete(host); });
      stop.focus();
      go.addEventListener('click', function () {
        go.disabled = stop.disabled = true;
        status.textContent = '刪除中…';
        call('DELETE', '/api/me').then(function () {
          localStorage.removeItem(PENDING);
          alert('你的帳戶已刪除。');
          signOut();
        }, function (err) {
          go.disabled = stop.disabled = false;
          status.textContent = '';
          if (!/sign in again to delete/.test(err.message || '')) { handle(err, form); return; }
          // Firebase only deletes a sign-in made recently.
          status.innerHTML = '為保障你的帳戶，請先重新登入，再回到這裏刪除。<button class="linkish" type="button">登出並重新登入</button>';
          status.querySelector('button').addEventListener('click', function () {
            saveSession(null);
            me = null;
            sessionStorage.setItem('market.after', '#/me');
            location.hash = '#/signin';
          });
        });
      });
    });
  }

  /* ------------------------------------------------- username and picture */

  var USERNAME_RULE = UserUrl.MIN + ' 至 ' + UserUrl.MAX + ' 個字元，只可使用小寫英文字母、數字、連字號及底線。';

  var ICON = {
    pen: '<path d="M4 20l1-4.5L16.5 4a2.1 2.1 0 0 1 3 0l.5.5a2.1 2.1 0 0 1 0 3L8.5 19 4 20zM14.5 6l3.5 3.5"/>',
    bin: '<path d="M4 7h16M9 7V4.5h6V7M6.5 7l.8 12.5h9.4L17.5 7M10 11v5M14 11v5"/>',
    camera: '<path d="M4 8h3.5L9 5.5h6L16.5 8H20a1 1 0 0 1 1 1v9.5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13.5" r="3.5"/>',
  };

  function icon(name) {
    return '<svg class="mk-icon" viewBox="0 0 24 24" aria-hidden="true">' + ICON[name] + '</svg>';
  }

  /* The top of 我的帳戶: the picture, the names and the email. The picture is
     its own button for changing it, and the pen turns the name into a field. */
  function renderIdentity(box) {
    var host = box.querySelector('#mk-identity');
    var u = me;
    var change = u.avatar ? '更換頭像' : '加入頭像';
    updateMenu(); // the same picture is in the top bar
    host.innerHTML = '<div class="mk-profile-head"><div class="mk-avatar' + (u.avatar ? '' : ' mk-avatar-none') + '">' +
      '<button type="button" id="mk-avatar" aria-label="' + change + '" title="' + change + '">' + face(u, true) +
      '<span class="mk-avatar-over">' + icon('camera') + '</span></button>' +
      (u.avatar ? '<button type="button" id="mk-avatar-drop" aria-label="移除頭像" title="移除頭像">' + icon('bin') + '</button>' : '') +
      '</div><div class="mk-who"><div id="mk-name"></div>' +
      (u.username ? '<div class="mk-username">@' + esc(u.username) +
        (u.username_changed ? '' : ' <button class="linkish" type="button" id="mk-rename">更改</button>') + '</div>' : '') +
      '<div class="mk-faint">' + esc(u.email) + ' <button class="linkish" id="mk-new-email" type="button" aria-label="更改電郵">更改</button> · <button class="linkish" id="mk-signout" type="button">登出</button></div>' +
      '<input type="file" accept="image/*" hidden><span class="mk-faint" role="status"></span></div></div>' +
      '<div id="mk-rename-form"></div><div id="mk-email-form"></div>';

    var file = host.querySelector('input[type=file]');
    var status = host.querySelector('[role=status]');
    function save(work) {
      status.textContent = '儲存中…';
      busy(host.querySelectorAll('.mk-avatar button'), work).then(function (d) { me = d.user; renderIdentity(box); },
        function (err) { status.textContent = ''; handle(err, host); });
    }
    host.querySelector('#mk-avatar').addEventListener('click', function () { file.click(); });
    file.addEventListener('change', function () {
      if (file.files[0]) {
        save(smallJpeg(file.files[0], 256).then(function (image) { return call('PUT', '/api/me/avatar', { image: image }); }));
      }
      file.value = '';
    });
    var drop = host.querySelector('#mk-avatar-drop');
    if (drop) drop.addEventListener('click', function () {
      if (confirm('移除頭像？')) save(call('DELETE', '/api/me/avatar'));
    });
    host.querySelector('#mk-signout').addEventListener('click', signOut);
    var rename = host.querySelector('#mk-rename');
    if (rename) rename.addEventListener('click', function () { renameForm(box); });
    host.querySelector('#mk-new-email').addEventListener('click', function () { emailForm(box); });
    // Back from fetching the code, in an app that was closed meanwhile.
    if (awaitedNewEmail()) emailCodeForm(box, awaitedNewEmail());
    showName(host.querySelector('#mk-name'));
  }

  function showName(host) {
    host.innerHTML = '<strong>' + esc(me.name) + '</strong> ' +
      '<button class="mk-pen" type="button" aria-label="更改顯示名稱" title="更改顯示名稱">' + icon('pen') + '</button>';
    host.querySelector('button').addEventListener('click', function () { editName(host); });
  }

  function editName(host) {
    host.innerHTML = '<form class="mk-name-form"><input name="name" aria-label="顯示名稱" maxlength="40" required autocomplete="off" value="' +
      esc(me.name) + '"><button class="btn primary" type="submit">儲存</button>' +
      '<button class="btn ghost" type="button">取消</button></form>';
    var form = host.firstChild;
    var input = form.elements.name;
    var submit = form.querySelector('[type=submit]');
    function close() {
      showName(host);
      host.querySelector('button').focus();
    }
    form.querySelector('[type=button]').addEventListener('click', close);
    input.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !e.isComposing) close(); });
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (submit.disabled) return;
      if (!input.value.trim()) { input.value = ''; form.reportValidity(); return; }
      submit.disabled = true;
      call('PATCH', '/api/me', { name: input.value }).then(function (d) {
        me = d.user;
        updateMenu();
        close();
      }, function (err) { submit.disabled = false; handle(err, form); });
    });
    input.focus();
    input.select();
  }

  function renameForm(box) {
    var host = box.querySelector('#mk-rename-form');
    host.innerHTML = '<form class="mk-form mk-elsewhere"><p><strong>更改用戶名</strong></p>' +
      '<p>用戶名只能更改一次。原有的用戶名仍然有效，而且不會被其他人使用。</p>' +
      '<input name="username" aria-label="新用戶名" placeholder="輸入你的新用戶名" required autocomplete="off"' +
      ' autocapitalize="off" autocorrect="off" spellcheck="false" maxlength="' + (UserUrl.MAX + 1) + '">' +
      '<p class="mk-faint" role="status"></p>' +
      '<div class="mk-actions"><button class="btn primary" type="submit" disabled>儲存</button>' +
      '<button class="btn ghost" type="button">取消</button></div></form>';
    var form = host.firstChild;
    var input = form.username;
    var status = form.querySelector('[role=status]');
    var submit = form.querySelector('[type=submit]');
    var timer = null;

    function look() {
      clearTimeout(timer);
      var name = UserUrl.clean(input.value);
      submit.disabled = true;
      if (!UserUrl.valid(name)) { status.textContent = USERNAME_RULE; return; }
      if (name === me.username) { status.textContent = '這已經是你的用戶名。'; return; }
      status.textContent = '檢查中…';
      timer = setTimeout(function () {
        var still = function () { return UserUrl.clean(input.value) === name; };
        call('GET', '/api/usernames/' + name, null, false).then(function (d) {
          if (!still()) return;
          submit.disabled = !d.available;
          status.textContent = d.available ? '可以使用。你的個人主頁會是 ' + location.host + '/@' + name : '此用戶名已被使用。';
        }, function () {
          if (!still()) return;
          submit.disabled = false; // saving checks again
          status.textContent = '無法檢查是否可用，你仍可嘗試儲存。';
        });
      }, 300);
    }

    input.addEventListener('input', look);
    form.querySelector('[type=button]').addEventListener('click', function () { host.innerHTML = ''; });
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (submit.disabled) return;
      submit.disabled = true;
      call('POST', '/api/me/username', { username: input.value }).then(function (d) {
        me = d.user;
        renderIdentity(box);
        box.querySelector('#mk-identity [role=status]').textContent = '用戶名已更新';
      }, function (err) { look(); handle(err, form); });
    });
    look();
    input.focus();
  }

  /* ------------------------------------------------- another email */

  function awaitedNewEmail() {
    var c = null;
    try { c = JSON.parse(localStorage.getItem(NEW_EMAIL) || 'null'); } catch (e) { c = null; }
    if (c && c.id && c.until > Date.now() && me && c.uid === me.uid) return c;
    localStorage.removeItem(NEW_EMAIL);
    return null;
  }

  function sendNewEmail(email) {
    return call('POST', '/api/me/email', { email: email }).then(function (d) {
      localStorage.setItem(NEW_EMAIL, JSON.stringify({ id: d.id, email: email, until: Date.now() + d.minutes * 60000, uid: me.uid }));
    }, function (err) { throw emailError(err); });
  }

  /* What the API refuses, in the reader's words. Being signed out is left for
     handle() to say. */
  function emailError(err) {
    var left = err.status === 403 && /(\d+) left/.exec(err.message);
    var says = left ? '確認碼不正確，還可以試 ' + left[1] + ' 次。'
      : err.status === 410 ? '確認碼已失效，請按「重新寄出」。'
      : err.status === 400 ? '電郵地址格式不正確。'
      : err.status === 429 ? '嘗試次數太多，請一小時後再試。'
      : /already your email/.test(err.message) ? '這已經是你的登入電郵。'
      : err.status === 409 ? '這個電郵已有另一個帳戶，不能使用。'
      : err.status === 503 ? '暫時未能寄出確認碼，請稍後再試。'
      : /suspended/.test(err.message) ? '你的帳戶已停用，不能更改電郵。'
      : err.status === 401 || err.message === 'signed-out' ? '' : '未能更改電郵，請檢查網絡後再試。';
    if (!says) return err;
    var out = new Error(says);
    out.wrong = !!left || err.status === 410;
    out.said = true;
    return out;
  }

  function emailForm(box) {
    var host = box.querySelector('#mk-email-form');
    host.innerHTML = '<form class="mk-form mk-elsewhere"><p><strong>更改電郵</strong></p>' +
      '<p>我們會寄一個 6 位數字確認碼到新電郵。你的帳戶、書架、放售的書和訂單都不變，以後改用新電郵登入。</p>' +
      '<input type="email" name="email" aria-label="新電郵" placeholder="輸入你的新電郵" required autocomplete="email" inputmode="email">' +
      '<p class="mk-status" role="status"></p>' +
      '<div class="mk-actions"><button class="btn primary" type="submit">寄出確認碼</button>' +
      '<button class="btn ghost" type="button">取消</button></div></form>';
    var form = host.firstChild;
    var status = form.querySelector('[role=status]');
    form.querySelector('[type=button]').addEventListener('click', function () { host.innerHTML = ''; });
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      status.textContent = '寄出中…';
      busy(form.querySelectorAll('button'), sendNewEmail(form.email.value.trim())).then(function () {
        emailCodeForm(box, awaitedNewEmail());
      }, function (err) {
        status.textContent = err.said ? err.message : '';
        if (!err.said) handle(err, form);
      });
    });
    form.email.focus();
  }

  function emailCodeForm(box, awaited, note) {
    var host = box.querySelector('#mk-email-form');
    host.innerHTML = '<form class="mk-form mk-elsewhere"><p><strong>更改電郵</strong></p>' +
      '<p>我們已把確認碼寄到 <strong>' + esc(awaited.email) + '</strong>，10 分鐘內有效（可能在垃圾郵件匣）。</p>' +
      codeField('確認碼', 'mk-email-status') +
      '<p class="mk-status" id="mk-email-status" role="status">' + esc(note || '') + '</p>' +
      '<div class="mk-actions"><button class="btn primary" type="submit">更改電郵</button>' +
      '<button class="btn ghost" type="button">取消</button></div>' +
      '<p class="mk-faint"><button class="linkish" type="button" id="mk-email-resend">重新寄出</button></p></form>';
    var form = host.firstChild;
    var status = form.querySelector('[role=status]');
    form.querySelector('.ghost').addEventListener('click', function () {
      localStorage.removeItem(NEW_EMAIL);
      host.innerHTML = '';
    });
    form.querySelector('#mk-email-resend').addEventListener('click', function () {
      status.textContent = '寄出中…';
      busy(form.querySelectorAll('button'), sendNewEmail(awaited.email)).then(function () {
        emailCodeForm(box, awaitedNewEmail(), '已寄出新的確認碼，請用最新一封電郵。');
      }, function (err) {
        status.textContent = err.said ? err.message : '';
        if (!err.said) handle(err, form);
      });
    });
    wireCode(form, status, '更改中…', function (code) {
      return call('POST', '/api/me/email/code', { id: awaited.id, code: code }).then(function (d) {
        localStorage.removeItem(NEW_EMAIL);
        // Firebase has ended the sign-in with the old address, here too.
        return (d.oobCode ? keepSession(signInWithLink(d.email, d.oobCode)) : Promise.reject(new Error('no code'))).then(function () {
          me.email = d.email;
          renderIdentity(box);
          box.querySelector('#mk-identity [role=status]').textContent = '電郵已更改。其他裝置要用新電郵重新登入。';
        }, function () {
          alert('電郵已更改。請用新電郵重新登入。');
          localStorage.setItem(PENDING, d.email);
          saveSession(null);
          me = null;
          sessionStorage.setItem('market.after', '#/me');
          location.hash = '#/signin';
        });
      }, function (err) {
        err = emailError(err);
        if (!err.said) { handle(err, form); return; }
        throw err;
      });
    });
  }

  /* The middle of a picture as a small square JPEG, in base64, or with `whole`
     all of it, no side longer than `size`. Drawing it again also leaves behind
     the location a phone writes into its photos. */
  function smallJpeg(file, size, whole) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        // An SVG may not say how large it is.
        var w = img.naturalWidth || size;
        var h = img.naturalHeight || size;
        var side = Math.min(w, h);
        var canvas = document.createElement('canvas');
        canvas.width = canvas.height = size;
        if (whole) {
          var scale = Math.min(1, size / Math.max(w, h));
          canvas.width = Math.max(1, Math.round(w * scale));
          canvas.height = Math.max(1, Math.round(h * scale));
        }
        var g = canvas.getContext('2d');
        g.fillStyle = '#fff'; // a JPEG has no transparency
        g.fillRect(0, 0, canvas.width, canvas.height);
        g.imageSmoothingQuality = 'high';
        if (whole) g.drawImage(img, 0, 0, canvas.width, canvas.height);
        else g.drawImage(img, (w - side) / 2, (h - side) / 2, side, side, 0, 0, size, size);
        resolve(canvas.toDataURL('image/jpeg', whole ? 0.92 : 0.85).split(',')[1]);
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject(new Error('打不開這張圖片，請選擇 JPEG 或 PNG 檔案。'));
      };
      img.src = url;
    });
  }

  /* Off sale but still theirs: the API puts it on their shelf if it was not there. */
  function withdraw(b, done, host) {
    if (!confirm('停止放售這本書？書會保留在你的書架。')) return;
    b.disabled = true;
    call('PATCH', '/api/copies/' + encodeURIComponent(b.dataset.withdraw), { status: 'gone', keep: true }).then(function (d) {
      if (d.shelf) window.ShelfKept(d.shelf.id, { p: d.shelf.p, at: d.shelf.at });
      done();
    }, function (err) { b.disabled = false; handle(err, host); });
  }

  /* `saved` is said beside the buttons of a row just changed. */
  function copyRowMine(c, saved) {
    var status = c.status === 'reserved' ? '<span class="mk-tag">已有人落單</span>' : c.status === 'hidden' ? '<span class="mk-tag">已被隱藏</span>' : '';
    return '<li>' + bookLink(c.book_id, c.title) + ' ' + status +
      '<div class="mk-faint">' + esc(price(c.price)) + ' · ' + esc(CONDITION[c.condition] || '狀況未填') + '</div>' +
      (c.note ? '<div class="mk-quote">' + esc(c.note) + '</div>' : '') +
      (c.status === 'available' ? '<button class="linkish" type="button" data-edit="' + esc(c.id) + '">更改</button> · ' +
        '<button class="linkish" type="button" data-withdraw="' + esc(c.id) + '">停止放售</button>' : '') +
      (typeof saved === 'string' ? ' <span class="mk-faint" role="status">' + esc(saved) + '</span>' : '') +
      '</li>';
  }

  /* 管理, the tab only the shop's admins have. The API checks the role itself. */
  function renderAdminPage(box) {
    if (!signedIn()) { sessionStorage.setItem('market.after', location.hash); location.hash = '#/signin'; return; }
    box.classList.add('mk-me', 'mk-account');
    loadMe(true).then(function (u) {
      if (u.role !== 'admin') { location.replace('#/me'); return; }
      function part(title, id) {
        return '<h2 class="section-title">' + title + '</h2><div id="' + id + '"><p class="mk-faint">載入中…</p></div>';
      }
      box.innerHTML = '<h1 class="sr-only">管理</h1><div id="mk-photos"></div>' +
        part('舉報（' + (u.reports || 0) + '）', 'mk-reports') +
        part('書友的書單（' + (u.lists || 0) + '）', 'mk-admin-lists') +
        part('出版社及作者申請（' + (u.claims || 0) + '）', 'mk-claims') +
        (payOn ? part('待轉賬／退款', 'mk-payouts') : '') +
        part('最近新增', 'mk-admin');
      renderCaps(box.querySelector('#mk-photos'));
      renderReports(box.querySelector('#mk-reports'));
      renderLists(box.querySelector('#mk-admin-lists'));
      renderClaims(box.querySelector('#mk-claims'));
      if (payOn) renderPayouts(box.querySelector('#mk-payouts'));
      renderAdmin(box.querySelector('#mk-admin'));
      sawAdmin(u.until);
    }).catch(function (err) { handle(err, box); });
  }

  /* Members who used up today's photos, on top as they may be waiting with the
     books in hand; nothing at all when there are none. One press adds more. */
  function renderCaps(host, data) {
    if (!data) {
      call('GET', '/api/admin/photos').then(function (d) { renderCaps(host, d); }, function (err) { handle(err, host); });
      return;
    }
    host.innerHTML = !data.members.length ? '' : '<h2 class="section-title">今天用完照片次數（' + data.members.length + '）</h2><ul class="mk-list">' + data.members.map(function (m) {
      return '<li><div>' + userLink({ uid: m.uid, username: m.username, name: m.name }) + (m.username ? ' <span class="mk-faint">@' + esc(m.username) + '</span>' : '') +
        ' · ' + esc(m.email) + (m.status === 'suspended' ? '（已停用）' : '') +
        '<br><span class="mk-faint">已辨認 ' + m.used + ' 張 · ' + esc(new Date(m.reached_at).toLocaleTimeString('zh-HK', { hour: 'numeric', minute: '2-digit' })) + ' 用完</span></div>' +
        '<div class="mk-actions"><button class="btn primary" type="button" data-more="' + esc(m.uid) + '">再加 ' + data.more + ' 張</button></div></li>';
    }).join('') + '</ul><p class="mk-faint">只限今天。次數會在早上 8 時自動重設。</p>';
    host.querySelectorAll('[data-more]').forEach(function (b) {
      b.addEventListener('click', function () {
        busy(b, call('POST', '/api/admin/photos/' + encodeURIComponent(b.dataset.more))).then(function (d) {
          renderCaps(host, d);
          checkNews(true);
        }, function (err) { handle(err, host); });
      });
    });
  }

  function renderReports(host) {
    call('GET', '/api/admin/reports').then(function (d) {
      if (!d.reports.length) { host.innerHTML = '<p class="mk-faint">沒有待處理的舉報。</p>'; return; }
      var kinds = { user: '書友', copy: '放售', book: '書目', cover: '封面', request: '交易' };
      host.innerHTML = '<ul class="mk-list">' + d.reports.map(function (r) {
        var where = r.kind === 'request' ? '<a href="#/request/' + encodeURIComponent(r.target) + '">查看交易和訊息</a>'
          : r.kind === 'copy' && r.book_id ? bookLink(r.book_id, r.title) : r.kind === 'book' ? bookLink(r.target, r.title) : r.kind === 'cover' ? bookLink(r.cover_book, r.title) : '';
        var words = r.kind === 'copy' ? r.copy_note : r.kind === 'user' ? r.about_bio : '';
        return '<li data-report-id="' + esc(r.id) + '"><strong>' + esc(REPORT[r.reason] || r.reason) + '</strong> · ' + kinds[r.kind] +
          ' <span class="mk-faint">' + esc(when(r.created_at)) + '</span>' +
          '<div>' + userLink({ uid: r.about_uid, username: r.about_username, name: r.about_name, deleted: r.about_status === 'deleted' }) +
          (r.about_status === 'suspended' ? '（已停用）' : '') + (r.reporters > 1 ? '，共有 ' + r.reporters + ' 人舉報過' : '') + (where ? ' · ' + where : '') + '</div>' +
          (words ? '<div class="mk-quote">' + esc(words) + '</div>' : '') + (r.kind === 'cover' ? coverThumb(r.target) : '') +
          '<div class="mk-faint">' + esc(r.by_name) + ' 舉報' + (r.note ? '：' + esc(r.note) : '') + '</div>' +
          '<div class="mk-actions">' +
          (r.kind === 'copy' || r.kind === 'book' ? '<button class="btn" type="button" data-hide="' + r.kind + '" data-id="' + esc(r.target) + '">隱藏內容</button>' : '') +
          (r.kind === 'cover' ? '<button class="btn" type="button" data-hide="cover" data-id="' + esc(r.target) + '">移除封面</button>' : '') +
          (r.about_status === 'active' ? '<button class="btn" type="button" data-hide="user" data-id="' + esc(r.about_uid) + '">停用帳戶</button>' : '') +
          '<button class="btn ghost" type="button" data-close>不用處理</button></div></li>';
      }).join('') + '</ul>';
      host.querySelectorAll('[data-hide], [data-close]').forEach(function (b) {
        b.addEventListener('click', function () {
          var row = b.closest('[data-report-id]');
          if (b.dataset.hide && !confirm(b.dataset.hide === 'user' ? '停用這個帳戶，並隱藏對方所有放售的書和加上的封面？' : b.dataset.hide === 'cover' ? '移除這個封面？' : '隱藏這項內容？')) return;
          b.disabled = true;
          (b.dataset.hide === 'cover' ? removeCover(b.dataset.id) : b.dataset.hide ? call('POST', '/api/admin/hide', { kind: b.dataset.hide, id: b.dataset.id }) : Promise.resolve()).then(function () {
            return call('POST', '/api/admin/reports/' + encodeURIComponent(row.dataset.reportId));
          }).then(function () { renderReports(host); checkNews(true); }, function (err) { b.disabled = false; handle(err, row); });
        });
      });
    }, function (err) { handle(err, host); });
  }

  /* ---------------------------------------------------- publishers and authors */

  /* What differs between the two kinds of page a member can run. */
  var PAGES = {
    publisher: {
      this: '這家出版社',
      by: '出版社',
      edit: '編輯出版社',
      mine: '我管理的出版社',
      title: '申請管理出版社頁面',
      picture: '標誌',
      hint: '例如：你的職位、公司電郵，以及出版社的網站或社交專頁',
      note: '用公司電郵登入會較容易核實。',
      recorded: '出版者名稱'
    },
    author: {
      this: '這位作者',
      by: '作者',
      edit: '編輯作者資料',
      mine: '我管理的作者頁面',
      title: '申請管理作者頁面',
      picture: '照片',
      hint: '例如：你是作者本人或其代表，以及可供核實的個人網站、社交專頁或出版社聯絡方法',
      note: '同名的作者會共用一頁，如頁內有其他人的書，請一併說明。',
      recorded: '作者名稱'
    }
  };

  /* How to reach a publisher or an author: what tools/lib/contacts.js reads. */
  var CONTACTS = {
    website: { label: '網站', mode: 'url', hint: 'https://example.com', wrong: '網站應該是完整的網址，例如 https://example.com。' },
    email: { label: '電郵', mode: 'email', hint: 'info@example.com', wrong: '這不是有效的電郵地址。' },
    whatsapp: { label: 'WhatsApp', hint: '+852 電話號碼', wrong: 'WhatsApp 應該是電話號碼（香港以外請加區號，例如 +886），或 wa.me 連結。' },
    signal: { label: 'Signal', hint: '+852 電話號碼或 signal.me 連結', wrong: 'Signal 應該是電話號碼（香港以外請加區號，例如 +886），或在 Signal 複製的 signal.me 連結。只有用戶名稱不能連結。' },
    instagram: { label: 'Instagram', hint: '用戶名稱或連結', wrong: 'Instagram 應該是用戶名稱或個人檔案的連結。' },
    threads: { label: 'Threads', hint: '用戶名稱或連結', wrong: 'Threads 應該是用戶名稱或個人檔案的連結。' },
    facebook: { label: 'Facebook', hint: '專頁名稱或連結', wrong: 'Facebook 應該是專頁的用戶名稱或連結。' }
  };

  /** { publisher: name } or { author: name }, as the API takes it. */
  function about(kind, name, more) {
    var out = more || {};
    out[kind] = name;
    return out;
  }

  /* Under the books on a publisher's or an author's page, in the place
     tools/lib/scope-page.js leaves for it: a way to ask to run the page, or to
     edit it. */
  function pageAdmin(host) {
    if (!host || !ENABLED) return;
    var kind = host.dataset.author ? 'author' : 'publisher';
    var name = host.dataset[kind];
    function ask() {
      var run = host.hasAttribute('data-claimed') ? '<span class="mk-quiet">此頁由' + PAGES[kind].by + '管理</span>' : '';
      // A publisher can have several admins, an author one.
      if (run && kind === 'author') { host.innerHTML = run; return; }
      host.innerHTML = (run && run + ' ') + '<button class="linkish mk-quiet" type="button">申請管理此頁</button>';
      host.querySelector('button').addEventListener('click', function () { claimPage(kind, name, draw, this); });
    }
    function draw(p) {
      host.toggleAttribute('data-claimed', p.claimed); // since the page was drawn
      if (p.can_edit) {
        host.innerHTML = '<span class="mk-links"><button class="linkish mk-quiet" type="button" data-do="edit">' + PAGES[kind].edit + '</button>' +
          '<button class="linkish mk-quiet" type="button" data-do="add">新增書目</button>' +
          (kind === 'publisher' ? '<button class="linkish mk-quiet" type="button" data-do="list">上載書單</button>' : '') +
          '<button class="linkish mk-quiet" type="button" data-do="covers">上載封面</button></span>';
        host.querySelectorAll('[data-do]').forEach(function (b) {
          b.addEventListener('click', function () { ({ edit: editPage, add: addToPage, list: addList, covers: addCovers })[b.dataset.do](host, kind, p, draw); });
        });
      } else if (p.claim === 'open') {
        host.innerHTML = '<span class="mk-quiet">已申請，等待批核</span> <button class="linkish mk-quiet" type="button">撤回申請</button>';
        host.querySelector('button').addEventListener('click', function () {
          if (!confirm('撤回申請？')) return;
          busy(this, call('DELETE', '/api/' + kind + '/claim', about(kind, name))).then(draw, function (err) { handle(err); });
        });
      } else ask();
    }
    if (!signedIn()) { ask(); return; }
    call('GET', '/api/' + kind + '?name=' + encodeURIComponent(name)).then(function (p) {
      draw(p);
      if (p.told) checkNews(true); // what became of their claim is on this page
    }, ask);
  }

  function claimPage(kind, name, done, button) {
    if (!signedIn()) { handle({ status: 401 }); return; }
    var words = PAGES[kind];
    var form;
    sheet('<h3>' + words.title + '</h3>' +
      '<p>批准後，你可以設定「' + esc(name) + '」的名稱、網址、聯絡方法、' + words.picture + '和簡介，並新增和更正這一頁的書目，以及上載封面。我們會先核實你的身分。</p>' +
      '<label><span>你和' + words.this + '的關係</span><textarea name="note" rows="4" maxlength="1000" required' +
      ' placeholder="' + words.hint + '"></textarea></label>' +
      '<p class="mk-faint">只有義守書店的管理員會看到以上內容和你的登入電郵。' + words.note + '</p>' +
      '<menu><button value="cancel" class="btn ghost" formnovalidate>取消</button><button value="ok" class="btn primary">提交申請</button></menu>',
    function (f) { form = f; }).then(function (answer) {
      if (!answer) return;
      return busy(button, call('POST', '/api/' + kind + '/claim', about(kind, name, { note: form.note.value }))).then(done);
    }).catch(function (err) { handle(err); });
  }

  function editPage(host, kind, p, done) {
    var words = PAGES[kind];
    var photo = kind === 'author';
    var logo; // undefined: as it is, '' none, else the new one
    host.innerHTML = '<form class="mk-form mk-elsewhere mk-page">' +
      '<label><span>名稱</span><input name="name" maxlength="80" required autocomplete="off" value="' + esc(p.name) + '"></label>' +
      '<label><span>網址</span><span class="mk-slug"><span>/' + kind + '/</span><input name="slug" maxlength="80" autocomplete="off" autocapitalize="off" spellcheck="false" value="' + esc(p.slug || '') + '"></span></label>' +
      '<p class="mk-faint">更改名稱不會改變網址。網址留空會按名稱產生。更改網址後，舊網址仍然有效。每本書仍會顯示書目原本記錄的' + words.recorded +
      (p.names.length > 1 ? '（' + esc(p.names.slice(0, 6).join('、')) + (p.names.length > 6 ? '…' : '') + '）' : '') + '。</p>' +
      '<div class="mk-logo"><span>' + words.picture + '</span><div><span class="mk-logo-now"></span>' +
      '<button class="btn" type="button" data-pick>選擇圖片</button> <button class="linkish" type="button" data-drop>移除</button>' +
      '<input type="file" accept="image/*" hidden></div></div>' +
      '<label><span>簡介</span><textarea name="description" rows="6" maxlength="1000">' + esc(p.description) + '</textarea></label>' +
      '<fieldset class="mk-contacts"><legend>聯絡方法</legend><p class="mk-faint">全部可留空。填寫了的會以圖示公開顯示在頁面上。</p>' +
      Object.keys(CONTACTS).map(function (k) {
        var c = CONTACTS[k];
        // Not type=email or tel: a link is fine too, and the answer says what is wrong.
        return '<label><span>' + c.label + '</span><input name="contact_' + k + '" maxlength="1000" autocomplete="off" autocapitalize="off" spellcheck="false"' +
          (c.mode ? ' inputmode="' + c.mode + '"' : '') + ' placeholder="' + c.hint + '" value="' + esc((p.contacts || {})[k] || '') + '"></label>';
      }).join('') + '</fieldset>' +
      '<div class="mk-actions"><button class="btn primary" type="submit">儲存</button>' +
      '<button class="btn ghost" type="button" data-cancel>取消</button> <span class="mk-faint" role="status"></span></div></form>';
    var form = host.firstChild;
    var file = form.querySelector('input[type=file]');
    var submit = form.querySelector('[type=submit]');
    function showLogo() {
      var src = logo ? 'data:image/jpeg;base64,' + logo : logo === undefined && p.logo ? api + p.logo : '';
      form.querySelector('.mk-logo-now').innerHTML = src ? '<img class="scope-logo' + (photo ? ' scope-photo' : '') + '" src="' + esc(src) + '" alt="現時的' + words.picture + '">' : '';
      form.querySelector('[data-drop]').hidden = !src;
    }
    showLogo();
    form.querySelector('[data-pick]').addEventListener('click', function () { file.click(); });
    form.querySelector('[data-drop]').addEventListener('click', function () { logo = ''; showLogo(); });
    file.addEventListener('change', function () {
      if (file.files[0]) smallJpeg(file.files[0], 400, !photo).then(function (image) { logo = image; showLogo(); }, function (err) { handle(err, form); });
      file.value = '';
    });
    form.querySelector('[data-cancel]').addEventListener('click', function () { done(p); });
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (submit.disabled) return;
      submit.disabled = true;
      form.querySelector('[role=status]').textContent = '儲存中…';
      // Only what was changed: another admin may have saved the rest since.
      var change = about(kind, p[kind], { contacts: {} });
      ['name', 'slug', 'description'].forEach(function (k) {
        if (form.elements[k].value !== form.elements[k].defaultValue) change[k] = form.elements[k].value;
      });
      Object.keys(CONTACTS).forEach(function (k) {
        var box = form.elements['contact_' + k];
        if (box.value !== box.defaultValue) change.contacts[k] = box.value;
      });
      if (logo !== undefined) change.logo = logo;
      call('PATCH', '/api/' + kind, change).then(function (now) {
        // The page itself is drawn by the Worker.
        if (now.href === p.href) location.reload();
        else location.replace(now.href);
      }, function (err) {
        submit.disabled = false;
        form.querySelector('[role=status]').textContent = '';
        handle(err, form);
      });
    });
  }

  /** One more book on this page. */
  function addToPage(host, kind, p, done) {
    host.innerHTML = '<div class="mk-elsewhere mk-panel"><h2>新增書目</h2><div></div><button class="linkish" type="button">取消</button></div>';
    var given = {};
    given[kind === 'author' ? 'authors' : 'publisher'] = p[kind];
    addForm(host.querySelector('.mk-panel > div'), given);
    host.querySelector('.mk-panel > button').addEventListener('click', function () { done(p); });
    host.querySelector('[name=title]').focus();
  }

  /* A list of books: pasted or from a file, checked against the catalogue
     line by line, and only then added. site/book-list.js reads it. */
  var LIST_CHUNK = 25; // workers/search/books.js LIST_ROWS
  var LIST_MOST = 2000; // LIST_BOOKS_DAILY, and MEMBER_BOOKS_DAILY in lists.js

  function addList(host, kind, p, done) {
    listEntry(host, {
      intro: '<h2>上載書單</h2>' + LIST_HOW +
        '<p class="mk-faint">必須有「書名」，其他可選：副題、作者、譯者／編者、出版年份、ISBN、ISSN、叢書、語言、簡介。多位作者以逗號分隔。所有書都會加到「' + esc(p.publisher) + '」。</p>' +
        '<p class="mk-faint">目錄已有的書不會重複加入，但會補上所欠的簡介、譯者和編者。已有的資料不會改動。</p>',
      columns: ['書名', '作者', '出版年份', 'ISBN'],
      send: function (books, save, list) { return call('POST', '/api/publisher/books', { publisher: p.publisher, list: list, save: save, books: books }); },
      cancel: function () { done(p); },
      done: function () { location.reload(); }
    });
  }

  var LIST_HOW = '<p>從 Excel 或 Google 試算表複製，貼在下面，或選擇 Excel（.xlsx）、OpenDocument（.ods）或 CSV 檔案。最上面要有一行欄名。</p>';

  /* A list to paste or pick, then reviewList() of it. `to` is whose list it is:
     { intro, extra, columns, send(books, save, list), own(), file(name, text), cancel, done }. */
  function listEntry(host, to) {
    host.innerHTML = '<form class="mk-elsewhere mk-panel">' + to.intro +
      '<textarea name="text" rows="8" aria-label="書單" placeholder="' + esc(to.columns.join('\t')) + '"></textarea><div data-sheets></div>' + (to.extra || '') +
      '<div class="mk-actions"><button class="btn primary" type="submit">檢查書單</button>' +
      '<button class="btn" type="button" data-pick>選擇檔案</button>' +
      (to.cancel ? '<button class="btn ghost" type="button" data-cancel>取消</button>' : '') +
      '<input type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,.ods,application/vnd.oasis.opendocument.spreadsheet,.csv,.tsv,.txt,text/csv,text/plain' + (to.file ? ',.json,application/json' : '') + '" hidden></div></form>';
    var form = host.firstChild;
    var file = form.querySelector('input[type=file]');
    if (to.cancel) form.querySelector('[data-cancel]').addEventListener('click', to.cancel);
    form.querySelector('[data-pick]').addEventListener('click', function () { file.click(); });
    file.addEventListener('change', function () {
      var picked = file.files[0];
      if (!picked) return;
      form.querySelector('[data-sheets]').innerHTML = '';
      if (/\.(xlsx|ods)$/i.test(picked.name)) {
        picked.arrayBuffer().then(Xlsx.read).then(function (sheets) { pickSheet(form, sheets); }, function () {
          throw new Error('讀不到這個檔案，可能設有密碼。請先另存為 CSV，或直接複製儲存格貼在這裏。');
        }).catch(function (err) { handle(err, form); });
      } else if (/\.(xls|xlsb|numbers)$/i.test(picked.name)) {
        handle(new Error('請先在試算表軟件把檔案另存為 .xlsx 或 CSV，或直接複製儲存格貼在這裏。'), form);
      } else {
        picked.arrayBuffer().then(function (b) {
          var text = BookList.decode(b);
          if (!to.file || !to.file(picked.name, text, form)) form.text.value = text;
        }).catch(function (err) { handle(err, form); });
      }
      file.value = '';
    });
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var list = BookList.parse(form.text.value);
      var wrong = list.error === 'empty' ? '書單是空的。'
        : list.error ? '找不到「書名」這一欄。請在書單最上面加一行欄名。'
        : list.books.length > LIST_MOST ? '每次最多 ' + LIST_MOST.toLocaleString('en-US') + ' 本，請分開上載。' : '';
      if (wrong) { handle(new Error(wrong), form); return; }
      form.hidden = true;
      var review = document.createElement('div');
      review.className = 'mk-elsewhere mk-panel';
      form.after(review);
      reviewList(review, to, list, function () { review.remove(); form.hidden = false; }, form);
    });
  }

  /* Puts a sheet of an Excel file in the box, as if pasted: the first that
     lists books, with a choice where several do. */
  function pickSheet(form, sheets) {
    var lists = sheets.map(function (s) {
      var text = Xlsx.toText(s.lines);
      var books = BookList.parse(text).books;
      return { name: s.name, text: text, n: books.length, hidden: books.filter(function (b) { return s.hidden.indexOf(b.line) !== -1; }).length };
    }).filter(function (s) { return s.n; });
    if (!lists.length) throw new Error('檔案裏找不到有「書名」這一欄的工作表。請在書單最上面加一行欄名。');
    var box = form.querySelector('[data-sheets]');
    box.innerHTML = (lists.length > 1 ? '<label class="mk-which"><span>工作表</span> <select>' + lists.map(function (s, i) {
      return '<option value="' + i + '">' + esc(s.name) + '（' + s.n.toLocaleString('en-US') + ' 本）</option>';
    }).join('') + '</select></label>' : '') + '<p class="mk-faint" role="status"></p>';
    function show(s) {
      form.text.value = s.text;
      box.lastChild.textContent = '讀到 ' + s.n.toLocaleString('en-US') + ' 本' + (s.hidden ? '，包括試算表裏隱藏了的 ' + s.hidden.toLocaleString('en-US') + ' 本' : '') + '。';
    }
    var select = box.querySelector('select');
    if (select) select.addEventListener('change', function () { show(lists[select.value]); });
    show(lists[0]);
  }

  /* What became of each line: `state` as the API says it (workers/search/books.js
     addList, lists.js addMemberList), and for a line already sent, `sent`. */
  function reviewList(box, to, list, back, form) {
    var own = !!(to.own && to.own());
    var rows = list.books.map(function (book) {
      var row = { book: book };
      if (BookList.isbnLost(book.isbn)) {
        row.state = 'error';
        row.error = '試算表把 ISBN 顯示成 ' + book.isbn + '，失去了後面的數字。請把該欄設為「文字」或「數字」格式再試。';
      }
      return row;
    });
    var listId = '';
    var waits = false; // for the shop to approve
    var added = 0;
    var filled = 0;
    var submitted = 0;
    var shelved = 0;
    var full = false;
    var covered = 0;
    var useCovers = true; // those the list has
    var trouble = '';

    /* The rows a chunk at a time, `save` or only look. Stops at a failure,
       with what was done before it kept. */
    function send(some, save, saying) {
      var at = 0;
      function next() {
        var chunk = some.slice(at, at + LIST_CHUNK);
        if (!chunk.length) return Promise.resolve();
        box.innerHTML = '<p role="status">' + saying + ' ' + at + ' / ' + some.length + '</p><progress max="' + some.length + '" value="' + at + '"></progress>';
        return to.send(chunk.map(function (r) {
          return Object.assign({}, r.book, r.sure ? { new: true } : r.same ? { same: r.same } : {}, { picture: useCovers && !!r.book.picture });
        }), save, listId).then(function (d) {
          listId = d.list;
          waits = d.status ? d.status === 'open' : waits;
          shelved += d.shelved || 0;
          full = full || !!d.full;
          d.results.forEach(function (result, i) {
            var row = chunk[i];
            row.state = result.state;
            row.error = result.error;
            row.match = result.book ? [result.book] : result.similar;
            row.guess = !!result.guess;
            row.fills = result.fills;
            row.repeats = result.repeats === undefined ? 0 : chunk[result.repeats].book.line;
            row.id = result.id;
            row.waitingCover = result.cover;
            row.sent = save && lineSettled(result);
            if (row.state === 'added') added++;
            if (row.state === 'filled') filled++;
            if (result.sent) submitted++;
          });
          at += chunk.length;
          return next();
        });
      }
      return next().then(function () { if (shelved && window.Analytics) Analytics.step('book_shelved'); });
    }

    /* The book's page, or the waiting book, that a line's photo goes to. Only
       where there is no cover. */
    function coverTo(r) {
      if (!to.own || !r.book.picture || r.coverDone) return '';
      if (r.waitingCover) return '/api/lists/covers/' + encodeURIComponent(r.waitingCover);
      var id = r.state === 'added' ? r.id : '';
      if (r.match && !r.sure && (r.state === 'have' || (r.state === 'similar' && r.same))) {
        var book = r.match.filter(function (b) { return r.state === 'have' || b.id === r.same; })[0];
        if (book && !book.cover) id = book.id;
      }
      return id ? '/api/books/' + encodeURIComponent(id) + '/cover' : '';
    }

    /* Three at a time. A photo that is gone, or a book that got a cover
       meanwhile, is passed over; anything else stops it, with the rest to do. */
    function sendCovers() {
      var todo = useCovers ? rows.filter(coverTo) : [];
      var at = 0;
      var over = 0;
      trouble = '';
      if (!todo.length) return Promise.resolve();
      box.innerHTML = '<p role="status"></p><progress max="' + todo.length + '" value="0"></progress>';
      function count() {
        box.querySelector('[role=status]').textContent = '加入封面… ' + over + ' / ' + todo.length;
        box.querySelector('progress').value = over;
      }
      count();
      function next() {
        var row = todo[at++];
        if (!row || trouble) return Promise.resolve();
        return call('POST', '/api/lists/picture', { url: row.book.picture }).then(function (d) { return photoCover(d.image); }).then(function (jpegs) {
          return putCover(coverTo(row), Object.assign({ list: true }, jpegs), true);
        }).then(function () { row.coverDone = true; covered++; }, function (err) {
          if ([400, 404, 409, 413].indexOf(err.status) !== -1) row.coverDone = true;
          else trouble = err.status === 429 || err.status === 403 ? bookError(err.message) : '有些封面未能加入，請檢查網絡再試。';
        }).then(function () { over++; count(); return next(); });
      }
      return Promise.all([next(), next(), next()]);
    }

    var of = function (state) { return rows.filter(function (r) { return r.state === state; }); };
    var fresh = function () { return rows.filter(function (r) { return r.state === 'new' || (r.sure && (r.state === 'similar' || r.state === 'have')); }); };
    // Those it has with less said about them, to fill in.
    var lacking = function () { return rows.filter(function (r) { return r.state === 'have' && r.fills && !r.sure; }); };
    // Those the catalogue has, to put on the member's shelf.
    var held = function () { return own ? rows.filter(function (r) { return !r.sent && !r.sure && r.book.own !== false && (r.state === 'have' || (r.state === 'similar' && r.same)); }) : []; };

    // Those the list says are not theirs, or not any more.
    var apart = function () { return own ? rows.filter(function (r) { return r.book.own === false; }) : []; };

    function line(r, more) {
      var b = r.book;
      // Written in by the API when the line has only one of the two.
      var made = to.own && r.state === 'new';
      return '<li><strong>' + esc(b.title || '（沒有書名）') + '</strong>' + (b.subtitle ? ' ' + esc(b.subtitle) : '') +
        ' <span class="mk-faint">第 ' + b.line + ' 行' + [b.authors || (made && '佚名'), b.contributors, to.own && (b.publisher || (made && '不詳')), b.year, b.isbn, b.issn].filter(Boolean).map(function (x) { return ' · ' + esc(x); }).join('') + '</span>' + (more || '') + '</li>';
    }
    function section(title, some, more, open) {
      return some.length ? '<details' + (open ? ' open' : '') + '><summary>' + title + '（' + some.length + '）</summary><ul class="mk-list">' + some.map(function (r) { return line(r, more && more(r)); }).join('') + '</ul></details>' : '';
    }
    function sureBox(r, label) {
      return '<label class="mk-switch"><input type="checkbox" data-sure="' + rows.indexOf(r) + '"' + (r.sure ? ' checked' : '') + '> ' + label + '</label>';
    }
    /* Which of them it is matters only for the shelf. */
    function answer(r) {
      if (!own || r.book.own === false || !r.match || !r.match.length) return sureBox(r, '不是同一本，照樣加入');
      return '<label class="mk-which"><span class="sr-only">是哪一本</span><select data-which="' + rows.indexOf(r) + '"><option value="">未決定，暫不加入</option>' +
        r.match.map(function (b, i) {
          return '<option value="' + i + '"' + (r.same === b.id ? ' selected' : '') + '>就是' + (r.match.length > 1 ? '第 ' + (i + 1) + ' 本' : '這本') + '</option>';
        }).join('') + '<option value="new"' + (r.sure ? ' selected' : '') + '>都不是，加入新書</option></select></label>';
    }

    // Whether there is a photo that could go anywhere, used or not.
    function pictured() {
      return !!to.own && rows.some(function (r) {
        return r.book.picture && !r.coverDone && (/^(new|similar|added)$/.test(r.state) || r.waitingCover || (r.state === 'have' && !(r.match[0] && r.match[0].cover)));
      });
    }

    function draw(err) {
      var said = [added && '已加入 ' + added + ' 本', filled && '已補充 ' + filled + ' 本', submitted && '已提交 ' + submitted + ' 本，等待批核', shelved && '已把 ' + shelved + ' 本放上書架', covered && '已送出 ' + covered + ' 個封面'].filter(Boolean);
      box.innerHTML = '<h2>' + (said.join('，') || '檢查結果') + '</h2>' +
        (submitted ? '<p>批核後，這些書才會出現在目錄' + (own ? '和你的書架' : '') + '。有結果時，你的頭像會有提示。</p>' : '') +
        (full ? '<p class="mk-wrong">書架最多放 3,000 本，其餘的沒有放上。</p>' : '') +
        (list.app === 'bookbuddy' ? '<p class="mk-faint">這是 BookBuddy 匯出的書單。你的備註、分類，以及購買日期、地點和價錢都不會上載。</p>' : '') +
        (apart().length ? '<p class="mk-faint">其中 ' + apart().length + ' 本在願望清單或已經不在你手上，不會放上書架。</p>' : '') +
        (list.ignored.length ? '<p class="mk-faint">不會使用這些欄：' + esc(list.ignored.join('、')) + '。</p>' : '') +
        section('可能已有，請核對', of('similar'), function (r) {
          return (r.match && r.match.length ? '<div class="mk-faint">目錄裡的：</div>' + similarHtml(r.match) : '') +
            (r.repeats ? '<div class="mk-faint">與第 ' + r.repeats + ' 行很相似。</div>' : '') + answer(r);
        }, true) +
        section('有問題，不會加入', of('error'), function (r) { return '<div class="mk-wrong">' + esc(bookError(r.error)) + '</div>'; }, !said.length) +
        section('可以加入', of('new'), null, false) +
        section('目錄已有，可以補充資料', of('have').filter(function (r) { return r.fills; }), function (r) {
          return '<div class="mk-faint">補上：' + esc([r.fills.description && '簡介'].concat(r.fills.contributors).filter(Boolean).join('、')) + '</div>' +
            similarHtml(r.match) + (r.guess ? sureBox(r, '不是同一本，加入新書') : '');
        }, !said.length) +
        section('目錄已有，不會重複加入', of('have').filter(function (r) { return !r.fills; }), function (r) { return similarHtml(r.match) + (r.guess && !r.sent ? sureBox(r, '不是同一本，加入新書') : ''); }, false) +
        section('已在等待批核，不會重複提交', of('waiting').filter(function (r) { return !r.sent; }), null, false) +
        (pictured() ? '<label class="mk-switch"><input type="checkbox" data-covers' + (useCovers ? ' checked' : '') + '> <span>用我在 BookBuddy 的封面照片，補上沒有封面的書<span data-count></span></span></label><p class="mk-faint">封面會公開，不會顯示是誰加的。已有封面的書不會改動。</p>' : '') +
        (trouble ? '<p class="mk-wrong" role="alert">' + esc(trouble) + '</p>' : '') +
        (waits && !submitted ? '<p class="mk-faint" data-waits>這些新書要由義守書店批核後才會加入目錄。</p>' : '') +
        '<div class="mk-actions"><button class="btn primary" type="button" data-add></button>' +
        (said.length ? '<button class="btn" type="button" data-done>完成</button>'
          : '<button class="btn" type="button" data-back>返回修改</button>' + (to.cancel ? '<button class="btn ghost" type="button" data-cancel>取消</button>' : '')) + '</div>';
      drawCovers(box);
      var add = box.querySelector('[data-add]');
      function count() {
        var n = fresh().length;
        var m = held().length;
        var k = lacking().length;
        // Of books to add now, and of those there already.
        var c = rows.filter(function (r) { return coverTo(r) || (to.own && r.book.picture && !r.coverDone && fresh().indexOf(r) !== -1); }).length;
        var counted = box.querySelector('[data-count]');
        if (counted) counted.textContent = c ? '（' + c + ' 個）' : '';
        if (!useCovers) c = 0;
        add.hidden = !n && !m && !k && !c;
        add.textContent = [n && (waits ? '提交 ' : '加入 ') + n + ' 本', m && '把' + (n ? '另外 ' : ' ') + m + ' 本放上書架', k && '補充 ' + k + ' 本', c && !n && !m && !k && '加 ' + c + ' 個封面'].filter(Boolean).join('，');
      }
      count();
      var use = box.querySelector('[data-covers]');
      if (use) use.addEventListener('change', function () { useCovers = use.checked; count(); });
      box.querySelectorAll('[data-sure]').forEach(function (c) {
        c.addEventListener('change', function () { rows[c.dataset.sure].sure = c.checked; count(); });
      });
      box.querySelectorAll('[data-which]').forEach(function (c) {
        c.addEventListener('change', function () {
          var r = rows[c.dataset.which];
          r.sure = c.value === 'new';
          r.same = c.value && !r.sure ? r.match[c.value].id : '';
          count();
        });
      });
      add.addEventListener('click', function () {
        var some = fresh().concat(held(), lacking());
        send(some, true, waits ? '提交中…' : '加入中…').then(sendCovers).then(function () { draw(); }, draw);
      });
      if (said.length) box.querySelector('[data-done]').addEventListener('click', to.done);
      else {
        box.querySelector('[data-back]').addEventListener('click', back);
        if (to.cancel) box.querySelector('[data-cancel]').addEventListener('click', to.cancel);
      }
      if (err) handle(err, box);
    }

    send(rows.filter(function (r) { return !r.state; }), false, '檢查中…').then(function () { draw(); }, function (err) { back(); handle(err, form); });
  }

  /* A photo from BookBuddy, in base64, as coverJpegs(). The app has most of each
     filled by the book, so a shape much smaller is a picture on the cover. Where
     the edges are not clear the photo is used as it is. */
  function photoCover(base64) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(Object.assign(new Error('not a picture'), { status: 400 })); };
      img.src = 'data:image/jpeg;base64,' + base64;
    }).then(function (img) {
      var p = pixelsOf(img);
      var found = CoverCrop.find(p.data, p.width, p.height);
      var clear = found && CoverCrop.fills(found, p.width, p.height, 0.6);
      try {
        return coverJpegs(p, clear ? CoverCrop.trimmed(found, 0.01) : wholeOf(p), clear);
      } catch (err) { throw Object.assign(err, { status: 400 }); }
    });
  }

  /* #/list, 批量新增 on 我的書架: a member's own list of books, or the file that
     匯出書架 saves. The API is workers/search/lists.js. */
  function renderList(box) {
    if (!signedIn()) { sessionStorage.setItem('market.after', '#/list'); location.hash = '#/signin'; return; }
    document.title = '批量新增 — 義守書店';
    function shelf() { location.hash = '#/shelf'; location.reload(); } // the shelf is read once a page
    box.innerHTML = window.BackLink('#/shelf', '返回我的書架') + '<h1>批量新增</h1><div></div><div id="mk-lists"></div>';
    listEntry(box.querySelector('h1 + div'), {
      intro: LIST_HOW +
        '<p class="mk-faint">每本書都要有書名，以及作者或出版社。沒有作者的會寫上「佚名」，沒有出版社的會寫上「不詳」。其他可選：副題、譯者／編者、出版年份、ISBN、ISSN、叢書、語言、簡介。多位作者以頓號或逗號分隔。每天最多 ' + LIST_MOST.toLocaleString('en-US') + ' 本。</p>' +
        '<p class="mk-faint">目錄已有的書不會重複加入。你的第一份書單要由義守書店批核，管理員會看到你的登入電郵；批准後，之後的書單會即時加入。</p>' +
        '<p class="mk-faint">用 BookBuddy 的話，直接選擇它匯出的 CSV 檔案就可以。願望清單和已經不在你手上的書不會放上書架，你的備註、購買日期和價錢也不會上載。你在 BookBuddy 拍的封面可以補上沒有封面的書。</p>' +
        '<p class="mk-faint">「匯出書架」存下的 JSON 檔案也可以在這裏選擇。</p>',
      extra: '<label class="mk-switch"><input type="checkbox" name="own" checked> 我有這些書，放上我的書架</label>',
      columns: ['書名', '作者', '出版社', '出版年份', 'ISBN'],
      own: function () { return box.querySelector('[name=own]').checked; },
      send: function (books, save, list) {
        return call('POST', '/api/lists', { list: list, save: save, own: box.querySelector('[name=own]').checked, books: books });
      },
      file: function (name, text, form) {
        if (!/\.json$/i.test(name)) return false;
        var owned = shelfFile(text);
        if (!owned) { handle(new Error('這不是「匯出書架」存下的檔案。'), form); return true; }
        shelfMerge(owned).then(function () {
          if (window.Analytics) Analytics.step('book_shelved');
          shelf();
        }, function (err) { handle(err, form); });
        return true;
      },
      done: shelf
    });
    renderMyLists(box.querySelector('#mk-lists'));
  }

  /** What saveShelf() wrote, as the API takes a shelf, or null. */
  function shelfFile(text) {
    var data;
    try { data = JSON.parse(text); } catch (e) { return null; }
    var owned = Array.isArray(data) ? data : data && data.owned;
    if (!Array.isArray(owned)) return null;
    var items = {};
    owned.forEach(function (entry) {
      var id = typeof entry === 'string' ? entry : entry && entry.id;
      if (id) items[id] = { p: typeof entry.price === 'number' ? entry.price : null, at: new Date().toISOString() };
    });
    return items;
  }

  function renderMyLists(host, data) {
    if (!data) {
      call('GET', '/api/me/lists').then(function (d) {
        renderMyLists(host, d);
        if (d.lists.some(function (l) { return l.news; })) call('POST', '/api/me/lists/seen').then(function () { checkNews(true); }, function () { /* shown again next time */ });
      }, function () { /* the form works without it */ });
      return;
    }
    host.innerHTML = !data.lists.length ? '' : '<h2 class="section-title">我上載的書單</h2><ul class="mk-list">' + data.lists.map(function (l) {
      var rest = l.n - l.added;
      return '<li>' + esc(when(l.created_at)) + ' · ' + l.n + ' 本 <span class="mk-tag">' + ({ open: '等待批核', approved: '已批准', refused: '未獲批准', hidden: '已移除' }[l.status]) + '</span>' +
        (l.status === 'approved' ? '<div class="mk-faint">已加入 ' + l.added + ' 本' + (l.left ? '，' + l.left + ' 本正在加入' : rest > 0 ? '，其餘 ' + rest + ' 本目錄已有' : '') + '。</div>' : '') +
        (l.note ? '<div class="mk-quote">' + esc(l.note) + '</div>' : '') +
        (l.status === 'open' ? '<div><button class="linkish" type="button" data-withdraw="' + esc(l.id) + '">撤回</button></div>' : '') + '</li>';
    }).join('') + '</ul>';
    host.querySelectorAll('[data-withdraw]').forEach(function (b) {
      b.addEventListener('click', function () {
        if (!confirm('撤回這份書單？')) return;
        busy(b, call('DELETE', '/api/me/lists/' + encodeURIComponent(b.dataset.withdraw))).then(function (d) { renderMyLists(host, d); }, function (err) { handle(err, host); });
      });
    });
  }

  /* For the shop's admins: members' lists that wait. */
  function renderLists(host) {
    call('GET', '/api/admin/lists').then(function (d) {
      host.innerHTML = !d.lists.length ? '<p class="mk-faint">沒有等待批核的書單。</p>' : '<ul class="mk-list">' + d.lists.map(function (l) {
        return '<li data-list="' + esc(l.id) + '" data-left="' + l.left + '"><strong>' + l.left + ' 本</strong>' + (l.own ? ' <span class="mk-tag">會放上書架</span>' : '') + (l.covers ? ' <span class="mk-tag">附 ' + l.covers + ' 個封面</span>' : '') +
          '<div>' + userLink({ uid: l.uid, username: l.username, name: l.name }) + ' · ' + esc(l.email) + (l.by_status === 'suspended' ? '（已停用）' : '') +
          ' <span class="mk-faint">' + esc(when(l.created_at)) + '</span></div>' +
          '<details><summary>查看書單</summary><div>載入中…</div></details>' +
          '<div class="mk-actions">' + (l.status === 'approved' ? '<button class="btn primary" type="button" data-to="approved">繼續加入</button>'
            : '<button class="btn primary" type="button" data-to="approved">批准</button><button class="btn ghost" type="button" data-to="refused">拒絕</button>') +
          ' <span class="mk-faint" role="status"></span></div></li>';
      }).join('') + '</ul>';
      host.querySelectorAll('details').forEach(function (el) {
        el.addEventListener('toggle', function () {
          if (!el.open || el.dataset.asked) return;
          el.dataset.asked = 1;
          call('GET', '/api/admin/lists/' + encodeURIComponent(el.closest('[data-list]').dataset.list)).then(function (d) {
            el.lastChild.innerHTML = '<ol class="mk-books">' + d.books.map(function (b) {
              return '<li>' + esc(b.title) + (b.subtitle ? ' ' + esc(b.subtitle) : '') + ' <span class="mk-faint">' + [b.authors, b.publisher, b.year, b.isbn].filter(Boolean).map(esc).join(' · ') + '</span></li>';
            }).join('') + '</ol>';
          }, function (err) { delete el.dataset.asked; el.open = false; handle(err, el.parentNode); });
        });
      });
      host.querySelectorAll('[data-to]').forEach(function (b) {
        b.addEventListener('click', function () {
          var li = b.closest('[data-list]');
          var path = '/api/admin/lists/' + encodeURIComponent(li.dataset.list);
          var status = li.querySelector('[role=status]');
          var buttons = li.querySelectorAll('[data-to]');
          var disable = function (on) { buttons.forEach(function (x) { x.disabled = on; }); };
          var finish = function () { renderLists(host); checkNews(true); };
          var fail = function (err) { disable(false); status.textContent = ''; handle(err, li); };
          if (b.dataset.to === 'refused') {
            var note = prompt('拒絕這份書單，所有書都不會加入。可以寫下原因給這位書友（可留空）：', '');
            if (note === null) return;
            disable(true);
            call('POST', path, { status: 'refused', note: note }).then(finish, fail);
            return;
          }
          if (!confirm('批准後，這些書會加入目錄，這位書友之後的書單也會即時加入，不用再批核。確定？')) return;
          var total = Number(li.dataset.left);
          disable(true);
          (function next(left) {
            status.textContent = '加入中… ' + (total - left) + ' / ' + total;
            // A few dozen books a request: workers/search/lists.js.
            return call('POST', path, { status: 'approved' }).then(function (d) { return d.left ? next(d.left) : finish(); });
          })(total).catch(fail);
        });
      });
    }, function (err) { handle(err, host); });
  }

  function pageLink(p) {
    return p.href ? '<a href="' + esc(p.href) + '">' + esc(p.name) + '</a>' : esc(p.name);
  }

  function renderMyPages(host, kind) {
    call('GET', '/api/me/' + kind + 's').then(function (d) {
      var pages = d[kind + 's'];
      host.innerHTML = !pages.length ? '' : '<h2 class="section-title">' + PAGES[kind].mine + '</h2><ul class="mk-list">' + pages.map(function (p) {
        return '<li>' + pageLink(p) + (p.status === 'open' ? ' <span class="mk-tag">等待批核</span>' : '') +
          '<div><button class="linkish" type="button" data-leave="' + esc(p[kind]) + '" data-open="' + (p.status === 'open' ? 1 : '') + '">' +
          (p.status === 'open' ? '撤回申請' : '不再管理') + '</button></div>' +
          (typeof p.shown === 'boolean' && p.href ? '<label class="mk-switch"><input type="checkbox" role="switch" data-shown="' + esc(p[kind]) + '"' + (p.shown ? ' checked' : '') + '>' +
            ' 公開我是這位作者（個人主頁和作者頁面會互相連結）</label>' : '') + '</li>';
      }).join('') + '</ul>';
      host.querySelectorAll('[data-shown]').forEach(function (b) {
        b.addEventListener('change', function () {
          b.disabled = true;
          call('PUT', '/api/me/authors', { author: b.dataset.shown, shown: b.checked }).catch(function (err) {
            b.checked = !b.checked;
            handle(err, host);
          }).then(function () { b.disabled = false; });
        });
      });
      host.querySelectorAll('[data-leave]').forEach(function (b) {
        b.addEventListener('click', function () {
          if (!confirm(b.dataset.open ? '撤回申請？' : '不再管理' + PAGES[kind].this + '的頁面？頁面內容會保留。想再管理須重新申請。')) return;
          busy(b, call('DELETE', '/api/' + kind + '/claim', about(kind, b.dataset.leave))).then(function () { renderMyPages(host, kind); }, function (err) { handle(err, host); });
        });
      });
    }, function () { /* the rest of the page does not need it */ });
  }

  /* For the shop's admins: who asks to run which publisher's or author's
     page, and who does. */
  function renderClaims(host, data) {
    if (!data) {
      call('GET', '/api/admin/claims').then(function (d) { renderClaims(host, d); }, function (err) { handle(err, host); });
      return;
    }
    function row(c) {
      var open = c.status === 'open';
      return '<li data-claim="' + esc(c.id) + '" data-page="' + esc(c.kind + ':' + c.page.name) + '"><strong>' + pageLink(c.page) + '</strong> <span class="mk-tag">' + PAGES[c.kind].by + '</span>' +
        (c.page.total ? ' <span class="mk-faint">' + Number(c.page.total).toLocaleString('en-US') + ' 筆書目</span>' : '') +
        '<div>' + userLink({ uid: c.uid, username: c.username, name: c.by_name }) + ' · ' + esc(c.email) +
        (c.by_status === 'suspended' ? '（已停用）' : '') + ' <span class="mk-faint">' + esc(when(c.created_at)) + '</span></div>' +
        '<div class="mk-quote">' + esc(c.note) + '</div><div class="mk-actions">' +
        (open ? '<button class="btn primary" type="button" data-to="approved">批准</button><button class="btn ghost" type="button" data-to="refused">拒絕</button>'
          : '<button class="btn" type="button" data-to="ended">取消管理權</button>') + '</div></li>';
    }
    var waiting = data.claims.filter(function (c) { return c.status === 'open'; });
    var running = data.claims.filter(function (c) { return c.status === 'approved'; });
    host.innerHTML = (waiting.length ? '<ul class="mk-list">' + waiting.map(row).join('') + '</ul>' : '<p class="mk-faint">沒有等待批核的申請。</p>') +
      (running.length ? '<details><summary>現時的頁面管理員（' + running.length + '）</summary><ul class="mk-list">' + running.map(row).join('') + '</ul></details>' : '');
    host.querySelectorAll('[data-to]').forEach(function (b) {
      b.addEventListener('click', function () {
        var to = b.dataset.to;
        var li = b.closest('[data-claim]');
        var words = PAGES[li.dataset.page.split(':')[0]];
        if (!confirm({ approved: '批准後，這位書友會成為' + words.this + (words === PAGES.author ? '唯一的' : '的其中一位') + '頁面管理員，可以更改此頁的名稱、網址、聯絡方法、' + words.picture + '和簡介，並新增和更正此頁的書目' + (words === PAGES.author ? '（包括同名作者的書）' : '') + '。' +
          (words === PAGES.author && waiting.filter(function (c) { return c.kind + ':' + c.page.name === li.dataset.page; }).length > 1 ? '其他人對' + words.this + '的申請會同時被拒絕。' : '') + '確定？', refused: '拒絕這項申請？', ended: '取消這位書友的管理權？頁面內容會保留。' }[to])) return;
        b.disabled = true;
        call('POST', '/api/admin/claims/' + encodeURIComponent(li.dataset.claim), { status: to })
          .then(function (d) { renderClaims(host, d); checkNews(true); }, function (err) { b.disabled = false; handle(err, li); });
      });
    });
  }

  var COLUMN = { title: '書名', subtitle: '副題', parallel_title: '並列書名', authors: '作者', publisher: '出版社', year: '年份', isbn: 'ISBN', issn: 'ISSN', series: '叢書', language: '語言' };

  function renderAdmin(host) {
    call('GET', '/api/admin/recent').then(function (d) {
      host.innerHTML = '<ul class="mk-list">' + d.recent.map(function (r) {
        var after = {};
        try { after = JSON.parse(r.after || '{}') || {}; } catch (e) { /* ignore */ }
        var target = String(r.target || '');
        var kind = target.split(':')[0];
        var id = target.slice(kind.length + 1);
        var before = {};
        try { before = JSON.parse(r.before || '{}') || {}; } catch (e) { /* ignore */ }
        var label = r.action === 'book.list' ? '上載書單：' + (after.publisher ? after.publisher + '，' : '') + r.n + ' 本'
          : r.action === 'book.fill' ? '補充書目資料：' + after.publisher + '，' + after.n + ' 本'
          : r.action === 'book.correct' ? '更正《' + after.of + '》：' + Object.keys(before).map(function (k) {
            return (COLUMN[k] || k) + '「' + (before[k] === null ? '' : before[k]) + '」改為「' + (after[k] === null ? '' : after[k]) + '」';
          }).join('，')
          : r.action === 'book.add' ? '新增書目：' + (after.title || id)
          : r.action === 'copy.add' ? '放售：' + (after.book_id || '')
          : r.action === 'cover.add' ? '加封面：《' + after.of + '》'
          : r.action === 'cover.list' ? '隨書單加封面：' + (r.n > 1 ? r.n + ' 個，最後是' : '') + '《' + after.of + '》'
          : r.action === 'cover.page' ? '上載封面：' + (r.n > 1 ? r.n + ' 個，最後是' : '') + '《' + after.of + '》'
          : r.action === 'user.avatar' ? (after.avatar ? '更換頭像' : '移除頭像')
          : r.action === 'publisher.update' ? '更新出版社頁面：' + (after.name || id)
          : r.action === 'author.update' ? '更新作者頁面：' + (after.name || id)
          : r.action === 'user.username' ? '更改用戶名：@' + (after.username || '') : '更新資料';
        var hideKind = /^(book\.correct|book\.fill|cover\..*)$/.test(r.action) ? '' : /^(book|copy|list)$/.test(kind) ? kind : '';
        return '<li><span class="mk-faint">' + esc(when(r.at)) + '</span> ' +
          userLink({ uid: r.uid, username: r.username, name: r.name || r.uid }) + ' · ' + esc(label) +
          (hideKind ? ' <button class="linkish" data-hide="' + esc(hideKind) + '" data-id="' + esc(id) + '">' + (hideKind === 'list' ? '隱藏全部' : '隱藏') + '</button>' : '') +
          (r.action === 'book.correct' ? ' ' + bookLink(id, '查看') + ' <button class="linkish" data-undo="' + esc(id) + '">還原</button>' : '') +
          (r.action === 'book.fill' ? ' <button class="linkish" data-unfill="' + esc(JSON.stringify(after.books.map(function (b) { return b[0]; }))) + '">還原</button><details><summary>查看</summary><ul>' +
            after.books.map(function (b) { return '<li>' + bookLink(b[0], b[1]) + '</li>'; }).join('') + '</ul></details>' : '') +
          (/^cover\./.test(r.action) ? ' ' + bookLink(id, '查看') + (!r.there ? ' <span class="mk-faint">已移除或更換</span>' : ' <button class="linkish" data-uncover="' + esc(after.cover) + '">移除' + (r.n > 1 ? '最後這個' : '') + '</button>' + coverThumb(after.cover)) : '') +
          ' <button class="linkish" data-hide="user" data-id="' + esc(r.uid) + '">停用帳戶</button></li>';
      }).join('') + '</ul>';
      host.querySelectorAll('[data-undo]').forEach(function (b) {
        b.addEventListener('click', function () {
          if (!confirm('還原這本書所有更正，回復到原本的書目資料？')) return;
          busy(b, call('POST', '/api/admin/uncorrect', { id: b.dataset.undo })).then(function () {
            b.replaceWith(document.createTextNode('已還原'));
          }, function (err) { handle(/no correction/.test(err.message) ? new Error('這本書的更正已經還原。') : err, host); });
        });
      });
      host.querySelectorAll('[data-unfill]').forEach(function (b) {
        b.addEventListener('click', function () {
          var ids = JSON.parse(b.dataset.unfill);
          if (!confirm('還原這 ' + ids.length + ' 本書的所有更正和補充，回復到原本的書目資料？')) return;
          b.disabled = true;
          ids.reduce(function (before, id) {
            return before.then(function () { return call('POST', '/api/admin/uncorrect', { id: id }); })
              .catch(function (err) { if (!/no correction/.test(err.message)) throw err; });
          }, Promise.resolve()).then(function () {
            b.replaceWith(document.createTextNode('已還原'));
          }, function (err) { b.disabled = false; handle(err, host); });
        });
      });
      host.querySelectorAll('[data-uncover]').forEach(function (b) {
        b.addEventListener('click', function () {
          if (!confirm('移除這個封面？')) return;
          busy(b, removeCover(b.dataset.uncover)).then(function () { b.replaceWith(document.createTextNode('已移除')); }, function (err) { handle(err, host); });
        });
      });
      host.querySelectorAll('[data-hide]').forEach(function (b) {
        b.addEventListener('click', function () {
          if (!confirm('確定？')) return;
          busy(b, call('POST', '/api/admin/hide', { kind: b.dataset.hide, id: b.dataset.id })).then(function () {
            b.replaceWith(document.createTextNode('已處理'));
          }, function (err) { handle(err, host); });
        });
      });
    }, function (err) { handle(err, host); });
  }

  /* What Jimbocho owes: transfer it in Airwallex (or the bank), then record
     it here with the reference. */
  /* Each member can invite one friend; admins any number. */
  function renderInvites(host, data) {
    if (!data) {
      call('GET', '/api/me/invites').then(function (d) { renderInvites(host, d); }, function (err) { handle(err, host); });
      return;
    }
    var base = location.origin + '/#/invite/';
    var unlimited = data.left === null;
    host.innerHTML =
      '<p class="mk-faint">義守書店只限受邀加入。' + (unlimited ? '你是管理員，邀請沒有上限。' : '你還可以邀請 ' + data.left + ' 位朋友。') + '</p>' +
      (data.invites.length ? '<ul class="mk-list">' + data.invites.map(function (i) {
        return '<li>' + (i.used_uid
          ? '已加入：' + userLink({ uid: i.used_uid, username: i.used_username, name: i.used_name })
          : '<div class="mk-invite"><input class="mk-invite-link" readonly value="' + esc(base + i.code) + '"><span>' +
            '<button class="linkish" type="button" data-copy="' + esc(base + i.code) + '">複製</button> · ' +
            '<button class="linkish mk-quiet" type="button" data-drop="' + esc(i.code) + '">取消</button></span></div>') +
          ' <span class="mk-faint">' + esc(when(i.created_at)) + '</span></li>';
      }).join('') + '</ul>' : '') +
      (unlimited || data.left > 0 ? '<button class="btn" type="button" id="mk-invite-new">產生邀請連結</button>' : '');
    var add = host.querySelector('#mk-invite-new');
    if (add) add.addEventListener('click', function () {
      add.disabled = true;
      call('POST', '/api/me/invites').then(function (d) { renderInvites(host, d); }, function (err) { add.disabled = false; alert(err.message); });
    });
    copyButtons(host);
    host.querySelectorAll('[data-drop]').forEach(function (b) {
      b.addEventListener('click', function () {
        busy(b, call('DELETE', '/api/me/invites/' + encodeURIComponent(b.dataset.drop))).then(function (d) { renderInvites(host, d); },
          function (err) { alert(err.message); });
      });
    });
  }

  function copyButtons(host) {
    host.querySelectorAll('[data-copy]').forEach(function (b) {
      b.addEventListener('click', function () {
        var done = function () { b.textContent = '已複製'; };
        if (navigator.clipboard) navigator.clipboard.writeText(b.dataset.copy).then(done, function () {});
        else { b.closest('.mk-invite').querySelector('input').select(); document.execCommand('copy'); done(); }
      });
    });
  }

  /* --------------------------------------------------------- AI assistants */

  /* The address a member gives to Claude, ChatGPT and so on, and the ones that
     have it already. docs/ai-connector.md */
  function renderConnections(host, data) {
    if (!data) {
      call('GET', '/api/me/connections').then(function (d) { renderConnections(host, d); }, function (err) { handle(err, host); });
      return;
    }
    host.innerHTML =
      '<p>在 Claude、ChatGPT 等 AI 助手新增自訂連接器（custom connector），貼上這個網址，就可以叫它找書和整理你的書架。你允許的話，它也可以把目錄沒有的書加進去。</p>' +
      '<div class="mk-invite"><input class="mk-invite-link" readonly aria-label="連接器網址" value="' + esc(data.address) + '"><span>' +
      '<button class="linkish" type="button" data-copy="' + esc(data.address) + '">複製</button></span></div>' +
      (data.connections.length ? '<ul class="mk-list">' + data.connections.map(function (c) {
        return '<li><strong>' + esc(c.name) + '</strong>' + (c.host && c.host !== c.name ? ' <span class="mk-faint">' + esc(c.host) + '</span>' : '') +
          ' <span class="mk-faint">' + esc(when(c.created_at)) + ' 連接' + (c.books ? '，可以新增書目' : '') + '</span> ' +
          '<button class="linkish mk-quiet" type="button" data-disconnect="' + esc(c.id) + '">移除</button></li>';
      }).join('') + '</ul>' : '');
    copyButtons(host);
    host.querySelectorAll('[data-disconnect]').forEach(function (b) {
      b.addEventListener('click', function () {
        busy(b, call('DELETE', '/api/me/connections/' + encodeURIComponent(b.dataset.disconnect))).then(function (d) { renderConnections(host, d); },
          function (err) { handle(err, host); });
      });
    });
  }

  /* #/connect?<what the app asked for>: whether to let an app into this
     account. The Worker checks all of it, again when the answer is sent. */
  function renderConnect(box) {
    // Never inside another site's page, which could lay its own over 允許.
    if (window.top !== window) { box.innerHTML = ''; return; }
    if (!signedIn()) { sessionStorage.setItem('market.after', location.hash); location.hash = '#/signin'; return; }
    var query = {};
    new URLSearchParams(location.hash.split('?').slice(1).join('?')).forEach(function (v, k) { query[k] = v; });
    Promise.all([loadMe(true), call('POST', '/api/connect/app', { query: query })]).then(function (r) {
      var app = r[1].app;
      box.innerHTML =
        '<h1>讓「' + esc(app.name) + '」使用你的帳戶？</h1>' +
        '<p>你現在以 <strong>' + esc(r[0].name) + '</strong> 登入。</p>' +
        '<p>它可以：</p><ul><li>搜尋書目和放售中的書</li><li>查看你的書架，包括不公開的</li><li>在你的書架加入或移除書</li></ul>' +
        '<label class="mk-switch"><input type="checkbox" name="books"> 也讓它新增書目</label>' +
        '<p class="mk-faint">它可以用你的名義，把目錄沒有的書逐本或整份書單加進去，規則和「批量新增」一樣：你的第一份書單要由義守書店批核，管理員會看到你的登入電郵；批准後，之後的會即時公開。</p>' +
        '<p>它不可以買賣或付款，也看不到你的電郵、手機號碼、收款資料和訂單。</p>' +
        '<p>' + (app.goes
          ? '允許後會前往 <strong>' + esc(app.goes) + '</strong>。'
          : '允許後會返回你這部裝置上的程式。') + '名稱由對方自行填寫，我們沒有核實。如果不是你自己開始連接的，請拒絕。</p>' +
        '<div class="mk-actions"><button class="btn primary" type="button" data-allow="1">允許</button>' +
        '<button class="btn" type="button" data-allow="">拒絕</button></div>' +
        '<p class="mk-faint">你可以隨時在「我的帳戶」移除。</p>';
      var buttons = box.querySelectorAll('[data-allow]');
      buttons.forEach(function (b) {
        b.addEventListener('click', function () {
          var allow = !!b.dataset.allow;
          busy(buttons, call('POST', '/api/connect', { query: query, allow: allow, books: allow && box.querySelector('[name=books]').checked })).then(function (d) {
            // An app outside the browser takes the answer and leaves this page as it is.
            box.innerHTML = '<h1>' + (allow ? '已允許' : '已拒絕') + '</h1><p>正在返回「' + esc(app.name) + '」。如果沒有反應，請自行返回。</p>' +
              '<p><a href="#/me">前往我的帳戶</a></p>';
            location.href = d.redirect;
          }, function (err) { handle(err, box); });
        });
      });
    }).catch(function (err) { handle(err, box); });
  }

  function renderPayouts(host) {
    call('GET', '/api/admin/payouts').then(function (d) {
      if (!d.payouts.length) { host.innerHTML = '<p class="mk-faint">沒有待處理的款項。</p>'; return; }
      host.innerHTML = '<ul class="mk-list">' + d.payouts.map(function (p) {
        var refund = p.status === 'refund_due';
        var head = refund ? '退款給買家 ' + esc(p.buyer_name) : '轉賬給賣家 ' + esc(p.seller_name);
        var amount = refund ? p.amount : p.payout;
        // Airwallex has the refund and has not finished: nothing to do by hand.
        var moving = refund && /^(RECEIVED|ACCEPTED|SETTLED)$/.test(p.refund_status);
        var where = refund
          ? '買家：' + esc(p.buyer_email || '') + (p.buyer_phone ? ' · ' + esc(p.buyer_phone) : '') + '（請聯絡買家取得 FPS）'
          : 'FPS ' + esc(p.seller_fps || '（未填）') + ' · ' + esc(p.seller_account_name || '');
        return '<li><strong>' + head + ' HK$' + esc(amount) + '</strong>' +
          (p.overdue ? ' <span class="mk-tag">寄出超過 14 天，買家未確認</span>' : '') +
          (moving ? ' <span class="mk-tag">Airwallex 退款處理中</span>' : '') +
          '<div class="mk-faint">' + bookLink(p.book_id || '', p.title) + ' · 付款 HK$' + esc(p.amount) +
          (p.fee ? '，平台費 HK$' + esc(p.fee) : '') + ' · ' + esc(when(p.paid_at)) + '</div>' +
          (moving ? '' : '<div class="mk-faint">' + where + '</div>') +
          (refund && !moving && p.refund_error ? '<div class="mk-faint">' + (p.refund_status === 'unknown'
            ? '未能確認 Airwallex 有沒有收到退款要求，再試不會重複退款：' : '自動退款失敗：') + esc(p.refund_error) + '</div>' : '') +
          (!refund && p.auto_error ? '<div class="mk-faint">自動轉賬失敗：' + esc(p.auto_error) + '</div>' : '') +
          '<a href="#/request/' + encodeURIComponent(p.request_id) + '">查看交易</a>' + (moving ? '</li>' : ' · ' +
          (refund ? (d.auto_refund ? '<button class="linkish" type="button" data-auto="' + esc(p.id) + '" data-refund="' + esc(amount) + '">以 Airwallex 退款</button> · ' : '')
            : d.auto && p.status === 'payout_due'
              ? '<button class="linkish" type="button" data-auto="' + esc(p.id) + '">以 Airwallex 轉賬</button> · '
              : '') +
          '<button class="linkish" type="button" data-settle="' + (refund ? 'refunded' : 'paid_out') + '" data-id="' + esc(p.id) + '">' +
          (refund ? '我已退款，標記完成' : '我已轉賬，標記完成') + '</button>' +
          (p.overdue ? ' · <button class="linkish" type="button" data-settle="refunded" data-id="' + esc(p.id) + '">我已退款，標記完成</button>' : '') +
          '</li>');
      }).join('') + '</ul>';
      host.querySelectorAll('[data-auto]').forEach(function (b) {
        b.addEventListener('click', function () {
          var back = b.dataset.refund;
          if (back && !confirm('退回 HK$' + back + ' 給買家？如果你已用其他方法退款，請按「取消」，再按「我已退款，標記完成」。')) return;
          b.disabled = true;
          b.textContent = back ? '退款中…' : '轉賬中…';
          call('POST', '/api/admin/payouts/' + encodeURIComponent(b.dataset.auto) + '/auto').then(function () {
            renderPayouts(host);
            checkNews(true);
          }, function (err) {
            alert((back ? '自動退款失敗：' : '自動轉賬失敗：') + err.message);
            renderPayouts(host);
            checkNews(true);
          });
        });
      });
      host.querySelectorAll('[data-settle]').forEach(function (b) {
        b.addEventListener('click', function () {
          // Says what it records, so it is not mistaken for a status label.
          var ref = prompt((b.dataset.settle === 'refunded' ? '確認你已把款項退回買家' : '確認你已把款項轉賬給賣家') +
            '。轉賬參考編號（可留空）：', '');
          if (ref === null) return;
          busy(b, call('POST', '/api/admin/payouts/' + encodeURIComponent(b.dataset.id), { done: b.dataset.settle, ref: ref })).then(function () {
            renderPayouts(host);
            checkNews(true);
          }, function (err) { handle(err, host); });
        });
      });
    }, function (err) { handle(err, host); });
  }

  /* The dot, while an order's status has changed and the member has not seen it
     since, on its own page or in the list: on 帳戶 in the menu and on the 交易 tab, with how many
     such orders there are, and in the list on the order itself. For an admin the
     number on 帳戶 also counts what came to 管理 since they last looked, as does
     that tab. The API keeps track (workers/search/news.js). */
  var NEWS_EVERY = 60000;
  var newsAsked = 0; // when
  var newsTurn = 0; // the latest question or answer; an older answer is dropped

  function showNews(orders, lists) {
    newsTurn++;
    showResults(lists);
    var admin = lists.admin || { open: 0, fresh: 0 };
    var n = orders + (lists.lists || 0) + (lists.pages || []).length + admin.fresh;
    var account = document.getElementById('account-link');
    var label = '帳戶' + (n ? '（' + n + ' 項更新）' : '');
    var few = n > 9 ? '9+' : String(n || '');
    if (n) account.dataset.news = few; // the style sheet draws it
    else delete account.dataset.news;
    account.setAttribute('aria-label', label);
    badge('trades-news', orders, '項有更新');
    badge('admin-news', admin.fresh, '項新增');
    badge('admin-count', admin.open, '項待處理');
  }

  function badge(id, n, what) {
    var at = document.getElementById(id);
    at.innerHTML = n ? (n > 9 ? '9+' : n) + '<span class="sr-only"> ' + what + '</span>' : '';
    at.hidden = !n;
  }

  /* An admin is looking at 管理 as it was at `until`: what is there is not new
     any more, and the grey count of what still waits takes the mint one's place. */
  function sawAdmin(until) {
    newsAsked = Date.now();
    var turn = ++newsTurn;
    call('POST', '/api/admin/seen', { until: until }).then(function (d) {
      if (turn === newsTurn && signedIn()) showNews(d.orders, d);
    }, function () { /* counted again next time */ });
  }

  /* Under the tabs: a list of books the member uploaded has been decided, or
     whether they may run a page. The latter goes once they open that page. */
  function showResults(d) {
    var at = document.getElementById('lists-news');
    var pages = d.pages || [];
    at.innerHTML = (d.lists ? '<p><a href="#/list">你上載的書單有結果了</a></p>' : '') + pages.map(function (p) {
      return '<p>管理「' + pageLink(p) + '」的申請' + (p.status === 'approved' ? '已獲批准' : '未獲批准') +
        ' <button class="linkish" type="button" data-seen="' + esc(p.id) + '">知道了</button></p>';
    }).join('');
    at.hidden = !d.lists && !pages.length;
    at.querySelectorAll('[data-seen]').forEach(function (b) {
      b.addEventListener('click', function () {
        b.disabled = true;
        var turn = ++newsTurn;
        call('POST', '/api/me/claims/seen', { id: b.dataset.seen }).then(function (d) {
          if (turn === newsTurn && signedIn()) showNews(d.orders, d);
        }, function (err) { b.disabled = false; handle(err); });
      });
    });
  }

  /* Asked as the reader moves about and comes back to the page, at most once a
     minute unless `now`. */
  function checkNews(now, then) {
    if (!ENABLED || !api || !signedIn() || (!now && Date.now() - newsAsked < NEWS_EVERY)) return;
    newsAsked = Date.now();
    var turn = ++newsTurn;
    call('GET', '/api/me/news').then(function (d) {
      if (turn !== newsTurn || !signedIn()) return;
      showNews(d.orders, d);
      if (then) then(d);
    }, function () { /* no dot is no harm; asked again later */ });
  }

  /* How many trades are still open, on the 交易 tab. */
  function showTradeCount(requests) {
    var open = requests.filter(function (q) { return ['asked', 'accepted', 'posted'].indexOf(q.status) !== -1; }).length;
    var badge = document.getElementById('trades-count');
    badge.textContent = open || '';
    badge.hidden = !open;
  }

  /* The list says which have news too, so that is not asked separately. */
  function askTrades() {
    newsAsked = Date.now();
    var turn = ++newsTurn;
    return call('GET', '/api/requests').then(function (d) {
      showTradeCount(d.requests);
      if (turn === newsTurn) showNews(d.requests.filter(function (q) { return q.news; }).length, d);
      return d;
    });
  }

  function countTrades() {
    askTrades().catch(function () { /* the tab works without it */ });
  }

  /* A sold book that is still on the seller's own shelf: asked the first time,
     done as they chose from then on (workers/search/sold.js). */
  function soldHtml(state) {
    if (state === 'ask') {
      return '<div class="mk-sold" role="group" aria-label="賣出的書"><p>書已停止放售。要同時從你的書架移除嗎？</p><div class="mk-actions">' +
        '<button class="btn primary" type="button" data-sold="remove">移除</button> <button class="btn" type="button" data-sold="keep">保留</button></div>' +
        '<p class="mk-faint">會記住你的選擇，以後賣出的書也一樣，可在<a href="#/me">我的帳戶</a>更改。</p></div>';
    }
    return '<p class="mk-faint mk-sold" role="status">' + (state === 'remove' ? '書已停止放售，並從你的書架移除。' : '書已停止放售，保留在你的書架。') +
      '<a href="#/me">更改以後的做法</a></p>';
  }

  /* `box` holds one soldHtml(). `done` hears what the answer was. */
  function askSold(box, id, done) {
    box.querySelectorAll('[data-sold]').forEach(function (b) {
      b.addEventListener('click', function () {
        var asked = b.closest('.mk-sold');
        var both = asked.querySelectorAll('[data-sold]');
        both.forEach(function (x) { x.disabled = true; });
        call('POST', '/api/requests/' + encodeURIComponent(id) + '/sold', { choice: b.dataset.sold }).then(function (d) {
          if (d.sold === 'remove') window.ShelfDropped(d.ids);
          asked.outerHTML = soldHtml(d.sold);
          if (done) done(d.sold);
        }, function (err) {
          both.forEach(function (x) { x.disabled = false; });
          handle(err, asked);
        });
      });
    });
  }

  /* Orders with news that the list has just shown. Their dots stay until the
     list is drawn again; the count goes. */
  function sawTrades(rows, until) {
    var ids = rows.filter(function (q) { return q.news && !q.saw; }).map(function (q) { q.saw = true; return q.id; });
    if (!ids.length || !until) return;
    var turn = ++newsTurn;
    call('POST', '/api/requests/seen', { ids: ids, until: until }).then(function (d) {
      if (turn === newsTurn && signedIn()) showNews(d.orders, d);
    }, function () { /* shown again next time */ });
  }

  /* Back on a list left open: it is drawn again if something has changed. */
  function onReturn() {
    checkNews(false, function (d) {
      var box = document.querySelector('#market-view .mk');
      if (d.orders && box && /^#\/requests\b/.test(location.hash)) renderRequests(box);
    });
  }

  /* One trade among the others. The last message is only in the list, which has the room. */
  function tradeItem(q, list) {
    var li = document.createElement('li');
    var who = q.role === 'buyer' ? '向 ' + esc(q.seller_name) + ' 索取' : esc(q.buyer_name) + ' 想要';
    var href = '#/request/' + encodeURIComponent(q.id);
    // The cover opens the trade too; the title already says so to a keyboard or a screen reader.
    li.innerHTML = '<a class="mk-trade-cover" href="' + href + '" tabindex="-1" aria-hidden="true"></a>' +
      '<div class="mk-trade"><a href="' + href + '">' + (q.news ? '<span class="news-dot"><span class="sr-only">有更新：</span></span>' : '') +
      esc(q.title || q.book_id) + '</a>' +
      ' <span class="mk-tag">' + esc(REQUEST_STATUS[q.status] || q.status) + '</span>' +
      // Once the order is over, where the money is: it can be the only thing that changed.
      (/^(payout_due|paid_out|refund_due|refunded)$/.test(q.payment) ? ' <span class="mk-tag">' + esc(PAYMENT_STATUS[q.payment]) + '</span>' : '') +
      '<div class="mk-faint">' + who + (list ? ' · ' : '<br>') + esc(when(q.updated_at)) + '</div>' +
      (list && q.last_message ? '<div class="mk-quote">' + esc(q.last_message) + '</div>' : '') +
      (q.sold === 'ask' ? soldHtml(q.sold) : '') + '</div>';
    askSold(li, q.id, function (state) { q.sold = state; });
    li.firstChild.appendChild(window.BookCover({ id: q.book_id, title: q.title || q.book_id, isbn: q.isbn, cover: q.cover }));
    return li;
  }

  function renderRequests(box) {
    if (!signedIn()) { sessionStorage.setItem('market.after', location.hash); location.hash = '#/signin'; return; }
    box.classList.add('mk-me');
    askTrades().then(function (d) {
      var all = d.requests;
      if (!all.length) {
        box.innerHTML = '<h1 class="sr-only">交易</h1><p class="mk-faint">還沒有交易。</p>';
        return;
      }
      // 出售 or 買入, in the address so that coming back from an order leads to it.
      var only = (/[?&]show=(sold|bought)\b/.exec(location.hash) || [])[1] || '';
      function rowsOf(what) {
        return what ? all.filter(function (q) { return (q.role === 'buyer') === (what === 'bought'); }) : all;
      }
      box.innerHTML = '<h1 class="sr-only">交易</h1><div class="mk-shelf-head">' +
        '<div class="mk-shelf-tabs" role="group" aria-label="篩選交易">' +
        [['', '全部'], ['sold', '出售'], ['bought', '買入']].map(function (t) {
          return '<button type="button" class="tab" data-show="' + t[0] + '">' + t[1] + ' <small>' + rowsOf(t[0]).length + '</small></button>';
        }).join('') + '</div>' +
        '<div class="viewtoggle" role="group" aria-label="版面"><button type="button" data-view="grid" title="格狀">▦</button>' +
        '<button type="button" data-view="list" title="列表">☰</button></div></div>' +
        '<ul class="grid mk-trades"></ul><p class="mk-faint" id="mk-no-trades" hidden></p>';
      var tabs = box.querySelectorAll('.mk-shelf-tabs .tab');
      var host = box.querySelector('.mk-trades');
      var none = box.querySelector('#mk-no-trades');
      var redraw = window.ViewGrid(host, function (list) {
        var rows = rowsOf(only);
        rows.forEach(function (q) { host.appendChild(tradeItem(q, list)); });
        none.textContent = only === 'sold' ? '還沒有賣出的書。' : '還沒有買入的書。';
        none.hidden = !!rows.length;
        sawTrades(rows, d.until);
        tabs.forEach(function (b) {
          b.classList.toggle('on', b.dataset.show === only);
          b.setAttribute('aria-pressed', String(b.dataset.show === only));
        });
      });
      tabs.forEach(function (b) {
        b.addEventListener('click', function () {
          only = b.dataset.show;
          Nav.rename('#/requests' + (only && '?show=' + only));
          redraw();
        });
      });
    }, function (err) { handle(err, box); });
  }

  /* What each side can do next, in the order the exchange goes. */
  var NEXT = {
    seller: {
      asked: [['accept', '接受', true], ['decline', '婉拒'], ['gone', '這本書已沒有了']],
      accepted: [['posted', '已寄出', true], ['gone', '這本書已沒有了']],
    },
    buyer: { asked: [['cancel', '取消索取']], accepted: [['received', '已收到', true], ['cancel', '取消']], posted: [['received', '已收到', true]] },
  };

  /* Where the parcel goes: the seller copies it, the buyer checks it. */
  function shipTo(q) {
    if (q.ship_to === undefined || q.role === 'admin') return '';
    return '<div class="mk-sf-chosen"><span class="mk-faint">' + (q.role === 'seller' ? '寄到買家的順豐自提點' : '寄到你的順豐自提點') + '</span><div>' +
      (q.ship_to ? pointHtml(q.ship_to) : q.role === 'seller' ? '買家還未選擇，請在訊息中提醒對方。' : '還未選擇。') + '</div>' +
      (q.role === 'buyer' && q.status === 'accepted' ? '<a href="#/me">' + (q.ship_to ? '更改' : '選擇自提點') + '</a>' : '') + '</div>';
  }

  /* `moved`: what the API answered to a step just taken, which is the order as
     it is now, so it is not asked for again. Its `shelf` is there if the book
     has just joined the buyer's shelf, which is said once. */
  function renderRequest(box, id, moved) {
    var shelved = !!(moved && moved.shelf);
    (moved ? Promise.resolve(moved) : call('GET', '/api/requests/' + encodeURIComponent(id))).then(function (d) {
      checkNews(true); // this order's dot is gone; others may have one
      var q = d.request;
      var other = q.role === 'buyer' ? q.seller : q.buyer;
      var c = q.copy || {};
      var pay = q.payment;
      var paid = pay && pay.status !== 'pending';
      if (paid && paying().indexOf(id) !== -1) {
        setPaying(paying().filter(function (x) { return x !== id; }));
        if (window.Analytics) Analytics.step('order_paid');
      }
      // Paid through Jimbocho: nothing is posted or received before the money is in.
      var waitingPay = q.pay_online && q.status === 'accepted' && !paid;
      var actions = ((NEXT[q.role] || {})[q.status] || []).filter(function (a) {
        return !(waitingPay && (a[0] === 'posted' || a[0] === 'received'));
      });
      if (waitingPay && q.role === 'buyer') actions.unshift(['pay', '以 FPS 付款 ' + price(c.price), true]);
      actions = actions.map(function (a) {
        return '<button class="btn' + (a[2] ? ' primary' : '') + '" type="button" data-act="' + a[0] + '">' + esc(a[1]) + '</button>';
      }).join(' ');
      var guide = {
        asked: q.role === 'seller' ? '接受後，這本書會為對方預留，你可以看到對方的電話。' : '等待對方回覆。',
        accepted: waitingPay
          ? (q.role === 'buyer'
            ? '請在 30 分鐘內經義守書店以 FPS 付款，否則訂單會自動取消。付款後賣家會寄出，你確認收到後款項才轉給賣家。'
            : '有書友買了這本書，等待對方付款（30 分鐘內未付款會自動取消）。付款後請寄出。如果書已經沒有了，請按「這本書已沒有了」。')
          : q.pay_online
            ? (q.role === 'seller' ? '買家已付款。請寄到買家的順豐自提點，然後按「已寄出」。如果書已經沒有了，請按「這本書已沒有了」，款項會退回買家。' : '已付款。收到書後按「已收到」，款項才會轉給賣家。')
            : '請在訊息中約定付款方式（FPS 或 PayMe）。' + (q.role === 'seller' ? '寄到買家的順豐自提點後按「已寄出」。' : '收到書後按「已收到」。'),
        posted: q.role === 'buyer' ? '收到書後請按「已收到」。' : '等待對方確認收到。',
        received: '交易完成。',
      }[q.status] || '';
      box.innerHTML = window.BackLink('#/requests', '返回全部交易') +
        // The cover opens the book too; the title already says so to a keyboard or a screen reader.
        '<div class="mk-order"><a class="mk-cover" href="' + esc(BookUrl.href({ id: q.book_id })) + '" tabindex="-1" aria-hidden="true"></a><div class="mk-trade">' +
        '<h1>' + bookLink(q.book_id, q.book && q.book.title) + '</h1>' +
        '<p><span class="mk-tag">' + esc(REQUEST_STATUS[q.status] || q.status) + '</span> ' +
        (q.role === 'buyer' ? (c.price > 0 ? '賣家：' : '賣家／送書人：') : (c.price > 0 ? '買家：' : '索取者：')) + person(other) +
        (other && other.phone ? ' · 電話 <a href="tel:' + esc(other.phone) + '">' + esc(other.phone) + '</a>' : '') + '</p>' +
        '<p class="mk-faint">' + esc(price(c.price)) + ' · ' + esc(CONDITION[c.condition] || '狀況未填') + '</p></div></div>' +
        shipTo(q) +
        (['accepted', 'posted'].indexOf(q.status) !== -1 && q.role !== 'admin' ? '<p class="mk-faint">' + (q.role === 'buyer' ? SHIPPING_NOTE
          : '運費由買家支付：寄書時請選「到付」，不要選「寄付」。買家取書時會直接付給順豐。') + '</p>' : '') +
        (c.note ? '<p class="mk-quote">' + esc(c.note) + '</p>' : '') +
        (pay ? '<p class="mk-faint">付款：' + esc(PAYMENT_STATUS[pay.status] || pay.status) + ' · HK$' + esc(pay.amount) +
          (q.role === 'seller' && pay.payout !== undefined ? '，你會收到 HK$' + esc(pay.payout) + (pay.fee ? '（扣除平台費 HK$' + esc(pay.fee) + '）' : '') : '') +
          '</p>' : '') +
        '<p>' + esc(guide) + (shelved ? '書已加入<a href="#/shelf">我的書架</a>。' : '') + '</p>' + (q.sold ? soldHtml(q.sold) : '') + '<div class="mk-actions">' + actions + '</div><div id="mk-pay"></div>' +
        '<h2 class="section-title">訊息</h2><ul class="mk-messages">' +
        q.messages.map(function (m) {
          if (m.sender_uid === 'system') return '<li class="mk-system"><span class="mk-faint">' + esc(m.body) + '</span></li>';
          var mine = m.sender_uid !== (other && other.uid);
          return '<li class="' + (mine ? 'mine' : '') + '"><div>' + esc(m.body) + '</div><span class="mk-faint">' + esc(when(m.created_at)) + '</span></li>';
        }).join('') + '</ul>' +
        (['declined', 'cancelled'].indexOf(q.status) === -1
          ? '<form class="mk-form" id="mk-msg"><textarea name="body" rows="2" maxlength="2000" required placeholder="寫訊息…"></textarea>' +
            '<button class="btn" type="submit">傳送</button></form>' : '') +
        (other && other.uid && !other.deleted && q.role !== 'admin' ? '<p>' + reportLink('request', id) + ' · ' + blockLink(other.uid) + '</p>' : '');
      var book = q.book || {};
      box.querySelector('.mk-order .mk-cover').appendChild(window.BookCover({ id: q.book_id, title: book.title || q.book_id, isbn: book.isbn, cover: book.cover }));
      safetyLinks(box, function () { renderRequest(box, id); });
      box.querySelectorAll('[data-act]').forEach(function (b) {
        b.addEventListener('click', function () {
          if (b.dataset.act === 'pay') { payNow(box, id, b); return; }
          if (b.dataset.act === 'gone' && !confirm('確定這本書已沒有了？訂單會取消，書會停止放售' +
            (paid ? '，已付的款項會退回買家' : '') + '。')) return;
          b.disabled = true;
          call('POST', '/api/requests/' + encodeURIComponent(id) + '/' + b.dataset.act).then(function (d) {
            if (d.shelf) window.ShelfKept(d.shelf.id, { p: d.shelf.p, at: d.shelf.at });
            renderRequest(box, id, d);
          }, function (err) { b.disabled = false; handle(err, b.parentNode); });
        });
      });
      askSold(box, id);
      var form = box.querySelector('#mk-msg');
      if (form) {
        form.addEventListener('submit', function (e) {
          e.preventDefault();
          var text = form.body.value.trim();
          if (!text) return;
          busy(form.querySelector('button'), call('POST', '/api/requests/' + encodeURIComponent(id) + '/messages', { body: text })).then(function () {
            renderRequest(box, id);
          }, function (err) { handle(err, form); });
        });
      }
    }, function (err) { handle(err, box); });
  }

  /* --------------------------------------------------------------- paying */

  var qrLib = null;
  function loadQrLib() {
    if (window.qrcode) return Promise.resolve(window.qrcode);
    if (qrLib) return qrLib;
    qrLib = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = 'vendor/qrcode.js';
      s.onload = function () { resolve(window.qrcode); };
      s.onerror = function () { qrLib = null; reject(new Error('could not load the QR code drawer')); };
      document.head.appendChild(s);
    });
    return qrLib;
  }

  var polling = null;
  function stopPolling() {
    if (polling) { clearInterval(polling); polling = null; }
  }

  /* Shows the FPS QR from Airwallex and waits for the bank to pay it. On a
     phone the reader cannot scan their own screen, so the QR can also be
     saved and opened from the photo album in the banking app. */
  function payNow(box, id, button) {
    var host = box.querySelector('#mk-pay');
    button.disabled = true;
    stopPolling();
    Promise.all([call('POST', '/api/requests/' + encodeURIComponent(id) + '/pay'), loadQrLib()]).then(function (r) {
      var d = r[0];
      if (!d.qrcode) { renderRequest(box, id); return; } // already paid
      if (paying().indexOf(id) === -1) setPaying(paying().concat(id));
      var qr = r[1](0, 'M');
      qr.addData(d.qrcode);
      qr.make();
      var img = qr.createDataURL(6, 16);
      host.innerHTML = '<div class="mk-qr"><img alt="FPS 付款二維碼" width="240" height="240" src="' + img + '">' +
        '<p><strong>HK$' + esc(d.payment.amount) + '</strong> · 用銀行或電子錢包 app 掃描（轉數快 FPS）</p>' +
        '<p class="mk-faint">10 分鐘內有效。用同一部手機付款：<a download="yishou-fps.gif" href="' + img + '">儲存二維碼</a>，再在銀行 app 從相簿掃描。</p>' +
        '<p class="mk-faint mk-pay-status">等待付款…</p></div>';
      host.scrollIntoView && host.scrollIntoView({ behavior: 'smooth', block: 'center' });
      var started = Date.now();
      polling = setInterval(function () {
        if (!document.body.contains(host)) { stopPolling(); return; }
        if (Date.now() - started > 10 * 60000) {
          stopPolling();
          host.querySelector('.mk-pay-status').textContent = '二維碼已過期，請再按付款。';
          button.disabled = false;
          return;
        }
        call('GET', '/api/requests/' + encodeURIComponent(id) + '/pay').then(function (s) {
          if (s.payment && s.payment.status !== 'pending') { stopPolling(); renderRequest(box, id); }
        }, function () { /* keep waiting; a blip should not end it */ });
      }, 4000);
    }, function (err) { button.disabled = false; handle(err, button.parentNode); });
  }

  /* /@<username>, and #/u/<uid> from before there were usernames. Either
     may be an old address, so it is changed to the person's current one. */
  function renderUser(box, key) {
    var from = location.href;
    var firstBooks; // of the shelf, asked for at the same time: each takes seconds
    knowMe().then(function () {
      firstBooks = shelfFrom(key, 0);
      firstBooks.catch(function () { /* private, or said by renderUserShelf() */ });
      return call('GET', '/api/users/' + encodeURIComponent(key), null, false);
    }).then(function (d) {
      if (location.href !== from) return; // gone elsewhere since
      var u = d.user;
      document.title = u.name + ' — 義守書店';
      var books = forSale(d.copies);
      // The Worker is deployed apart from this file; one a version behind says only `shelf`.
      var rest = (d.unlisted === undefined ? d.shelf : d.unlisted) || 0;
      // 放售 or 收藏, in the address so that it can be shared and come back to.
      var both = books.length && rest;
      var only = both && (/[?&]show=(sale|shelf)\b/.exec(location.search) || [])[1] || '';
      if (u.username) Nav.rename(UserUrl.href(u) + (only && '?show=' + only));
      box.classList.add('page-wide');
      box.innerHTML = window.PageHead.html({
        kind: 'member',
        name: u.name,
        picture: u.avatar && api + u.avatar,
        also: (d.authors || []).map(function (a) { return { kind: 'author', name: a.name, href: a.href }; }),
        line: [u.username && '@' + esc(u.username), '自 ' + esc(when(u.since)) + ' 加入',
          me && me.uid === u.uid ? '' : reportLink('user', u.uid) + ' · ' + blockLink(u.uid)].filter(Boolean).join(' · '),
        about: blocked(u.uid) ? '' : u.bio
      }) +
        (blocked(u.uid) ? '<p class="mk-faint">你已封鎖這位書友。</p>' : books.length + rest
          ? '<div class="mk-shelf-head">' +
            // A private shelf is not mentioned, only what is for sale.
            (both ? '<h2 class="sr-only">書架</h2><div class="mk-shelf-tabs" role="group" aria-label="篩選書架">' +
                [['', '全部', books.length + rest], ['sale', '放售', books.length], ['shelf', '收藏', rest]].map(function (t) {
                  return '<button type="button" class="tab" data-show="' + t[0] + '">' + t[1] + ' <small>' + t[2] + '</small></button>';
                }).join('') + '</div>'
              : '<h2 class="page-count">' + (rest ? '書架 <small>' + rest : '放售中的書 <small>' + books.length) + '</small></h2>') +
            '<div class="viewtoggle" role="group" aria-label="版面"><button type="button" data-view="grid" title="格狀">▦</button>' +
            '<button type="button" data-view="list" title="列表">☰</button></div></div><div id="mk-shelf"></div>' +
            '<div class="mk-actions"><button class="btn" type="button" id="mk-shelf-more" hidden>顯示更多</button></div>'
          : '');
      safetyLinks(box, function () { renderUser(box, key); });
      var host = box.querySelector('#mk-shelf');
      if (!host) return;
      renderUserShelf(box, u.uid, books, rest, firstBooks);
      var tabs = box.querySelectorAll('.mk-shelf-tabs .tab');
      function show(what) {
        // The style sheet hides the others, so books still to load follow it too.
        host.setAttribute('data-show', what);
        tabs.forEach(function (b) {
          b.classList.toggle('on', b.dataset.show === what);
          b.setAttribute('aria-pressed', String(b.dataset.show === what));
        });
      }
      tabs.forEach(function (b) {
        b.addEventListener('click', function () {
          show(b.dataset.show);
          if (u.username) Nav.rename(UserUrl.href(u) + (b.dataset.show && '?show=' + b.dataset.show));
        });
      });
      show(only);
    }, function (err) {
      if (err && err.status === 404) box.innerHTML = '<h1>找不到這位書友</h1><p><a href="#/">返回全部書刊</a></p>';
      else handle(err, box);
    });
  }

  /** One row for each book among the copies someone sells, with its `offers`. */
  function forSale(copies) {
    var books = [];
    var byKey = {};
    copies.forEach(function (c) {
      var row = c.book || { id: c.book_id, title: c.title || c.book_id, authors: c.authors, isbn: c.isbn };
      var key = row.path || row.id;
      if (!byKey[key]) books.push(byKey[key] = Object.assign({}, row, { offers: [] }));
      var offers = byKey[key].offers;
      var about = CONDITION[c.condition] || '狀況未填';
      var same = offers.filter(function (o) { return o.price === price(c.price) && o.condition === about; })[0];
      if (same) same.about = about + ' · ' + (++same.n) + ' 本';
      else offers.push({ price: price(c.price), condition: about, about: about, n: 1 });
    });
    return books;
  }

  /** A page of the books on someone's shelf that are not for sale. */
  function shelfFrom(key, offset) {
    return call('GET', '/api/users/' + encodeURIComponent(key) + '/shelf?unlisted=1&offset=' + offset, null, false);
  }

  /** The books for sale, then the others on the shelf, whose first page is on its way. */
  function renderUserShelf(box, uid, books, rest, firstBooks) {
    var host = box.querySelector('#mk-shelf');
    var more = box.querySelector('#mk-shelf-more');
    var add = window.BookGrid(host);
    var shown = 0;
    add(books);
    function load(page) {
      more.textContent = '載入中…';
      more.hidden = false;
      more.disabled = true;
      page.then(function (d) {
        add(d.rows);
        shown += d.rows.length;
        more.textContent = '顯示更多';
        more.hidden = !d.rows.length || shown >= d.total;
        more.disabled = false;
      }, function () {
        // Below everything else on the page, so say it here.
        more.textContent = '載入不到，再試一次';
        more.disabled = false;
      });
    }
    more.addEventListener('click', function () { load(shelfFrom(uid, shown)); });
    if (rest) load(firstBooks);
  }

  function renderAdd(box) {
    if (!signedIn()) { sessionStorage.setItem('market.after', location.hash); location.hash = '#/signin'; return; }
    box.innerHTML = window.BackLink('#/', '返回全部書刊') + '<h1>新增一本書</h1>' +
      '<p>目錄找不到你手上的書？在這裏加入，所有人立即可以搜尋到。</p><div></div>';
    // #/add?title=…&isbn=…: what a photo said, when the catalogue lacks it.
    var given = {};
    new URLSearchParams(location.hash.split('?')[1] || '').forEach(function (value, key) { given[key] = value; });
    var host = box.lastChild;
    // From a barcode read before signing in: only its ISBN. Open Library has no
    // magazines.
    if (!given.isbn || given.title || Ean13.issnFrom(given.isbn)) return addForm(host, given);
    host.textContent = '載入中…';
    lookup({ isbn: given.isbn }).then(function (books) { addForm(host, books[0] || given); });
  }

  /* The form for a book the catalogue lacks. Reached only from a photo: under
     the photo itself (app.js), or at #/add from a shelf with several books.
     `opened` shows the new book, for a caller that minds the history. */
  function addForm(host, given, opened) {
    host.innerHTML = (given.openlibrary ? '<p class="scan-lead">以下資料來自 Open Library。請對照手上的書，有錯就改，然後加入目錄。</p>' : '') + '<form class="mk-form" id="mk-add">' +
      bookFields(given) +
      '<label><span>備註</span><textarea name="notes" rows="2" maxlength="2000"></textarea></label>' +
      '<button class="btn primary" type="submit">加入目錄</button></form><div id="mk-add-result"></div>';
    var form = host.querySelector('#mk-add');
    var out = host.querySelector('#mk-add-result');
    var btn = form.querySelector('[type=submit]');
    function show(book) {
      // As with a photo of a book the catalogue has: its page, where it
      // can go on the shelf or be listed.
      photographed = book.id;
      if (opened) opened({ id: book.id });
      else Nav.go(BookUrl.href({ id: book.id }));
    }
    function send(body) {
      btn.disabled = true;
      out.innerHTML = '';
      return call('POST', '/api/books', body).then(function (d) {
        btn.disabled = false;
        if (d.similar) {
          form.hidden = true;
          out.innerHTML = askSimilarHtml(d.similar) +
            '<div class="mk-actions"><button class="btn" type="button" data-new>都不是，加入新書</button><button class="btn ghost" type="button" data-back>返回修改</button></div>';
          drawCovers(out);
          out.querySelector('[data-new]').addEventListener('click', function (e) {
            e.currentTarget.disabled = true;
            delete body.ask;
            send(body);
          });
          out.querySelector('[data-back]').addEventListener('click', function () { form.hidden = false; out.innerHTML = ''; });
          out.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        } else if (d.duplicate) {
          form.hidden = false;
          photographed = d.book.id;
          out.innerHTML = '<p>目錄已有這本書：' + bookLink(d.book.id, d.book.title_display || d.book.title) + '。</p>';
        } else show(d.book);
      }, function (err) { btn.disabled = false; form.hidden = false; handle(err, form); });
    }
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var body = { ask: true };
      BOOK_FIELDS.concat('notes').forEach(function (k) {
        if (form[k].value.trim()) body[k] = form[k].value.trim();
      });
      if (given.openlibrary && body.isbn === given.isbn) body.openlibrary = given.openlibrary;
      send(body);
    });
  }

  var BOOK_FIELDS = ['title', 'subtitle', 'authors', 'publisher', 'year', 'isbn', 'series', 'language'];
  var LANGUAGE = { zh: '中文', en: '英文', ja: '日文', ko: '韓文', und: '其他' };

  /** The fields of a book, to add one or correct it. */
  function bookFields(given) {
    function field(key, label, more) {
      var value = given[key];
      return '<label><span>' + label + '</span><input name="' + key + '" ' + more + ' value="' + esc(value === undefined || value === null ? '' : value) + '"></label>';
    }
    var languages = Object.keys(LANGUAGE);
    // A record may be in a language this short list lacks.
    if (given.language && languages.indexOf(given.language) === -1) languages.push(given.language);
    return field('title', '書名 *', 'required maxlength="300"') +
      field('subtitle', '副題', 'maxlength="300"') +
      field('authors', '作者', 'maxlength="600" placeholder="多位作者以逗號分隔"') +
      field('publisher', '出版社', 'maxlength="200"') +
      field('year', '出版年份', 'type="number" min="1400" max="2100" inputmode="numeric"') +
      field('isbn', 'ISBN 或 ISSN', 'maxlength="24" placeholder="雜誌請輸入 977 開頭的整個條碼"') +
      field('series', '叢書', 'maxlength="200"') +
      '<label><span>語言</span><select name="language"><option value="">自動判斷</option>' + languages.map(function (l) {
        return '<option value="' + esc(l) + '"' + (l === given.language ? ' selected' : '') + '>' + esc(LANGUAGE[l] || l) + '</option>';
      }).join('') + '</select></label>';
  }

  /** Books of the catalogue, each opening beside what the member was doing. */
  function similarHtml(books) {
    return '<ul class="mk-similar">' + books.map(function (b) {
      return '<li><a href="' + esc(BookUrl.href(b)) + '" target="_blank" rel="noopener"><span class="mk-cover" data-cover="' + esc(JSON.stringify({ id: b.id, title: b.title_display || b.title, isbn: b.isbn, cover: b.cover })) + '"></span>' +
        '<span><strong>' + esc(b.title_display || b.title) + '</strong>' + (b.subtitle ? ' ' + esc(b.subtitle) : '') +
        '<span class="mk-faint">' + [b.authors, b.publisher, b.year, b.isbn].filter(Boolean).map(esc).join(' · ') + '</span></span></a></li>';
    }).join('') + '</ul>';
  }

  function drawCovers(root) {
    root.querySelectorAll('[data-cover]').forEach(function (at) {
      at.appendChild(window.BookCover(JSON.parse(at.dataset.cover)));
    });
  }

  function askSimilarHtml(books) {
    return '<h3>是否其中一本？</h3><p>目錄已有很相似的書。如果就是這本，按它打開，不用再加。</p>' + similarHtml(books);
  }

  /** The same question over a page that has no room for it. @returns Promise of whether to add the book anyway */
  function askSimilar(books) {
    return sheet(askSimilarHtml(books) +
      '<menu><button value="cancel" class="btn ghost">取消</button><button value="ok" class="btn primary">都不是，加入新書</button></menu>', drawCovers)
      .then(function (answer) { return answer === 'ok'; });
  }

  /* ---------------------------------------------------------------- book page */

  /**
   * Who has this book, and asking for a copy of it. A reader's own copy is
   * listed from 我的書架, which opens the form here, or with 放售 beside
   * 已在我的書架. Drawn below the book's links, after the record itself, so a
   * slow or failed answer never delays it.
   * `ids` are all the records the page combines: a reader may have come here
   * to list the one on their shelf. `onShelf` says whether they have it there,
   * and any price noted with it.
   */
  function decorateDetail(book, root, ids, ownButton, onShelf) {
    showSell = function () {};
    if (!ENABLED || !api || !book || !book.id) return;
    var head = root.querySelector('.detail-head');
    if (!head) return;
    var here = ids.indexOf(photographed) !== -1;
    var offer = here ? offerSale(book.id, head, ownButton) : null;
    var photo = here ? coverPhoto : null;
    if (here) coverPhoto = null;
    photographed = '';
    var host = document.createElement('section');
    host.className = 'mk mk-book';
    host.innerHTML = '<h2 class="section-title">書友手上的這本書</h2><p class="mk-faint">載入中…</p>';
    head.after(host);
    coverLinks(book, head, photo);
    knowMe().then(function () { if (me && (me.corrects || (book.contributor || {}).uid === me.uid)) offerToCorrect(book.id, root, head); });

    var id = book.id;
    knowMe().then(function () { return call('GET', '/api/book?id=' + encodeURIComponent(id), null, false); }).then(function (d) {
      var copies = (d.copies || []).filter(function (c) { return !blocked(c.uid); });
      var mine = me && me.uid;
      // To the seller the page is about their own listing: the form does not
      // open to list it again until it is sold or taken off sale.
      var selling = !!mine && copies.some(function (c) { return c.uid === mine; });
      // Said once, over the copies, and only to someone who could ask for one.
      var canAsk = copies.some(function (c) { return c.uid !== mine && c.status === 'available'; });
      if (selling && offer) offer.remove();
      host.innerHTML = '<h2 class="section-title">書友手上的這本書</h2>' +
        (canAsk ? '<p class="mk-faint">' + SHIPPING_NOTE + '</p>' : '') +
        (copies.length ? '<ul class="mk-list">' + copies.map(function (c) {
          var own = mine && c.uid === mine;
          return '<li><strong>' + esc(price(c.price)) + '</strong> · ' + esc(CONDITION[c.condition] || '狀況未填') + ' · 寄到你的順豐自提點（運費到付）' +
            '<div>' + person(c.owner) + (c.status === 'reserved' ? ' <span class="mk-tag">已售出</span>' : '') + '</div>' +
            (c.note ? '<div class="mk-quote">' + esc(c.note) + '</div>' : '') +
            (c.status === 'available' && !own ? '<button class="btn primary" type="button" data-ask="' + esc(c.id) + '">' +
              (c.price === null || c.price === undefined ? '我想要' : Number(c.price) === 0 ? '免費索取' : '購買 ' + esc(price(c.price))) + '</button>' : '') +
            (own ? '<span class="mk-faint">（你放售的）</span>' +
              (c.status === 'available' ? ' <button class="linkish" type="button" data-edit="' + esc(c.id) + '">更改</button> · ' +
                '<button class="linkish" type="button" data-withdraw="' + esc(c.id) + '">停止放售</button>' : '') : ' ' + reportLink('copy', c.id)) + '</li>';
        }).join('') + '</ul>' : '<p class="mk-faint">暫時沒有人放售這本書。你手上有的話，先加入我的書架，再按「放售」，其他書友就可以向你購買或索取。</p>') +
        '<div id="mk-form-host"></div>' +
        (/^community:/.test(id) ? '<p class="mk-faint">這項書目由書友新增。' + reportLink('book', id) + '</p>' : '');
      safetyLinks(host, function () {});
      if (!selling && onShelf) sellButton();

      /* 放售 beside 已在我的書架, for as long as the book is there. Only now,
         as a copy already for sale has no use for it. */
      function sellButton() {
        var own = head.querySelector('.linkrow .own-long');
        if (!own) return;
        var sell = document.createElement('button');
        sell.type = 'button';
        sell.className = 'btn';
        sell.id = 'detail-sell';
        sell.textContent = '放售';
        own.after(sell);
        var formHost = host.querySelector('#mk-form-host');
        showSell = function () {
          // The offer over the page, or the form, already does the same.
          sell.hidden = !onShelf() || !!(offer && offer.isConnected) || !!formHost.firstChild;
        };
        sell.addEventListener('click', function () {
          var noted = onShelf() || {};
          listForm(formHost, id, { price: noted.price }, null, { cancel: function () { showSell(); } });
          loadMe().then(function () {
            showSell();
            host.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }, function () { /* the form says so */ });
        });
        showSell();
      }

      function copyOf(copyId) { return copies.filter(function (c) { return c.id === copyId; })[0]; }
      function openEdit(b, draft) {
        host.querySelector('#mk-form-host').innerHTML = '';
        editCopy(host, b.closest('li'), copyOf(b.dataset.edit), true, function () { location.reload(); }, draft);
      }
      host.querySelectorAll('[data-ask]').forEach(function (b) {
        b.addEventListener('click', function () { askFor(copyOf(b.dataset.ask), host, b); });
      });
      host.querySelectorAll('[data-edit]').forEach(function (b) {
        b.addEventListener('click', function () { openEdit(b); });
      });
      host.querySelectorAll('[data-withdraw]').forEach(function (b) {
        b.addEventListener('click', function () { withdraw(b, function () { location.reload(); }, b.closest('li')); });
      });
      if (signedIn()) {
        var draft = takeDraft(ids);
        // A change they were making to a copy already listed. If it has been
        // sold or withdrawn meanwhile there is nothing to change, and it must
        // not turn into a second listing.
        var editing = draft && draft.copy;
        var editButton = editing && Array.prototype.filter.call(host.querySelectorAll('[data-edit]'), function (b) { return b.dataset.edit === editing; })[0];
        if (editButton) {
          openEdit(editButton, draft);
          host.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } else if (draft && selling) {
          // 放售 on 我的書架, for a book already listed: show them the listing.
          host.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } else if (draft && !editing) {
          if (offer) offer.remove();
          var draftHost = host.querySelector('#mk-form-host');
          draftHost.insertAdjacentHTML('beforebegin', '<p class="mk-status">還差一步：核對資料後按「放售」，其他書友才會看到這本書。</p>');
          listForm(draftHost, id, draft);
          var sell = head.querySelector('#detail-sell');
          if (sell) sell.remove(); // the form is open
          host.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }
    }, function () {
      host.remove(); // the record still stands on its own
    });
  }

  /* Shows or hides 放售 on the open book page as the book goes on or off the shelf. */
  var showSell = function () {};

  /* The record a photo has just led to, until its page is drawn. */
  var photographed = '';
  /* And that photo, if it is of the front cover: see coverLinks. */
  var coverPhoto = null;

  /**
   * Over a book the reader has just photographed: sell it, or put it on the
   * shelf. Only an offer, as a photo is also how to look a book up; the price
   * is asked once they say they are selling.
   */
  function offerSale(id, head, ownButton) {
    var box = document.createElement('section');
    box.className = 'mk-panel mk-offer';
    box.innerHTML = '<h2>要賣出這本書嗎？</h2><p class="mk-faint">現在就可以放售，或者先放進書架，日後再賣。</p>' +
      '<div class="mk-actions"><button class="btn primary" type="button">放售這本書</button></div><div></div>';
    var actions = box.querySelector('.mk-actions');
    if (ownButton) actions.appendChild(ownButton());
    actions.firstChild.addEventListener('click', function () {
      if (!signedIn()) { keepDraft(id); handle({ status: 401 }); return; }
      var ask = function (on) { actions.hidden = actions.previousSibling.hidden = !on; };
      ask(false);
      listForm(box.lastChild, id, null, null, { cancel: function () { ask(true); } });
    });
    head.before(box);
    return box;
  }

  /** Opens a book's page as it is now: the browser keeps an answer for some minutes. */
  function showBook(path) {
    var href = BookUrl.at(path);
    return Promise.all([api + '/api/record?key=' + encodeURIComponent(path), href].map(function (u) {
      return fetch(u, { cache: 'reload' }).catch(function () {});
    })).then(function () {
      if (location.pathname.replace(/\/$/, '') === href) location.reload();
      else location.replace(href);
    });
  }

  /* ---------------------------------------------------------------- covers */

  var ADDED = /\/api\/covers\/([0-9a-z]+)\.jpg$/; // workers/search/covers.js
  var COVER_LONG = 1000;
  var COVER_SMALL = 320;

  function coverThumb(id) {
    return '<img class="mk-cover-thumb" src="' + esc(api + '/api/covers/' + id + '.jpg') + '" alt="" loading="lazy">';
  }

  /** Done if somebody else removed it first. */
  function removeCover(id) {
    return call('DELETE', '/api/covers/' + encodeURIComponent(id)).catch(function (err) { if (err.status !== 404) throw err; })
      .then(function (answer) { window.BookCover.removed(api + '/api/covers/' + id + '.jpg'); return answer; });
  }

  /** Saves a cover at `path`, and has it shown at once wherever the book is.
   * Of many at once the pictures are not fetched ahead. */
  function putCover(path, jpegs, many) {
    return call('PUT', path, jpegs).then(function (saved) {
      // One for a book that waits for approval has no address yet.
      if (saved.cover && saved.ids) window.BookCover.added(saved.ids, saved.cover, !many);
      return saved;
    });
  }

  /* Under the cover on a book's page: 影封面 where there is none, and what this
     member may do with one somebody added. */
  function coverLinks(book, head, photo) {
    var cover = head.querySelector('.cover');
    if (!cover) return;
    var url = (book.cover && book.cover.url) || '';
    var added = (ADDED.exec(url) || [])[1];
    var box = document.createElement('div');
    cover.replaceWith(box);
    box.appendChild(cover);
    var links = document.createElement('div');
    links.className = 'mk-cover-links';
    box.appendChild(links);

    function again(now) { return showBook(now.path); }
    function draw(can) {
      links.innerHTML = (!url ? '<button class="btn" type="button" data-do="photo">影封面</button>' : '') +
        (can.runs ? '<button class="linkish mk-quiet" type="button" data-do="file">' + (url ? '更換封面' : '上載圖片') + '</button>'
          : url && can.can_set ? '<button class="linkish mk-quiet" type="button" data-do="photo">重拍封面</button>' : '') +
        (can.can_remove ? '<button class="linkish mk-quiet" type="button" data-do="remove">移除封面</button>' : added ? reportLink('cover', added) : '');
      safetyLinks(links, function () {});
      links.querySelectorAll('[data-do]').forEach(function (b) {
        b.addEventListener('click', function () {
          if (b.dataset.do !== 'remove') { addCover(book.id, b.dataset.do === 'photo', again); return; }
          if (!confirm('移除這個封面？')) return;
          b.disabled = true;
          removeCover(added).then(function () { return showBook(BookUrl.keyIn(location.pathname) || book.id); })
            .catch(function (err) { b.disabled = false; handle(err); });
        });
      });
    }
    function offer() {
      draw({});
      // Only these have more to be offered than anyone else.
      return knowMe().then(function () {
        if (me && (added || me.corrects)) return call('GET', '/api/books/' + encodeURIComponent(book.id) + '/cover').then(draw);
      }).catch(function () { /* as drawn */ });
    }
    // Google no longer has the one the record names: as if it named none.
    cover.addEventListener('blank', function () { url = ''; start(); });
    start();

    function start() {
      if (url || !photo || !signedIn()) offer();
      else usePhoto();
    }

    /* The photo that found this book, as the cover it lacks. Shown in place:
       the page also has the offer to sell the book, which would go. */
    function saved(now) {
      url = now.cover;
      added = (ADDED.exec(url) || [])[1];
      var fresh = window.BookCover.large(book, url);
      cover.replaceWith(fresh);
      cover = fresh;
      // The browser may keep the page and its record from before, for minutes.
      [api + '/api/record?key=' + encodeURIComponent(now.path), BookUrl.at(now.path)].forEach(function (u) {
        fetch(u, { cache: 'reload' }).catch(function () {});
      });
      return offer().then(function () { say('已用你的照片做封面。'); });
    }
    function say(text) {
      links.insertAdjacentHTML('afterbegin', '<p class="mk-faint" role="status">' + text + '</p>');
    }
    function put(jpegs) { return putCover('/api/books/' + encodeURIComponent(book.id) + '/cover', jpegs); }
    function usePhoto() {
      links.innerHTML = '';
      say('正在用你的照片做封面…');
      // After the page is on screen: the edges take a moment to find.
      new Promise(function (resolve) { setTimeout(resolve, 50); }).then(function () {
        var p = pixelsOf(photo);
        var found = CoverCrop.find(p.data, p.width, p.height);
        if (found && CoverCrop.fills(found, p.width, p.height)) return put(coverJpegs(p, CoverCrop.trimmed(found, 0.01), true)).then(saved);
        // Without its edges the picture would show the room as well, and it is
        // public, so the member marks them.
        return offer().then(function () {
          var use = document.createElement('button');
          use.className = 'btn';
          use.type = 'button';
          use.textContent = '用剛才的照片';
          links.prepend(use);
          use.addEventListener('click', function () {
            cropSheet(pixelsOf(photo), true, put).then(function (now) { if (now) return saved(now); }).catch(handle);
          });
        });
      }).catch(function (err) {
        // Nobody asked for this, so it fails quietly: 影封面 is still there.
        console.error(err);
        return offer();
      });
    }
  }

  /** Asks for a picture, from the camera itself or as a file, then for its
   * corners, and saves it. `done` gets what the API answered. */
  function addCover(id, camera, done) {
    if (!signedIn()) { handle({ status: 401 }); return; }
    var input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    if (camera) input.setAttribute('capture', 'environment');
    // Kept in the page, where a phone short of memory will not drop it while
    // the camera is open.
    input.hidden = true;
    input.id = 'cover-file';
    var last = document.getElementById('cover-file');
    if (last) last.remove();
    document.body.appendChild(input);
    input.addEventListener('change', function () {
      if (!input.files[0]) return;
      window.ShelfScan.photo(input.files[0]).catch(function () {
        throw new Error('打不開這張圖片，請選擇 JPEG 或 PNG 檔案。');
      }).then(function (photo) {
        return cropSheet(pixelsOf(photo.canvas), camera, function (jpegs) {
          return putCover('/api/books/' + encodeURIComponent(id) + '/cover', jpegs);
        });
      }).then(function (saved) { if (saved) return done(saved); }).catch(function (err) { handle(new Error(bookError(err.message))); });
    });
    input.click(); // inside the tap, or the browser refuses
  }

  /** A picture's pixels, over white where it is see-through. */
  function pixelsOf(from) {
    var canvas = document.createElement('canvas');
    canvas.width = from.width;
    canvas.height = from.height;
    var g = canvas.getContext('2d', { willReadFrequently: true });
    g.fillStyle = '#fff';
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(from, 0, 0);
    return { canvas: canvas, data: g.getImageData(0, 0, canvas.width, canvas.height).data, width: canvas.width, height: canvas.height };
  }

  function wholeOf(p) { return [[0, 0], [p.width, 0], [p.width, p.height], [0, p.height]]; }

  /** What is inside the corners, straight, its long side at most `long`, and
   * if it is from a photo, with its light and colour put right. */
  function straightCover(p, corners, long, photo) {
    var size = CoverCrop.sizeOf(corners);
    var scale = Math.min(1, long / Math.max(size.width, size.height));
    var canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(size.width * scale));
    canvas.height = Math.max(1, Math.round(size.height * scale));
    var g = canvas.getContext('2d');
    var out = CoverCrop.straighten(p.data, p.width, p.height, corners, g.createImageData(canvas.width, canvas.height));
    if (photo) CoverCrop.enhance(out.data, out.width, out.height);
    g.putImageData(out, 0, 0);
    return canvas;
  }

  /** Both sizes the API takes, as JPEGs in base64. Drawn again from pixels, so
   * nothing the camera wrote in the file, such as the place, goes with them. */
  function coverJpegs(p, corners, photo) {
    var large = straightCover(p, corners, COVER_LONG, photo);
    if (Math.min(large.width, large.height) < 100) throw new Error('picture is too small');
    var small = document.createElement('canvas');
    small.width = Math.min(COVER_SMALL, large.width);
    small.height = Math.max(100, Math.round(large.height * small.width / large.width));
    var g = small.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(large, 0, 0, small.width, small.height);
    return { image: large.toDataURL('image/jpeg', 0.85).split(',')[1], small: small.toDataURL('image/jpeg', 0.82).split(',')[1] };
  }

  /**
   * The photo with the cover's corners marked, to be dragged where they are
   * wrong, and how the cover then looks. `find` starts from the corners found
   * in it, for a photo, and mends its light; a file is more often the cover itself.
   * @returns Promise of what `save` answered, or null if it was closed
   */
  function cropSheet(p, find, save) {
    var found = null;
    try { found = CoverCrop.find(p.data, p.width, p.height); } catch (err) { console.error(err); }
    var corners = (find && found) || wholeOf(p);
    var saved = null;
    return sheet('<h3>封面</h3><p>' + (find && !found ? '找不到書的邊緣。請把四角拖到封面的角上。' : '四角不準的話，可以拖到封面的角上。') + '</p>' +
      '<div class="mk-crop"><svg viewBox="0 0 ' + p.width + ' ' + p.height + '" aria-hidden="true"><path fill-rule="evenodd"/><polygon/></svg>' +
      ['左上角', '右上角', '右下角', '左下角'].map(function (name, i) { return '<button type="button" class="mk-corner" data-corner="' + i + '" aria-label="' + name + '"></button>'; }).join('') + '</div>' +
      '<div class="mk-crop-foot"><div class="mk-crop-look" role="img" aria-label="封面的樣子"></div><div>' +
      '<button class="linkish" type="button" data-turn>轉向</button> <button class="linkish" type="button" data-whole></button>' +
      '<p class="mk-faint">封面會公開，所有人都看得到。</p></div></div><p class="mk-wrong" role="alert"></p>' +
      '<menu><button value="cancel" class="btn ghost">取消</button><button type="submit" value="ok" class="btn primary">使用</button></menu>', function (form) {
      var stage = form.querySelector('.mk-crop');
      var look = form.querySelector('.mk-crop-look');
      var whole = form.querySelector('[data-whole]');
      var wrong = form.querySelector('.mk-wrong');
      var ok = form.querySelector('[value=ok]');
      form.parentNode.classList.add('mk-crop-sheet');
      stage.style.aspectRatio = p.width + ' / ' + p.height;
      // As wide as leaves room for the rest of the sheet on a small screen.
      stage.style.maxWidth = 'calc(48vh * ' + (p.width / p.height).toFixed(4) + ')';
      stage.insertBefore(p.canvas, stage.firstChild);

      function isWhole() { return String(corners) === String(wholeOf(p)); }
      function draw() {
        var ring = corners.map(function (c) { return c.map(Math.round).join(','); });
        stage.querySelector('polygon').setAttribute('points', ring.join(' '));
        stage.querySelector('path').setAttribute('d', 'M0,0H' + p.width + 'V' + p.height + 'H0ZM' + ring.join('L') + 'Z');
        stage.querySelectorAll('.mk-corner').forEach(function (b, i) {
          b.style.left = corners[i][0] / p.width * 100 + '%';
          b.style.top = corners[i][1] / p.height * 100 + '%';
        });
        whole.textContent = isWhole() ? '自動找出封面' : '用整張圖片';
        whole.hidden = isWhole() && !found;
        look.replaceChildren(straightCover(p, corners, 240, find));
      }
      function move(i, x, y) {
        var next = corners.slice();
        next[i] = [Math.min(p.width, Math.max(0, x)), Math.min(p.height, Math.max(0, y))];
        if (!CoverCrop.sound(next)) return;
        corners = next;
        draw();
      }
      stage.querySelectorAll('.mk-corner').forEach(function (b, i) {
        var from = null;
        b.addEventListener('pointerdown', function (e) {
          b.setPointerCapture(e.pointerId);
          from = { x: e.clientX, y: e.clientY, corner: corners[i], scale: p.width / stage.clientWidth };
        });
        b.addEventListener('pointermove', function (e) {
          if (from) move(i, from.corner[0] + (e.clientX - from.x) * from.scale, from.corner[1] + (e.clientY - from.y) * from.scale);
        });
        ['pointerup', 'pointercancel'].forEach(function (name) { b.addEventListener(name, function () { from = null; }); });
        b.addEventListener('keydown', function (e) {
          var way = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
          if (!way) return;
          e.preventDefault();
          var step = p.width / stage.clientWidth * (e.shiftKey ? 10 : 2);
          move(i, corners[i][0] + way[0] * step, corners[i][1] + way[1] * step);
        });
      });
      form.querySelector('[data-turn]').addEventListener('click', function () {
        corners = [corners[3], corners[0], corners[1], corners[2]];
        draw();
      });
      whole.addEventListener('click', function () { corners = isWhole() ? found : wholeOf(p); draw(); });
      form.addEventListener('submit', function (e) {
        if (e.submitter && e.submitter.value === 'cancel') return;
        e.preventDefault(); // open until it is saved
        ok.disabled = true;
        ok.textContent = '儲存中…';
        wrong.textContent = '';
        Promise.resolve().then(function () { return save(coverJpegs(p, corners, find)); }).then(function (answer) {
          saved = answer;
          form.parentNode.close('ok');
        }).catch(function (err) {
          ok.disabled = false;
          ok.textContent = '使用';
          if (err.status === 401 || err.message === 'signed-out') { form.parentNode.close('cancel'); handle(err); return; }
          wrong.textContent = err.message === 'terms declined' ? '同意使用條款後才可以繼續。' : /fetch|network/i.test(err.message) ? '未能上載，請檢查網絡再試。' : bookError(err.message);
        });
      });
      draw();
    }).then(function () { return saved; });
  }

  /* Many at once, for the admin of a page. A file named by an ISBN says which
     book it is of. The others are read by the AI that reads photos, looked for
     among the books of the page, and shown for the admin to check. */
  function addCovers(host, kind, p, done) {
    host.innerHTML = '<div class="mk-elsewhere mk-panel"><h2>上載封面</h2>' +
      '<p>可以一次選擇多張圖片。檔案名稱有該書的 ISBN（例如 <code>9789620701238.jpg</code>）最準確。沒有的話，AI 會看圖片找出是哪本書，讓你核對後才上載。</p>' +
      '<p class="mk-faint">只限這一頁的書。已有封面的書，會換成你的圖片。</p>' +
      '<div class="mk-actions"><button class="btn primary" type="button" data-pick>選擇圖片</button><button class="btn ghost" type="button" data-cancel>取消</button></div>' +
      '<input type="file" accept="image/*" multiple hidden></div>';
    var box = host.firstChild;
    var input = box.querySelector('input');
    box.querySelector('[data-cancel]').addEventListener('click', function () { done(p); });
    box.querySelector('[data-pick]').addEventListener('click', function () { input.click(); });
    input.addEventListener('change', function () { if (input.files.length) review(Array.from(input.files)); });

    function review(files) {
      var seen = {};
      /* A row is 'ready' with its ISBN; 'look' until the AI has read it, then
         'check', with `hits` to choose from and the chosen one, if any, as
         `book`; and in the end 'saved' or 'wrong'. */
      var rows = files.map(function (file) {
        var isbn = CoverCrop.isbnInName(file.name, Ean13.isbnFrom);
        var row = { file: file, isbn: isbn, state: coverStart(), hits: [], book: null, note: '', error: '' };
        if (!isbn) row.state = coverStep('unnumbered', row.state);
        else if (seen[isbn]) { row.state = coverStep('repeated', row.state); row.error = '與 ' + seen[isbn] + ' 是同一本書，只會用該圖片。'; }
        else seen[isbn] = file.name;
        return row;
      });
      var books = [];
      var trouble = ''; // why the reading or the sending stopped
      var of = function (state) { return rows.filter(function (r) { return r.state === state; }); };
      var toSend = function () { return rows.filter(function (r) { return r.state === 'ready' || (r.state === 'check' && r.book); }); };

      /** The other picture that is for this book already, or undefined. */
      function rival(book, row) {
        return rows.find(function (r) {
          return r !== row && r.state !== 'wrong' && (r.book ? r.book.id === book.id : !!r.isbn && r.isbn === book.isbn);
        });
      }

      /* ---- finding the books ---- */

      function look() {
        var todo = of('look');
        if (!todo.length) return draw();
        var cancelled = false;
        trouble = '';
        box.innerHTML = '<p role="status">正在載入這一頁的書…</p><progress max="' + todo.length + '" value="0"></progress>' +
          '<div class="mk-actions"><button class="btn ghost" type="button" data-cancel>取消</button></div>';
        box.querySelector('[data-cancel]').addEventListener('click', function () { cancelled = true; done(p); });
        var over = 0;
        function count() {
          box.querySelector('[role=status]').textContent = 'AI 正在辨認封面… ' + over + ' / ' + todo.length;
          box.querySelector('progress').value = over;
        }
        window.mayReadPhotos('這些圖片的檔案名稱沒有 ISBN。你同意的話，圖片會送到義守書店的伺服器，由 Cloudflare 的 AI 辨認封面上的文字，找出是哪本書。我們不會保存送去辨認的圖片。').then(function (may) {
          if (cancelled) return;
          return (books.length ? Promise.resolve({ books: books }) : call('GET', '/api/' + kind + '/books?name=' + encodeURIComponent(p[kind]))).then(function (d) {
            if (cancelled) return;
            // Alike in everything else, one without a cover is the likelier.
            books = d.books.sort(function (a, b) { return a.has_cover - b.has_cover || (b.year || 0) - (a.year || 0); });
            if (!may) trouble = '圖片沒有送去辨認。你可以自己選擇每張圖片是哪本書。';
            count();
            var at = 0;
            var next = function () {
              var row = todo[at++];
              if (!row || cancelled) return Promise.resolve();
              return read(row).then(function () {
                if (cancelled) return;
                over++;
                count();
                return next();
              });
            };
            return Promise.all([next(), next(), next(), next()]).then(function () {
              if (cancelled) return;
              settle(todo);
              // Those that need an answer first, among what may be hundreds.
              rows.sort(function (a, b) { return !!a.book - !!b.book; });
              draw();
            });
          });
        }).catch(function (err) {
          if (cancelled) return;
          if (err.status === 401 || err.message === 'signed-out') { handle(err); return; }
          trouble = err.message === 'terms declined' ? '同意使用條款後才可以繼續。' : '未能辨認圖片，請檢查網絡再試。';
          draw();
        });
      }

      /** Reads one picture, unless the reading has stopped: then it is only
       * made ready for the admin to say what it is. */
      function read(row) {
        return window.ShelfScan.prepare(row.file).then(function (photo) {
          row.thumb = window.ShelfScan.thumb(photo, 240);
          if (trouble) { row.state = coverStep('read', row.state); return; }
          return call('POST', '/api/recognize', { image: window.ShelfScan.jpeg(photo), covers: true }).then(function (seen) {
            row.state = coverStep('read', row.state);
            var got = seen.books[0];
            if (!got || seen.kind === 'spine') { row.note = '認不出是哪本書。'; return; }
            var isbn = Ean13.isbnFrom(got.isbn);
            var numbered = isbn && books.filter(function (b) { return b.isbn === isbn; });
            var match = numbered && numbered.length ? { sure: numbered.length === 1, rows: numbered } : window.matchBook(books, got, true);
            row.hits = match.rows;
            row.sure = match.sure && seen.kind === 'cover';
            row.note = !match.rows.length ? '這一頁找不到「' + (got.title || isbn) + '」。'
              : seen.kind !== 'cover' ? '這張看來不是封面。' : '';
          }, function (err) {
            row.state = coverStep('read', row.state);
            if (err.status === 502 || err.status === 400) { row.note = 'AI 讀不到這張圖片。'; return; }
            if (err.status === 401 || err.message === 'terms declined') throw err;
            // The day's limit or the network: the rest would fare the same.
            trouble = err.status === 429 ? '今天的 AI 辨認次數已用完。其餘的圖片，你可以自己選擇是哪本書，或明天再試。'
              : 'AI 辨認中斷了。其餘的圖片，你可以自己選擇是哪本書，或稍後再試。';
          });
        }, function () {
          row.state = coverStep('unreadable', row.state);
          row.error = '打不開這張圖片，請用 JPEG 或 PNG 檔案。';
        });
      }

      /** Chooses the books that are certain, each for one picture only. */
      function settle(read) {
        read.forEach(function (row) {
          if (row.state !== 'check' || !row.sure) return;
          var other = rival(row.hits[0], row);
          if (other) row.note = other.file.name + ' 也是這本書。';
          else row.book = row.hits[0];
        });
      }

      /* ---- checking them ---- */

      function nameOf(book) {
        return BookUrl.titleOf(book) + (book.subtitle ? ' ' + book.subtitle : '');
      }

      function factsOf(book) {
        return [book.authors, book.year, book.isbn].filter(Boolean).join(' · ');
      }

      function rowHtml(row) {
        var book = row.book;
        return '<img src="' + row.thumb + '" alt="">' +
          '<div><span class="mk-faint">' + esc(row.file.name) + '</span>' +
          (book
            ? '<strong>' + esc(nameOf(book)) + '</strong><span class="mk-faint">' + esc(factsOf(book)) + '</span>' +
              (book.has_cover ? '<span class="mk-faint">會換掉現有的封面</span>' : '') +
              '<button class="linkish mk-quiet" type="button" data-not>不是這本</button>'
            : (row.note ? '<span>' + esc(row.note) + '</span>' : '') +
              '<select aria-label="' + esc(row.file.name) + ' 是哪本書">' + optionsHtml(row) + '</select>' +
              '<input type="search" autocomplete="off" placeholder="輸入書名或 ISBN 尋找" aria-label="尋找 ' + esc(row.file.name) + ' 的書">') +
          '</div>';
      }

      function optionsHtml(row) {
        return '<option value="">' + (row.hits.length ? '請選擇是哪本書' : '未選擇，不會上載') + '</option>' + row.hits.map(function (b, i) {
          var other = rival(b, row);
          return '<option value="' + i + '"' + (other ? ' disabled' : '') + '>' + esc(nameOf(b) + (factsOf(b) ? '（' + factsOf(b) + '）' : '') + (other ? '：已選 ' + other.file.name : '')) + '</option>';
        }).join('');
      }

      /** The books of the page with these words in the title, author or ISBN. */
      function search(words) {
        var want = window.normalizeForRun(words);
        if (!want) return [];
        return books.filter(function (b) {
          return window.normalizeForRun([b.title, b.subtitle, b.parallel_title, b.authors, b.isbn].join(' ')).indexOf(want) !== -1;
        }).slice(0, 30);
      }

      function drawChecks() {
        var list = box.querySelector('.mk-covers');
        if (!list) return;
        var checks = of('check');
        list.innerHTML = checks.map(function (r) { return '<li>' + rowHtml(r) + '</li>'; }).join('');
        Array.from(list.children).forEach(function (li, i) {
          var row = checks[i];
          var not = li.querySelector('[data-not]');
          if (not) {
            not.addEventListener('click', function () {
              row.book = null;
              row.note = '';
              drawChecks();
              list.children[i].querySelector('select').focus();
            });
            return;
          }
          var select = li.querySelector('select');
          select.addEventListener('change', function () {
            row.book = row.hits[select.value] || null;
            drawChecks();
            (list.children[i].querySelector('[data-not]') || select).focus();
          });
          li.querySelector('input').addEventListener('input', function (e) {
            row.hits = search(e.target.value);
            select.innerHTML = optionsHtml(row);
            if (e.target.value.trim()) select.options[0].textContent = row.hits.length ? '找到 ' + row.hits.length + (row.hits.length === 30 ? ' 本或以上' : ' 本') + '，請選擇' : '這一頁沒有這本書';
          });
        });
        var send = box.querySelector('[data-send]');
        var n = toSend().length;
        send.hidden = !n;
        send.textContent = (of('saved').length ? '繼續上載 ' : '上載 ') + n + ' 張';
      }

      function draw() {
        var saved = of('saved');
        var wrong = of('wrong');
        var ready = of('ready');
        var checks = of('check');
        var unread = of('look');
        box.innerHTML = '<h2>' + (saved.length ? '已換上 ' + saved.length + ' 個封面' : '上載封面') + '</h2>' +
          (trouble ? '<p class="mk-wrong" role="alert">' + esc(trouble) + '</p>' : '') +
          (wrong.length ? '<details open><summary>沒有上載（' + wrong.length + '）</summary><ul class="mk-list">' + wrong.map(function (r) {
            return '<li><strong>' + esc(r.file.name) + '</strong><div class="mk-wrong">' + esc(r.error) + '</div></li>';
          }).join('') + '</ul></details>' : '') +
          (ready.length ? '<p>' + ready.length + ' 張已按檔案名稱的 ISBN 配對。</p>' : '') +
          (checks.length ? '<h3>請核對這 ' + checks.length + ' 張</h3><p class="mk-faint">按圖片找出的書，可能有錯。沒有選擇書的圖片不會上載。</p><ul class="mk-list mk-covers"></ul>' : '') +
          '<div class="mk-actions"><button class="btn primary" type="button" data-send></button>' +
          (unread.length ? '<button class="btn" type="button" data-look>再辨認 ' + unread.length + ' 張</button>' : '') +
          (saved.length ? '<button class="btn" type="button" data-done>完成</button>' : '<button class="btn ghost" type="button" data-cancel>取消</button>') + '</div>';
        var send = box.querySelector('[data-send]');
        send.hidden = !toSend().length;
        send.textContent = (saved.length ? '繼續上載 ' : '上載 ') + toSend().length + ' 張';
        send.addEventListener('click', upload);
        drawChecks();
        if (unread.length) box.querySelector('[data-look]').addEventListener('click', look);
        if (saved.length) box.querySelector('[data-done]').addEventListener('click', function () { location.reload(); });
        else box.querySelector('[data-cancel]').addEventListener('click', function () { done(p); });
      }

      /* Three at a time. A book that is refused is set aside; anything else that
         goes wrong, such as the network, stops it with the rest still to do. */
      function upload() {
        var todo = toSend();
        var at = 0;
        var over = 0;
        trouble = '';
        box.innerHTML = '<p role="status"></p><progress max="' + todo.length + '" value="0"></progress>';
        function count() {
          box.querySelector('[role=status]').textContent = '上載中… ' + over + ' / ' + todo.length;
          box.querySelector('progress').value = over;
        }
        count();
        function next() {
          var row = todo[at++];
          if (!row || trouble) return Promise.resolve();
          return window.ShelfScan.photo(row.file).then(function (photo) {
            var pixels = pixelsOf(photo.canvas);
            return coverJpegs(pixels, wholeOf(pixels));
          }).catch(function (err) {
            throw Object.assign(new Error(/too small/.test(err.message) ? '圖片太小。' : '打不開這張圖片，請用 JPEG 或 PNG 檔案。'), { status: 400 });
          }).then(function (jpegs) {
            return putCover('/api/books/' + encodeURIComponent(row.book ? row.book.id : row.isbn) + '/cover', Object.assign({ page: true }, jpegs), true);
          }).then(function () { row.state = coverStep('sent', row.state); }, function (err) {
            if ([400, 403, 404, 409, 413].indexOf(err.status) !== -1 && !/suspended|terms/.test(err.message)) {
              row.state = coverStep('refused', row.state);
              row.error = bookError(err.message);
            } else {
              trouble = err.status === 429 ? bookError(err.message)
                : err.message === 'terms declined' ? '同意使用條款後才可以繼續。' : '上載中斷，請檢查網絡再試。';
            }
          }).then(function () { over++; count(); return next(); });
        }
        Promise.all([next(), next(), next()]).then(draw);
      }

      look();
    }
  }

  /* For the member who added it, the admin of the page of its publisher or
     author, and the shop's. */
  function offerToCorrect(id, root, head) {
    var url = '/api/books/' + encodeURIComponent(id);
    call('GET', url).then(function (d) {
      var links = root.querySelector('.linkrow');
      if (!links) return;
      links.insertAdjacentHTML('beforeend', '<button class="btn" type="button">更正書目資料</button>');
      var open = links.lastChild;
      open.addEventListener('click', function () {
        open.hidden = true;
        head.insertAdjacentHTML('afterend', '<form class="mk mk-form mk-elsewhere mk-correct"><h2>更正書目資料</h2>' + bookFields(d.fields) +
          (d.isbn_fixed ? '<p class="mk-faint">ISBN 是這本書的網址，不能更改。如有錯誤，請寫信到 staff@justbooks.store。</p>' : '') +
          '<p class="mk-faint">更正會即時顯示，所有人都會看到。</p>' +
          '<div class="mk-actions"><button class="btn primary" type="submit">儲存</button><button class="btn ghost" type="button">取消</button></div></form>');
        var form = head.nextElementSibling;
        var submit = form.querySelector('[type=submit]');
        form.isbn.disabled = d.isbn_fixed;
        form.querySelector('[type=button]').addEventListener('click', function () { form.remove(); open.hidden = false; });
        form.addEventListener('submit', function (e) {
          e.preventDefault();
          var change = {};
          BOOK_FIELDS.forEach(function (k) {
            if (!form[k].disabled && form[k].value.trim() !== String(d.fields[k])) change[k] = form[k].value.trim();
          });
          submit.disabled = true;
          call('PATCH', url, change).then(function (now) {
            return showBook(now.path);
          }).catch(function (err) { submit.disabled = false; handle(err, form); });
        });
        form.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }, function () { /* not a book of theirs */ });
  }

  /* Buying is direct: the order is placed at once, then paid on its page. */
  /** Who pays for the parcel, and why, for the buyer of any copy. */
  var SHIPPING_NOTE = '運費由買家以順豐到付支付：賣家寄出時不用付運費，你到自提點取書時直接付給順豐，金額按順豐收費而定。書價不包括運費，本店也不會收取。';

  function askFor(c, host, b) {
    if (!signedIn()) { handle({ status: 401 }); return; }
    var p = c.price === null || c.price === undefined ? null : Number(c.price);
    var ask = p === null ? '確定要這本書？價錢未定，請之後在訊息中與賣家商討。'
      : p === 0 ? '確定索取這本免費的書？'
      : '確定以 ' + price(p) + ' 購買？' + (payOn ? '落單後請在 30 分鐘內以 FPS 付款。' : '');
    if (!confirm(ask + '運費另計，取書時以順豐到付支付。')) return;
    b.disabled = true;
    // With what the page shows, so an edit made since is not agreed to unseen.
    var seen = { price: p, condition: c.condition, note: c.note };
    call('POST', '/api/requests', { copy_id: c.id, seen: seen }).then(function (d) {
      location.hash = '#/request/' + encodeURIComponent(d.request.id);
    }, function (err) {
      b.disabled = false;
      if (/just changed this listing/.test((err && err.message) || '')) {
        handle(err); // an alert, so it is read before the page changes
        location.reload();
        return;
      }
      handle(err, host);
    });
  }

  /* A listing not finished yet: carried from 我的書架 to the book page, and
     kept while the seller is away adding the phone number that
     listing needs. Without it they came back to a page with no form, and
     what they had typed was gone. */
  var DRAFT = 'market.listDraft';

  function keepDraft(bookId, fields) {
    try { sessionStorage.setItem(DRAFT, JSON.stringify({ id: bookId, fields: fields || {} })); } catch (e) { /* private mode */ }
  }

  function takeDraft(ids) {
    try {
      var d = JSON.parse(sessionStorage.getItem(DRAFT) || 'null');
      if (!d || ids.indexOf(d.id) === -1) return null;
      sessionStorage.removeItem(DRAFT);
      return d.fields || {};
    } catch (e) { return null; }
  }

  /** Opens a book's page with the listing form ready, with any price noted before. */
  function openListing(bookId, askingPrice) {
    keepDraft(bookId, { price: typeof askingPrice === 'number' ? askingPrice : null });
    Nav.go(BookUrl.href({ id: bookId }));
  }

  function closeEdit(root) {
    root.querySelectorAll('.mk-edit').forEach(function (n) { n.remove(); });
  }

  /* The listing form under a copy's own row, one open at a time under `root`.
     `keep` says the page can reopen it from a draft, as the book page does. */
  function editCopy(root, row, c, keep, done, draft) {
    var open = row.querySelector('.mk-edit');
    closeEdit(root);
    if (open) return; // pressed again: closed
    var host = document.createElement('div');
    host.className = 'mk-edit';
    row.appendChild(host);
    listForm(host, c.book_id, draft || { price: c.price, condition: c.condition, note: c.note }, { copy: c, keep: keep, done: done });
  }

  /* Lists a copy, or with `edit` changes one already listed. `inside` is for
     a form opened within something else: `cancel` runs when it is closed, and
     `done`, if given, once the copy is listed, in place of a reload. The page
     with `done` keeps the form itself, so nothing is left in the draft. */
  function listForm(host, bookId, draft, edit, inside) {
    var drafts = edit ? edit.keep : !(inside && inside.done);
    loadMe().then(function () {
      host.innerHTML = '<form class="mk-form" id="mk-copy">' +
        '<label><span>價錢 (HK$)</span><input name="price" type="number" min="0" step="1" inputmode="decimal" placeholder="0 = 免費送出；留空 = 未定價"></label>' +
        '<label><span>書況</span><select name="condition"><option value="">未填</option>' +
        Object.keys(CONDITION).map(function (k) { return '<option value="' + k + '">' + CONDITION[k] + '</option>'; }).join('') +
        '</select></label>' +
        '<label><span>備註</span><textarea name="note" rows="2" maxlength="1000" placeholder="例如：有筆記、書腰齊全"></textarea></label>' +
        // Asked once, by the first book with a price: free books need no payout.
        '<div class="mk-payee" id="mk-payee" hidden><label><span>收款戶口名稱</span><input name="payout_name" maxlength="80" placeholder="銀行戶口上的英文名"></label>' +
        '<p class="mk-faint">須與銀行戶口姓名相同，只用於轉賬給你。書款會以 FPS 轉到你的手機號碼' + (me.phone ? ' ' + esc(me.phone) : '') + '。</p></div>' +
        '<p class="mk-faint">有人購買後，你會看到對方的順豐自提點，把書以順豐到付寄到那裏。運費由買家取書時支付，訂價時不用計入。</p>' +
        (edit ? '<div class="mk-actions"><button class="btn primary" type="submit">儲存</button><button class="btn ghost" type="button" data-cancel>取消</button></div></form>'
          : inside ? '<div class="mk-actions"><button class="btn primary" type="submit">放售</button><button class="btn ghost" type="button" data-cancel>取消</button></div></form>'
          : '<button class="btn primary" type="submit">放售</button></form>');
      var form = host.querySelector('#mk-copy');
      if (edit) form.querySelector('[data-cancel]').addEventListener('click', function () { host.remove(); });
      else if (inside) form.querySelector('[data-cancel]').addEventListener('click', function () { host.innerHTML = ''; inside.cancel(); });
      ['price', 'condition', 'note', 'payout_name'].forEach(function (k) {
        if (draft && draft[k] !== null && draft[k] !== undefined) form[k].value = draft[k];
      });
      var payee = form.querySelector('#mk-payee');
      function needsName() { return payOn && !me.payout && Number(form.price.value) > 0; }
      function showPayee() {
        payee.hidden = !needsName();
        form.payout_name.required = !payee.hidden;
      }
      form.price.addEventListener('input', showPayee);
      showPayee();
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        var name = form.payout_name.value.trim();
        var fields = {
          price: form.price.value === '' ? null : Number(form.price.value),
          condition: form.condition.value,
          note: form.note.value,
        };
        // With no phone yet, the listing is refused and they are sent to add
        // one; the name waits in the draft.
        var ready = needsName() && me.phone
          ? call('PATCH', '/api/me', { payout_fps: me.phone, payout_name: name }).then(function (d) { me = d.user; showPayee(); })
          : Promise.resolve();
        busy(form.querySelector('[type=submit]'), ready.then(function () {
          return edit ? call('PATCH', '/api/copies/' + encodeURIComponent(edit.copy.id), fields)
            : call('POST', '/api/copies', Object.assign({ book_id: bookId }, fields));
        })).then(function (d) {
          if (edit) { edit.done(d.copy); return; }
          if (inside && inside.done) { host.innerHTML = ''; inside.done(d); return; }
          host.innerHTML = '<p>已開始放售。</p>';
          setTimeout(function () { location.reload(); }, 1200);
        }, function (err) {
          if (drafts && (needsProfile(err) || (err && err.status === 401))) {
            keepDraft(bookId, Object.assign({ payout_name: name }, fields, edit ? { copy: edit.copy.id } : {}));
          }
          handle(err, form);
        });
      });
    }, function (err) {
      if (draft && !edit && drafts) keepDraft(bookId, draft);
      if (inside) inside.cancel();
      handle(err, host);
    });
  }

  /* ---------------------------------------------------------------- start */

  /* An invite that came back inside the sign-in link (see sendLink). */
  function inviteFromLink() {
    var params = new URLSearchParams(location.search);
    var code = params.get('invite');
    var nested = params.get('link') || params.get('continueUrl');
    if (!code && nested) {
      try { code = new URL(nested).searchParams.get('invite'); } catch (e) { /* not a URL */ }
    }
    if (code) keepInvite(code);
  }

  function init(manifest) {
    inviteFromLink();
    api = String((manifest && manifest.api) || '').replace(/\/$/, '');
    if (!ENABLED || !api) { ENABLED = false; updateMenu(); return Promise.resolve(); }
    updateMenu();
    document.addEventListener('visibilitychange', function () { if (!document.hidden) onReturn(); });
    var code = linkCode();
    if (!code) {
      if (signedIn()) loadMe().catch(function () {});
      // The app was closed while its reader fetched the code, and has opened
      // afresh on the front page: go back to where it is typed.
      else if (awaitedCode() && !location.hash && location.pathname === '/' &&
        (window.Capacitor || navigator.standalone || matchMedia('(display-mode: standalone)').matches)) {
        history.replaceState(null, '', '/#/signin');
      }
      checkNews();
      return Promise.resolve();
    }
    pendingApp = appLink(code);
    var email = localStorage.getItem(PENDING);
    if (email && !pendingApp) {
      return finishLink(email, code).then(afterSignIn, function (err) {
        history.replaceState(null, '', '/#/signin');
        alert(err.message);
      });
    }
    pendingCode = code;
    history.replaceState(null, '', '/#/signin-confirm');
    return Promise.resolve();
  }

  /* 我的書架 on the account. app.js owns the shelf; these only move it. */
  function account() {
    var s = session();
    return s && s.refreshToken ? s.email || 'signed-in' : null;
  }

  function shelfMerge(items) {
    return call('POST', '/api/me/shelf/merge', { items: items }).then(function (d) { return d.items || {}; });
  }

  function shelfGet() {
    return call('GET', '/api/me/shelf').then(function (d) { return d.items || {}; });
  }

  /** Downloads the shelf as the file that 批量新增 (renderList) reads. */
  function saveShelf(items) {
    var owned = Object.keys(items).map(function (id) {
      var p = items[id] && items[id].p;
      return { id: id, price: typeof p === 'number' ? p : null };
    });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify({ version: 2, owned: owned }, null, 2)], { type: 'application/json' }));
    a.download = 'my-bookshelf.json';
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  }

  function shelfPut(id, price) {
    return call('PUT', '/api/me/shelf/' + encodeURIComponent(id), { p: price });
  }

  function shelfDrop(id) {
    return call('DELETE', '/api/me/shelf/' + encodeURIComponent(id));
  }

  /** What a vision model sees in a photo, and the books it reads there: workers/search/recognize.js. */
  function recognize(jpeg) {
    return call('POST', '/api/recognize', { image: jpeg });
  }

  /**
   * Books the catalogue lacks, as Open Library has them, in the names addForm
   * uses: by { isbn } or { title, author, publisher }. workers/search/lookup.js
   * answers for English books and for members only. Any failure is an empty
   * list: the form can still be filled in by hand.
   *
   * One at a time, since a shelf may ask for dozens and Open Library allows
   * a few a second.
   */
  var looking = Promise.resolve();
  function lookup(query) {
    if (!signedIn()) return Promise.resolve([]);
    var params = new URLSearchParams();
    Object.keys(query).forEach(function (key) { if (query[key]) params.set(key, query[key]); });
    var answer = looking.then(function () {
      return call('GET', '/api/lookup?' + params.toString());
    }).then(function (d) { return d.books || []; }, function () { return []; });
    looking = answer;
    return answer;
  }

  /** Saves a new book as given, once the member has said it is none of those
   * like it. @returns Promise of its catalogue row, or null if they did not */
  function addBook(given) {
    return call('POST', '/api/books', Object.assign({ ask: true }, given)).then(function (d) {
      if (!d.similar) return d.book;
      return askSimilar(d.similar).then(function (add) {
        return add ? call('POST', '/api/books', given).then(function (saved) { return saved.book; }) : null;
      });
    });
  }

  window.Market = {
    recognize: recognize,
    sheet: sheet,
    lookup: lookup,
    addBook: addBook,
    addForm: addForm,
    countTrades: countTrades,
    checkNews: checkNews,
    init: init,
    account: function () { return ENABLED ? account() : null; },
    enabled: function () { return ENABLED; },
    me: loadMe,
    shelfMerge: shelfMerge,
    shelfGet: shelfGet,
    shelfPut: shelfPut,
    shelfDrop: shelfDrop,
    handles: handles,
    render: render,
    decorateDetail: decorateDetail,
    pageAdmin: pageAdmin,
    openListing: openListing,
    shelfChanged: function () { showSell(); },
    /** The book a photo led to: its page will offer to sell it. */
    photographed: function (id) { photographed = id; },
    /** A photo of a front cover, as a canvas, for the book it leads to; null for any other photo. */
    coverPhoto: function (canvas) { coverPhoto = canvas; },
    /** The listing form in `host`, for a page that stays as it is afterwards. */
    listHere: function (host, id, price, inside) { listForm(host, id, { price: price }, null, inside); },
    /** @returns Promise of the ids of the records this member is selling, as keys */
    selling: function () {
      return call('GET', '/api/me/copies').then(function (d) {
        var ids = {};
        (d.copies || []).forEach(function (c) { ids[c.book_id] = true; });
        return ids;
      });
    },
    /** Opens the camera, for the cover of a book on the shelf. */
    photographCover: function (id) { addCover(id, true, function () { /* shown by putCover() */ }); },
    COMMUNITY_DATASET: {
      id: 'community',
      title: '書友新增',
      shortTitle: '書友新增',
      description: '由書友在義守書店新增、目錄中原本沒有的書。',
      provider: '義守書店書友',
      region: '',
      sources: [],
    },
  };
})();
