/**
 * The cells of an Excel file (.xlsx), read in the browser so that nobody has to
 * save their list as CSV first. Google Sheets and Numbers export the same
 * format. Only what a list of books needs: values as text, no charts, no
 * formulas, only what they last came to. Shared with Node for its test.
 *
 * An .xlsx is a zip of XML files. The browser inflates them; the XML is plain
 * enough, as every program writes it, to be read without a parser.
 */
(function (root) {
  'use strict';

  /** { name: () => Promise<text> } of the files in a zip. */
  function unzip(buffer) {
    var view = new DataView(buffer);
    var end = buffer.byteLength - 22;
    while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end--;
    if (end < 0) throw new Error('not an xlsx file');
    var files = {};
    var at = view.getUint32(end + 16, true);
    for (var n = view.getUint16(end + 10, true); n > 0; n--) {
      if (view.getUint32(at, true) !== 0x02014b50) throw new Error('not an xlsx file');
      var nameLength = view.getUint16(at + 28, true);
      var name = new TextDecoder().decode(new Uint8Array(buffer, at + 46, nameLength));
      files[name] = reader(buffer, view, view.getUint16(at + 10, true), view.getUint32(at + 20, true), view.getUint32(at + 42, true));
      at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    }
    return files;
  }

  function reader(buffer, view, method, size, header) {
    return function () {
      var start = header + 30 + view.getUint16(header + 26, true) + view.getUint16(header + 28, true);
      var stream = new Blob([new Uint8Array(buffer, start, size)]).stream();
      if (method === 8) stream = stream.pipeThrough(new DecompressionStream('deflate-raw'));
      return new Response(stream).text();
    };
  }

  var ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  function plain(xml) {
    return xml.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, function (all, hex, dec, name) {
      return name ? ENTITIES[name] || all : String.fromCodePoint(parseInt(hex || dec, hex ? 16 : 10));
    }).replace(/_x([0-9A-F]{4})_/gi, function (all, hex) { return String.fromCharCode(parseInt(hex, 16)); });
  }

  /** Every <name> in some XML: [{ attrs, inner }]. None of those read here holds another of its name. */
  function tags(xml, name) {
    var found = [];
    var each = new RegExp('<(?:\\w+:)?' + name + '(\\s(?:[^>"\']|"[^"]*"|\'[^\']*\')*?)?(?:/>|>([\\s\\S]*?)</(?:\\w+:)?' + name + '>)', 'g');
    for (var m; (m = each.exec(xml));) found.push({ attrs: m[1] || '', inner: m[2] || '' });
    return found;
  }
  function attr(tag, name) {
    var m = new RegExp('\\s' + name + '=(?:"([^"]*)"|\'([^\']*)\')').exec(tag.attrs);
    return m ? plain(m[1] === undefined ? m[2] : m[1]) : '';
  }
  /** The text in a string item, without the readings Japanese Excel keeps in <rPh>. */
  function textIn(xml) {
    return tags(xml.replace(/<(?:\w+:)?rPh\b[\s\S]*?<\/(?:\w+:)?rPh>/g, ''), 't').map(function (t) { return plain(t.inner); }).join('');
  }

  /** Which cell styles show a number as a date. */
  function dateStyles(xml) {
    var custom = {};
    tags(xml, 'numFmt').forEach(function (f) {
      custom[attr(f, 'numFmtId')] = /[ymd]/i.test(attr(f, 'formatCode').replace(/"[^"]*"|\\.|\[[^\]]*\]/g, ''));
    });
    var cells = tags(xml, 'cellXfs')[0];
    return cells ? tags(cells.inner, 'xf').map(function (xf) {
      var id = attr(xf, 'numFmtId');
      return id in custom ? custom[id] : (id >= 14 && id <= 17) || id === '22' || (id >= 27 && id <= 36) || (id >= 50 && id <= 58);
    }) : [];
  }

  function columnOf(ref) {
    var n = 0;
    for (var i = 0; i < ref.length && /[A-Z]/.test(ref[i]); i++) n = n * 26 + ref.charCodeAt(i) - 64;
    return n - 1;
  }

  function valueOf(cell, strings, dates, epoch) {
    var type = attr(cell, 't');
    if (type === 'inlineStr') return textIn(cell.inner);
    var v = tags(cell.inner, 'v')[0];
    if (!v || type === 'e') return '';
    if (type === 's') return strings[Number(v.inner)] || '';
    if (type === 'str' || type === 'd') return plain(v.inner);
    if (type === 'b') return v.inner === '1' ? 'TRUE' : 'FALSE';
    var n = Number(v.inner);
    if (isNaN(n)) return plain(v.inner);
    // As digits, whatever the column shows: 9.78988E+12 is a whole ISBN here.
    return dates[Number(attr(cell, 's') || 0)] ? new Date(epoch + Math.floor(n) * 86400000).toISOString().slice(0, 10) : String(n);
  }

  function sheetOf(name, xml, strings, dates, epoch) {
    var lines = [];
    var hidden = [];
    tags(xml, 'row').forEach(function (row) {
      var at = Number(attr(row, 'r')) - 1;
      if (!(at >= lines.length)) at = lines.length;
      while (lines.length < at) lines.push([]);
      var line = [];
      tags(row.inner, 'c').forEach(function (cell) {
        var ref = attr(cell, 'r');
        var i = ref ? columnOf(ref) : line.length;
        while (line.length < i) line.push('');
        line[i] = valueOf(cell, strings, dates, epoch);
      });
      lines.push(line);
      if (/^(1|true)$/.test(attr(row, 'hidden'))) hidden.push(lines.length);
    });
    return { name: name, lines: lines, hidden: hidden };
  }

  /**
   * The sheets the file shows, in order: [{ name, lines, hidden }]. `lines` are
   * cells as text, one for every row from the first, and `hidden` the numbers,
   * from 1, of rows a filter hides. Rejects what is not an .xlsx file.
   */
  function read(buffer) {
    return Promise.resolve().then(function () {
      var files = unzip(buffer);
      var get = function (name) { return files[name] ? files[name]() : Promise.resolve(''); };
      return Promise.all(['xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/sharedStrings.xml', 'xl/styles.xml'].map(get)).then(function (parts) {
        var book = parts[0];
        if (!book) throw new Error('not an xlsx file');
        var targets = {};
        tags(parts[1], 'Relationship').forEach(function (r) { targets[attr(r, 'Id')] = attr(r, 'Target'); });
        var strings = tags(parts[2], 'si').map(function (si) { return textIn(si.inner); });
        var dates = dateStyles(parts[3]);
        var pr = tags(book, 'workbookPr')[0];
        var epoch = pr && /^(1|true)$/.test(attr(pr, 'date1904')) ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
        return Promise.all(tags(book, 'sheet').filter(function (s) { return !/hidden/i.test(attr(s, 'state')); }).map(function (s) {
          var target = targets[attr(s, '\\w+:id')] || '';
          return get(target[0] === '/' ? target.slice(1) : 'xl/' + target).then(function (xml) {
            return sheetOf(attr(s, 'name'), xml, strings, dates, epoch);
          });
        }));
      });
    });
  }

  /** Those lines as cells copied from a spreadsheet are, for BookList.parse(). */
  function toText(lines) {
    var wide = lines.reduce(function (n, line) { return Math.max(n, line.length); }, 0);
    return lines.map(function (line) {
      var out = [];
      for (var i = 0; i < wide; i++) {
        var cell = line[i] || '';
        out.push(/[\t\r\n",;]/.test(cell) ? '"' + cell.replace(/"/g, '""') + '"' : cell);
      }
      return out.join('\t');
    }).join('\n');
  }

  var Xlsx = { read: read, toText: toText };
  if (typeof module !== 'undefined' && module.exports) module.exports = Xlsx;
  else root.Xlsx = Xlsx;
})(this);
