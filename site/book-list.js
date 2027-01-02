// @ts-check
/**
 * A list of books, a publisher's or a collector's, as it comes out of a spreadsheet: cells pasted
 * from Excel or Google Sheets, or a CSV file, the one the BookBuddy app exports among them. Turned into what
 * POST /api/publisher/books and POST /api/lists take. Shared with Node for its test.
 */
(function (root) {
  'use strict';

  /* What the first line may call each column, folded as in key() below. */
  var COLUMNS = {
    title: ['書名', '題名', '正題名', '書刊名', '名稱', '書籍名稱', '中文書名', 'title', 'booktitle'],
    subtitle: ['副題', '副書名', '副題名', '副標題', 'subtitle'],
    authors: ['作者', '著者', '作者譯者', '著譯者', '作者編者', '編者', '作者名稱', 'author', 'authors', 'authoreditor'],
    // Everyone else a cover names, with what they did: 李家真 譯註.
    contributors: ['譯者', '譯者編者', '譯者編者等', '譯者及編者', '編譯者', '譯註者', '翻譯', '翻譯者', '繪者', '插圖', '插畫', '其他作者', '其他貢獻者', 'translator', 'translators', 'illustrator', 'contributor', 'contributors'],
    publisher: ['出版社', '出版者', '出版商', '出版', '出版單位', '出版機構', 'publisher'],
    year: ['出版年份', '年份', '出版年', '出版年月', '出版日期', '出版日', '出版時間', 'year', 'yearpublished', 'date', 'datepublished', 'publicationdate', 'pubdate'],
    isbn: ['isbn', 'isbn13', '國際書號', '書號', '國際標準書號'],
    issn: ['issn', '國際標準期刊號', '期刊號'],
    series: ['叢書', '系列', '叢書名', 'series'],
    language: ['語言', '語文', 'language'],
    // Shown on the book's page. Not 備註 or notes: in people's own lists those
    // are remarks to themselves.
    description: ['簡介', '內容簡介', 'description']
  };
  var LANGUAGES = {
    中文: 'zh', 繁體中文: 'zh', 簡體中文: 'zh', 英文: 'en', 日文: 'ja', 韓文: 'ko', 法文: 'fr', 德文: 'de',
    chinese: 'zh', english: 'en', japanese: 'ja', korean: 'ko', french: 'fr', german: 'de'
  };

  /* The columns of BookBuddy's export that say more there than elsewhere. Whom
     it names in a column of their own is written as a cover would: 王強 譯.
     Its Notes, Category, and when, where and for how much a book was bought are
     the member's own business, and stay in the browser. */
  var BOOKBUDDY = { volume: 'volume', format: 'format', wishlist: 'wished', previouslyowned: 'gone', uploadedimageurl: 'picture' };
  var ROLES = { translator: '譯', editor: '編', illustrator: '插圖', photographer: '攝影', narrator: '口述' };
  /* Where the app keeps the photos its users take. Its other links are to shops'
     and libraries' pictures, which are not the member's to give. Also PHOTO in
     workers/search/covers.js. */
  var PHOTO = /^https?:\/\/s3\.amazonaws\.com\/kimicoapps-bookbuddy\/[\w-]{1,80}(\.\w{1,5})?$/;
  var UNKNOWN = /^(未知作者|unknown( author)?)$/i;

  /* What people put in a cell to say that there is nothing to put. */
  var NOTHING = /^(n\.a\.?|n\/a|[-—－]+|無)$/i;

  function key(text) { return String(text).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''); }

  function columnOf(cell) {
    var name = key(cell);
    return Object.keys(COLUMNS).filter(function (c) { return COLUMNS[c].indexOf(name) !== -1; })[0] || '';
  }

  /** The text of a file. Excel in Hong Kong and Taiwan saves "CSV" as Big5. */
  function decode(buffer) {
    var b = new Uint8Array(buffer);
    if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b);
    if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b);
    try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch (e) { return new TextDecoder('big5').decode(b); }
  }

  /** Lines of cells. A quoted cell may hold separators, line breaks and "". */
  function cells(text) {
    text = text.replace(/^\uFEFF/, '');
    var first = text.split(/\r?\n|\r/, 1)[0];
    var by = first.indexOf('\t') !== -1 ? '\t' : first.indexOf(',') === -1 && first.indexOf(';') !== -1 ? ';' : ',';
    var lines = [];
    var line = [];
    var cell = '';
    var quoted = false;
    for (var i = 0; i < text.length; i++) {
      var c = text[i];
      if (quoted) {
        if (c !== '"') cell += c;
        else if (text[i + 1] === '"') { cell += '"'; i++; }
        else quoted = false;
      } else if (c === '"' && !cell) quoted = true;
      else if (c === by) { line.push(cell); cell = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        lines.push(line.concat(cell));
        line = [];
        cell = '';
      } else cell += c;
    }
    lines.push(line.concat(cell));
    return lines;
  }

  /**
   * { books, ignored, error }: the books, each with the `line` it came from,
   * and the headings of columns that mean nothing here. `error` is 'empty', or
   * 'headings' when no column is said to be the title. `app` is 'bookbuddy' for
   * that app's export, whose books not in hand have `own: false`, and those
   * with a photo of the cover its address in `picture`.
   */
  function parse(text) {
    var lines = cells(text).map(function (line, i) {
      return { n: i + 1, cells: line.map(function (c) { return c.trim(); }) };
    }).filter(function (line) { return line.cells.some(Boolean); });
    if (!lines.length) return { books: [], ignored: [], error: 'empty' };
    // Some have a line or two above them, saying what the list is.
    var top = lines.slice(0, 10).findIndex(function (line) { return line.cells.map(columnOf).indexOf('title') !== -1; });
    if (top === -1) return { books: [], ignored: [], error: 'headings' };
    var keys = lines[top].cells.map(key);
    if (['title', 'previouslyowned', 'googlevolumeid'].every(function (k) { return keys.indexOf(k) !== -1; })) return bookBuddy(lines.slice(top + 1), keys);
    var columns = lines[top].cells.map(columnOf);
    var ignored = lines[top].cells.filter(function (c, i) { return c && !columns[i]; });
    var books = lines.slice(top + 1).map(function (line) {
      var book = { line: line.n };
      columns.forEach(function (column, i) {
        var value = line.cells[i];
        if (column === 'contributors' && value && book[column] && !NOTHING.test(value)) { book[column] += '；' + value; return; }
        if (!column || !value || book[column] || (column !== 'title' && NOTHING.test(value))) return;
        if (column === 'year') value = yearIn(value);
        if (column === 'language') value = languageIn(value);
        book[column] = value;
      });
      return book;
    }).filter(function (book) { return Object.keys(book).length > 1; });
    return { books: books, ignored: ignored, error: books.length ? '' : 'empty' };
  }

  /** parse() for the lines below the headings, `keys`, of BookBuddy's export. */
  function bookBuddy(lines, keys) {
    var columns = keys.map(function (k) { return BOOKBUDDY[k] || ROLES[k] || columnOf(k); });
    var seen = {};
    var books = [];
    lines.forEach(function (line) {
      var c = {};
      var people = [];
      columns.forEach(function (column, i) {
        var value = line.cells[i];
        if (!column || !value) return;
        if (!ROLES[keys[i]]) { c[column] = c[column] || value; return; }
        // Who reads an audiobook aloud did not make the book.
        if (keys[i] === 'narrator' && /audio/i.test(line.cells[keys.indexOf('format')] || '')) return;
        names(value).forEach(function (name) { people.push(name + ' ' + column); });
      });
      if (!c.title) return;
      var book = { line: line.n, title: c.title };
      // The volumes of a set can all have only its name.
      if (c.volume && c.series && key(c.title) === key(c.series)) book.title += ' ' + c.volume;
      if (c.subtitle) book.subtitle = c.subtitle;
      if (names(c.authors).length) book.authors = names(c.authors).join('、');
      if (people.length) book.contributors = people.join('；');
      if (c.publisher) book.publisher = c.publisher;
      if (c.year) book.year = yearIn(c.year);
      if (c.isbn) book.isbn = c.isbn;
      if (c.series) book.series = c.series;
      if (c.series && c.volume) book.volume = c.volume;
      if (c.language) book.language = languageIn(c.language);
      if (yes(c.wished) || yes(c.gone)) book.own = false;
      if (PHOTO.test(c.picture || '')) book.picture = c.picture;
      // Every copy has a line: two of a book are one here, in hand if either is.
      var isbn = (c.isbn || '').replace(/[^\dXx]/g, '');
      var id = isbn && key(book.title) + (isbn.length === 13 ? isbn.slice(3, 12) : isbn.slice(0, 9));
      if (id && seen[id]) {
        if (book.own !== false) delete seen[id].own;
        if (!seen[id].picture && book.picture) seen[id].picture = book.picture;
        return;
      }
      if (id) seen[id] = book;
      books.push(book);
    });
    return { app: 'bookbuddy', books: books, ignored: [], error: books.length ? '' : 'empty' };
  }

  function names(text) {
    return (text || '').split(/[,，、;；\n]/).map(function (n) { return n.trim(); }).filter(function (n) { return n && !UNKNOWN.test(n); });
  }
  function yes(cell) { return /^(1|true|yes)$/i.test(cell || ''); }
  function yearIn(value) { return (value.match(/(?:^|\D)(1[4-9]\d\d|20\d\d)(?!\d)/) || [0, value])[1]; }
  function languageIn(value) { return LANGUAGES[key(value)] || value.toLowerCase(); }

  /** Whether a spreadsheet has shown an ISBN as 9.78988E+12, its end lost. */
  function isbnLost(isbn) { return /^\d(\.\d+)?E\+?\d+$/i.test(isbn || ''); }

  /**
   * Whether nothing is left to send of a line, by what the API answered once
   * it was asked to save: the book is in the catalogue, or it was put with
   * those that wait for the shop. One waiting from before was not.
   * @param {import('../workers/search/states.js').Line} line
   */
  function settled(line) {
    switch (line.state) {
      case 'added': case 'have': case 'filled': return true;
      case 'waiting': return !!line.sent;
      default: return false;
    }
  }

  var BookList = { decode: decode, parse: parse, isbnLost: isbnLost, settled: settled };
  if (typeof module !== 'undefined' && module.exports) module.exports = BookList;
  else root.BookList = BookList;
})(this);
