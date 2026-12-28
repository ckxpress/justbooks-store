'use strict';

/* Reading a publisher's list of books. Run: npm run test:list */
const BookList = require('../site/book-list.js');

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

console.log(failures ? '\n' + failures + ' failed' : '\nall passed');
process.exit(failures ? 1 : 0);
