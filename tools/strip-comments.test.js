'use strict';

/* The comments taken out of the published scripts. Run: npm run test:strip */
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');
const { FILES, strip, stripDir } = require('./strip-comments.js');

const ROOT = path.join(__dirname, '..');
let failures = 0;
function check(name, ok, got) {
  if (!ok) failures++;
  console.log((ok ? 'PASS' : 'FAIL') + ' — ' + name + (ok ? '' : '\n       ' + JSON.stringify(got)));
}
const is = (name, source, want) => { const got = strip(source); check(name, got === want, got); };
const stays = (name, source) => is(name, source, source);
const lines = (text) => text.split('\n').length;
const runs = (source) => vm.runInNewContext(source);

/* ---- what goes ---- */
is('a line, however far in, and its line end stays', 'a();\n  // one\n\t// two\nb();\n', 'a();\n\n\nb();\n');
is('a block, with a line for each it had', '  /**\n   * one\n   */\nb();\n', '/**/\n\n\nb();\n');
is('a block on one line, and spaces after it', '  /* one */ \t\nb();', '/**/\nb();');
is('at the end of a file, with or without a line end', 'a();\n// one', 'a();\n');
is('a block at the end too', 'a();\n/* one\n*/', 'a();\n/**/\n');
is('backticks in comments that go', '// `a`\n/* `b`\n   ` */\nc();\n', '\n/**/\n\nc();\n');
is('a block ends at the first end there is', '/* a /* b */\nc();\n/* d */\n', '/**/\nc();\n/**/\n');
is('// in a block, and /* after //', '/* a\n// b */\nc();\n// /* d\ne();\n', '/**/\n\nc();\n\ne();\n');
is('nothing', '', '');

/* ---- what stays ---- */
stays('a comment after code', "a(); // one\nb(); /* two */\nvar u = 'https://x'; /* three\n   four */\n");
stays('code after a block, on the line it ends', '/* one */ a();\n/* two\n*/ b();\n/* three */ // four\n');
stays('notices', '/*! one */\n//! two\n/* @license MIT */\n/** @preserve */\n// Copyright someone\n// SPDX-License-Identifier: MIT\n');
for (const [name, notice] of [
  ['/*! after code, with // lines and what looks like a block in it', 'a(); /*! @preserve one\n// two\n  /* three */\n'],
  ['/*! after code, and no other mark', 'a(); /*! one\n// two\n*/\n'],
  ['@preserve after code', 'a(); /* @preserve one\n// two\n*/\n'],
  ['@license further down a block after code', 'a(); /* one\n// two\n@license MIT */\n'],
  ['//! that goes on', '//! one\n// two\n'],
  ['@license that goes on', '// @license MIT\n// Permission is hereby granted\n//\n// two\n'],
  ['@licence', '// @licence MIT\n// two\n'],
  ['SPDX that goes on', '// SPDX-License-Identifier: MIT\n// two\n'],
  ['Copyright that goes on', '// Copyright 2026 someone\n// two\n'],
  ['copyright after code', 'a(); /* one\n// two\nCopyright someone */\n'],
  ['©', '// © someone\n// two\n'],
  ['(c) and a year', '// (c) 2026 someone\n// two\n'],
  ['Licensed under', '// Licensed under the MIT License\n// two\n'],
  ['All rights reserved', '// All rights reserved.\n// two\n'],
]) stays('a notice, and all else in its file: ' + name, '// top\n' + notice + '/* end */\nb();\n');
is('copyright as a property or in a name is not a notice', '// one\nif (!rec.copyright) rec.copyright = window.buildCopyright(rec);\n', '\nif (!rec.copyright) rec.copyright = window.buildCopyright(rec);\n');
is('nor is a parameter called c, or a licence that is only talked about', '// the Open Data License\nf(function (c) { return c; });\n', '\nf(function (c) { return c; });\n');
is('/// directives, and not other /// lines', '/// <reference path="./a.d.ts" />\n  ///<amd-module name="a" />\n/// one\na();\n', '/// <reference path="./a.d.ts" />\n  ///<amd-module name="a" />\n\na();\n');
stays('directives', "'use strict';\n// @ts-check\n//# sourceMappingURL=a.map\n//@ sourceURL=a.js\n/* eslint-disable */\n/*@cc_on a */\n/* @__PURE__ */\n#!x\n");
stays('a line indented with something else', '\u00a0// one\n\ufeff/* two */\n');

/* ---- a comment that began after code ---- */
stays('its end on a // line', 'a(); /* one\n// two */\nb();\n');
is('// lines in it', 'a(); /* one\n// two\n*/ b();\n', 'a(); /* one\n\n*/ b();\n');
const nested = "var r = 'a'; /* one\n  /* two */\nr += 'b'; /* three */\nr;";
is('what looks like a block in it still ends it', nested, "var r = 'a'; /* one\n/**/\nr += 'b'; /* three */\nr;");
check('and the code after it runs', runs(nested) === 'ab' && runs(strip(nested)) === 'ab');
const slash = "var r = 'a'; /* one\n/*/\nr += 'b'; /* two */\nr;";
stays('/*/ may be an end or a beginning', slash);
check('and is an end there', runs(slash) === 'ab');

/* ---- text that looks like comments: the whole file stays ---- */
for (const [name, source] of [
  ['in a template', '// top\nvar t = `\n// text\n/* text */\n`;\nt;'],
  ['a template that ends on such a line', '// top\nvar t = `\n// text`;\nt;'],
  ['a template in a template', '// top\nvar t = `${[1].map(function () { return `\n// text\n`; })}`;\nt;'],
  ['a string that goes on', "// top\nvar t = 'a\\\n// text\\\n/* text */';\nt;"],
]) {
  stays(name, source);
  check(name + ', it runs the same', runs(strip(source)) === runs(source) && /text/.test(runs(source)));
}
stays('a backtick in a comment after code, to be safe', '// top\na(); // `b`\n');
for (const [name, end] of [['\\r\\n', '\r\n'], ['\\r', '\r'], ['U+2028', '\u2028'], ['U+2029', '\u2029']]) stays('lines that end in ' + name, '// one' + end + 'a();\n// two\n');
stays('a block with no end', '// one\n/* two\na();\n');

/* ---- line ends that mean something ---- */
const returned = '(function () {\n  return\n  /* a */\n  1;\n})()';
check('a return before a comment returns nothing still', runs(returned) === undefined && runs(strip(returned)) === undefined);
const joined = 'var a = 1\n/* b\n*/\nvar c = 2\n// d\na + c';
check('statements without semicolons stay apart', runs(strip(joined)) === 3);

/* ---- the site's own ---- */
const read = (name) => fs.readFileSync(path.join(ROOT, 'site', name), 'utf8');
const bytes = { before: 0, after: 0, brBefore: 0, brAfter: 0 };
for (const name of FILES) {
  const source = read(name);
  const out = strip(source);
  let error = null;
  try { new vm.Script(out, { filename: name }); } catch (e) { error = e.message; }
  // Unchanged means something above made it give up: most likely a backtick in
  // a comment after code. Put that comment on a line of its own.
  check(name + ' is smaller, and parses', out !== source && out.length < source.length * 0.95 && !error, [source.length, out.length, error]);
  const was = source.split('\n');
  const now = out.split('\n');
  const changed = now.filter((line, i) => line !== was[i] && line !== '' && line !== '/**/');
  check(name + ' has every line where it was', now.length === was.length && !changed.length, [lines(source), lines(out), changed.slice(0, 3)]);
  check(name + ' is not changed by a second time', strip(out) === out);
  bytes.before += Buffer.byteLength(source);
  bytes.after += Buffer.byteLength(out);
  bytes.brBefore += zlib.brotliCompressSync(source).length;
  bytes.brAfter += zlib.brotliCompressSync(out).length;
}
console.log('       ' + JSON.stringify(bytes));

/** A script as Node loads it, from its text. */
const load = (source) => { const module = { exports: {} }; vm.runInThisContext('(function (module) {' + source + '\n})')(module); return module.exports; };
const lists = [read('book-list.js'), strip(read('book-list.js'))].map(load);
const pasted = '書名\t作者\tISBN\t出版日期\t定價\n潮汐表\t周行、何立\t978-988-100-010-1\t2024/3/1\t98\n';
const parsed = lists.map((l) => JSON.stringify(l.parse(pasted)));
check('book-list.js reads a list the same', parsed[0] === parsed[1] && JSON.parse(parsed[1]).books.length === 1, parsed);
const scans = [read('shelf-scan.js'), strip(read('shelf-scan.js'))].map(load);
const steps = scans.map((s) => JSON.stringify([s.STEPS, s.START, s.EVENTS, s.on('book', 'save', ''), s.on('view', 'cut', 'busy')]));
check('shelf-scan.js takes the same steps', steps[0] === steps[1] && steps[1].includes('strips'), steps);

/* ---- in a directory ---- */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strip-'));
try {
  for (const name of FILES) fs.copyFileSync(path.join(ROOT, 'site', name), path.join(dir, name));
  fs.writeFileSync(path.join(dir, 'other.js'), '// one\n');
  fs.writeFileSync(path.join(dir, 'market.js'), '// one\nvar = ;\n');
  const done = stripDir(dir).filter((f) => f.done).map((f) => f.name);
  const at = (name) => fs.readFileSync(path.join(dir, name), 'utf8');
  check('the copies are rewritten, and no other file', done.join() === 'app.js,shelf-scan.js,book-list.js' && at('app.js') === strip(read('app.js')) && at('other.js') === '// one\n', done);
  check('one that would not parse stays as it is', at('market.js') === '// one\nvar = ;\n');
  fs.unlinkSync(path.join(dir, 'app.js'));
  let missing = false;
  try { stripDir(dir); } catch (e) { missing = e.code === 'ENOENT'; }
  check('one that is not there stops the publishing', missing);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

const publish = fs.readFileSync(path.join(__dirname, 'publish-dir.sh'), 'utf8');
const [copied, stripped, stamped] = ['cp -p "$f"', 'node tools/strip-comments.js "$DEST"', 'STAMP=$('].map((s) => publish.indexOf(s));
check('publish-dir.sh does it to the copies, before it names the cache', copied > 0 && stripped > copied && stamped > stripped, [copied, stripped, stamped]);

console.log(failures ? '\n' + failures + ' failed' : '\nall good');
process.exit(failures ? 1 : 0);
