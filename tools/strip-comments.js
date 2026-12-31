'use strict';

/**
 * Takes the comments that have lines to themselves out of the published copies
 * of the biggest scripts. Not a minifier, and nothing is needed to run the
 * site without it: site/ keeps its comments, and only publish-dir.sh runs this.
 *
 *   node tools/strip-comments.js _site
 *
 * It looks at how each line starts and does not parse the code. That is safe
 * because it gives up on a file with anything that can make a line of text
 * look like a comment:
 *
 *   - a backtick left once the comments are out, as a template can span lines;
 *   - a backslash at the end of a line, as a string can then go on;
 *   - a line end other than \n.
 *
 * It also gives up on a file with a licence or copyright notice anywhere, as a
 * notice can go on over lines that do not look like part of it.
 *
 * That leaves a comment that began after code. A // line inside one goes only
 * if it does not hold the end of it, and a block leaves an empty one behind, so
 * the comment around it still ends where it did. Every line keeps its number,
 * and those with code on them are not touched.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const FILES = ['app.js', 'market.js', 'shelf-scan.js', 'book-list.js'];

/**
 * A notice, wherever it is: the whole file stays. The word copyright counts
 * unless it is a property (rec.copyright) or the end of a name (buildCopyright).
 */
const NOTICE = /\/[/*]!|@(licen[sc]e|preserve)|SPDX-|(?<![\w$.])copyright|©|\(c\)\s*\d{4}|\blicen[sc]ed under\b|all rights reserved/i;

/** Comments that have to stay: what may be a notice, and what tools or browsers act on. */
const KEEP = /^\/[/*]\s*[!#]|^\/\/\/\s*<|@(license|licence|preserve|cc_on|ts-|__)|copyright|SPDX-|source(Mapping)?URL|\b(eslint|jshint|prettier|istanbul|c8)\b/i;

/** The source without them, or as it was if that is not surely the same program. */
function strip(source) {
  if (/[\r\u2028\u2029]/.test(source) || source.includes('\\\n')) return source;
  if (NOTICE.test(source)) return source;
  let out = '';
  let at = 0;
  while (at < source.length) {
    const newline = source.indexOf('\n', at);
    const end = newline === -1 ? source.length : newline;
    const line = source.slice(at, end);
    const text = line.trimStart();
    let kept = line;
    let next = end;
    // trimStart() also takes spaces that are not plain ones. Leave those lines.
    const start = /^[ \t]*$/.test(line.slice(0, line.length - text.length)) ? text.slice(0, 2) : '';
    if (start === '//') {
      if (!text.includes('*/') && !KEEP.test(text)) kept = '';
    } else if (start === '/*') {
      const open = end - text.length;
      // Inside another comment, the first two characters of this would end it.
      if (source[open + 2] === '/') return source;
      const close = source.indexOf('*/', open + 2);
      if (close === -1) return source;
      const after = source.indexOf('\n', close);
      next = after === -1 ? source.length : after;
      const block = source.slice(open, close + 2);
      const alone = /^[ \t]*$/.test(source.slice(close + 2, next));
      kept = alone && !KEEP.test(block) ? '/**/' + '\n'.repeat(block.split('\n').length - 1) : source.slice(at, next);
    }
    out += kept;
    if (next < source.length) out += '\n';
    at = next + 1;
  }
  return out.includes('`') ? source : out;
}

/** Whether it parses, as the plain script the pages load it as. */
function parses(source, name) {
  try {
    new vm.Script(source, { filename: name });
    return true;
  } catch (e) {
    return false;
  }
}

/** Rewrites the copies in `dir`. One that cannot be done is published as it is. */
function stripDir(dir) {
  return FILES.map((name) => {
    const file = path.join(dir, name);
    const source = fs.readFileSync(file, 'utf8');
    const out = strip(source);
    const done = out !== source && parses(out, name);
    if (done) fs.writeFileSync(file, out);
    return { name, done, before: Buffer.byteLength(source), after: Buffer.byteLength(done ? out : source) };
  });
}

module.exports = { FILES, strip, stripDir };

if (require.main === module) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('usage: strip-comments.js DIR');
    process.exit(1);
  }
  for (const { name, done, before, after } of stripDir(dir)) {
    if (done) console.log('comments out of ' + name + ': ' + before + ' → ' + after + ' bytes');
    else console.error('! ' + name + ' is published with its comments: see tools/strip-comments.js');
  }
}
