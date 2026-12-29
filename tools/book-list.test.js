'use strict';

/* Reading a list of books: pasted, CSV or Excel. Run: npm run test:list */
const zlib = require('zlib');
const BookList = require('../site/book-list.js');
const Xlsx = require('../site/xlsx.js');

let failures = 0;
function check(name, ok, got) {
  if (!ok) failures++;
  console.log((ok ? 'PASS' : 'FAIL') + ' — ' + name + (ok ? '' : '\n       ' + JSON.stringify(got)));
}

let r = BookList.parse('書名\t作者\tISBN\t出版日期\t定價\n潮汐表\t周行、何立\t978-988-100-010-1\t2024/3/1\t98\n\n夜航\t\t\t2023年5月\t\n');
check('cells pasted from a spreadsheet', JSON.stringify(r.books) === JSON.stringify([
  { line: 2, title: '潮汐表', authors: '周行、何立', isbn: '978-988-100-010-1', year: '2024' },
  { line: 4, title: '夜航', year: '2023' },
]), r);
check('a collector\'s headings', JSON.stringify(BookList.parse('書名,出版社,作者／編者,ISBN,出版年月\n燈塔通訊 第 3 期,遠岸書屋,何立 主編,,2016-12\n').books) === JSON.stringify([
  { line: 2, title: '燈塔通訊 第 3 期', publisher: '遠岸書屋', authors: '何立 主編', year: '2016' },
]));
check('translators and others, from as many columns as there are', JSON.stringify(BookList.parse('書名,作者,譯者／編者等,插圖,內容簡介\n潮汐表,周行,王強 譯,何立 插圖,一本書\n').books) === JSON.stringify([
  { line: 2, title: '潮汐表', authors: '周行', contributors: '王強 譯；何立 插圖', description: '一本書' },
]));
check('columns that mean nothing are named', r.ignored.join() === '定價' && !r.error, r);
r = BookList.parse('\uFEFFTitle,Author(s),Language\r\n"Tides, a ""memoir""\nin parts","Chow, Hang",English\r\n');
check('a CSV file with quoted cells', r.books.length === 1 && r.books[0].title === 'Tides, a "memoir"\nin parts' && r.books[0].authors === 'Chow, Hang' && r.books[0].language === 'en', r);
check('an ISBN column by its full name', BookList.parse('ISBN-13,書名\n1,甲').books[0].isbn === '1');
check('a list without headings is not guessed at', BookList.parse('潮汐表,周行\n夜航,何立').error === 'headings');
check('nothing', BookList.parse(' \n').error === 'empty' && BookList.parse('書名\n').error === 'empty');
const big5 = Uint8Array.from([0xae, 0xd1, 0xa6, 0x57]);
check('Big5, as Excel saves it', BookList.decode(big5.buffer) === '書名', BookList.decode(big5.buffer));
check('UTF-8 and UTF-16', BookList.decode(new TextEncoder().encode('書名').buffer) === '書名' &&
  BookList.decode(Uint8Array.from([0xff, 0xfe, 0xf8, 0x66, 0x0d, 0x54]).buffer) === '書名');
check('an ISBN the spreadsheet cut short', BookList.isbnLost('9.78988E+12') && !BookList.isbnLost('9789881000101'));

r = BookList.parse('義守書單\n\n編號,書名,ISBN,備註,狀態\n1,潮汐表,N.A.,缺封底，向阿明借,\n,,,,待查\n2,無,,,\n');
check('headings below the top, blanks said in words, and no private remarks', JSON.stringify(r.books) === '[{"line":4,"title":"潮汐表"},{"line":6,"title":"無"}]' && r.ignored.includes('備註'), r);

/* An .xlsx as Excel writes one: some files deflated, some not. */
function zip(files) {
  const parts = [];
  const list = [];
  let at = 0;
  for (const [name, text] of Object.entries(files)) {
    const deflated = name.includes('sheet');
    const data = deflated ? zlib.deflateRawSync(text) : Buffer.from(text);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(deflated ? 8 : 0, 10);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(at, 42);
    parts.push(head, Buffer.from(name), data);
    list.push(entry, Buffer.from(name));
    at += 30 + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(at, 16);
  return Uint8Array.from(Buffer.concat([...parts, ...list, end])).buffer;
}
const sheet = (rows) => '<worksheet><sheetData>' + rows + '</sheetData></worksheet>';
const file = zip({
  'xl/workbook.xml': '<workbook><workbookPr/><sheets><sheet name="書目 &amp; 其他" sheetId="1" r:id="rId2"/><sheet state="hidden" name="舊" sheetId="2" r:id="rId1"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Target="/xl/worksheets/sheet2.xml" Id="rId2"/></Relationships>',
  'xl/sharedStrings.xml': '<sst><si><t>書名</t></si><si><r><t xml:space="preserve">潮汐 </t></r><r><rPr/><t>&quot;表&quot;</t></r><rPh sb="0" eb="1"><t>ちょう</t></rPh></si><si/></sst>',
  'xl/styles.xml': '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="yyyy/m"/><numFmt numFmtId="165" formatCode="0 &quot;day&quot;"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="14"/></cellXfs></styleSheet>',
  'xl/worksheets/sheet1.xml': sheet(''),
  'xl/worksheets/sheet2.xml': sheet('<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>ISBN</t></is></c><c r="AA1" t="str"><f>"出版"&amp;"日期"</f><v>出版日期</v></c></row>' +
    '<row r="3" hidden="1"><c r="A3" t="s"><v>1</v></c><c r="B3" s="2"><v>9.789881000101E12</v></c><c r="C3" t="e"><v>#N/A</v></c><c r="D3" s="2"/><c r="AA3" s="1"><v>45352</v></c></row>'),
});
const waiting = Xlsx.read(file).then((sheets) => {
  const [s] = sheets;
  check('an Excel file: the sheets it shows', sheets.length === 1 && s.name === '書目 & 其他' && s.lines.length === 3 && s.hidden.join() === '3', sheets);
  check('its cells', s.lines[2][0] === '潮汐 "表"' && s.lines[2][1] === '9789881000101' && s.lines[2][2] === '' && s.lines[2][26] === '2024-03-01', s.lines[2]);
  r = BookList.parse(Xlsx.toText(s.lines));
  check('read as if pasted', JSON.stringify(r.books) === JSON.stringify([{ line: 3, title: '潮汐 "表"', isbn: '9789881000101', year: '2024' }]), r);
  return Xlsx.read(new TextEncoder().encode('書名,作者').buffer).then(() => false, () => true);
}).then((refused) => check('what is not one is refused', refused));

waiting.then(() => {
  console.log(failures ? '\n' + failures + ' failed' : '\nall passed');
  process.exit(failures ? 1 : 0);
});
