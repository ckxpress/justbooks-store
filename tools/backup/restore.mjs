#!/usr/bin/env node
/**
 * Turns a decrypted backup back into a database.
 *
 *   node tools/backup/restore.mjs <file.ndjson.gz> <new folder>
 *
 * It touches nothing live. In the folder it writes:
 *   members.db           the backup as an SQLite file, to look things up in
 *   sql/0001.sql …       the same for D1, to run in order on a NEW database
 *   firebase-users.json  the sign-ins, for `firebase auth:import`
 *
 * members.db is made by running those SQL files, and every row is then compared
 * with the backup, so a run that ends well is also a rehearsal of restoring it.
 * docs/recovery.md has the whole procedure. Needs Node 22.13 or later.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { searchText } from '../../workers/search/record.js';
import { FORMAT } from './export.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// D1 takes statements of up to 100 KB. A character is at most 3 bytes here
// (two of them make an emoji's 4), and a doubled quote only 2.
const PIECE = 15000;
const FILE_BYTES = 4e6;

const quote = (name) => '"' + name.replace(/"/g, '""') + '"';
function literal(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') return String(value);
  const text = "'" + String(value).replace(/'/g, "''") + "'";
  return text.includes('\0') ? '(' + text.split('\0').join("'||char(0)||'") + ')' : text;
}

/** `text` in pieces of at most PIECE characters, none cut through an emoji. */
function pieces(text) {
  const out = [];
  for (let from = 0; from < text.length;) {
    let to = Math.min(text.length, from + PIECE);
    if (to < text.length && /[\uD800-\uDBFF]/.test(text[to - 1])) to--;
    out.push(text.slice(from, to));
    from = to;
  }
  return out;
}

/** One row as statements D1 accepts: long texts are put in a piece at a time. */
export function insert(table, keys, row) {
  let room = PIECE;
  const later = [];
  const values = Object.entries(row).map(([column, value]) => {
    if (typeof value === 'string' && value.length > room) { later.push([column, value]); return "''"; }
    if (typeof value === 'string') room -= value.length;
    return literal(value);
  });
  if (later.length && !keys.length) throw new Error('a long text in a table without a primary key');
  const where = keys.map((k) => quote(k) + ' = ' + literal(row[k])).join(' AND ');
  return [
    'INSERT OR REPLACE INTO ' + quote(table) + ' (' + Object.keys(row).map(quote).join(', ') + ') VALUES (' + values.join(', ') + ');',
    ...later.flatMap(([column, value]) => pieces(value).map((piece) =>
      'UPDATE ' + quote(table) + ' SET ' + quote(column) + ' = ' + quote(column) + ' || ' + literal(piece) + ' WHERE ' + where + ';')),
  ];
}

/** A book and its entry in the search index, over one the database may have. */
function insertBook(row) {
  const same = 'SELECT rowid FROM books WHERE id = ' + literal(row.id);
  return [
    'DELETE FROM books_fts WHERE rowid = ' + row.rowid + ' OR rowid IN (' + same + ');',
    'DELETE FROM books WHERE id = ' + literal(row.id) + ';',
    ...insert('books', ['rowid'], row),
    'INSERT INTO books_fts (rowid, search) VALUES (' + row.rowid + ', ' + literal(searchText(row)) + ');',
  ];
}

const again = (sql) => sql.replace(/^CREATE\s+(UNIQUE\s+)?(TABLE|INDEX|VIEW)\s+(?!IF\s)/i, 'CREATE $1$2 IF NOT EXISTS ') + ';';

async function* linesOf(file) {
  const input = fs.createReadStream(file).pipe(zlib.createGunzip());
  for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) yield JSON.parse(line);
}

export async function restore(file, dir) {
  fs.mkdirSync(path.join(dir, 'sql'), { recursive: true, mode: 0o700 });
  if (fs.readdirSync(path.join(dir, 'sql')).length || fs.existsSync(path.join(dir, 'members.db'))) throw new Error(dir + ' is not empty');
  const db = new DatabaseSync(path.join(dir, 'members.db'));
  fs.chmodSync(path.join(dir, 'members.db'), 0o600);
  // The catalogue's own tables, which a new D1 has from tools/d1/import.sh.
  db.exec(fs.readFileSync(path.join(ROOT, 'tools/d1/schema.sql'), 'utf8'));
  db.exec('CREATE UNIQUE INDEX idx_id ON books(id);');

  let part = [];
  let bytes = 0;
  let files = 0;
  const flush = () => {
    if (!part.length) return;
    const sql = part.join('\n') + '\n';
    fs.writeFileSync(path.join(dir, 'sql', String(++files).padStart(4, '0') + '.sql'), sql, { mode: 0o600 });
    db.exec('BEGIN;' + sql + 'COMMIT;');
    part = [];
    bytes = 0;
  };
  // A row's statements stay in one file, so a file can be run again.
  const emit = (statements) => {
    for (const s of statements) { part.push(s); bytes += s.length; }
    if (bytes > FILE_BYTES) flush();
  };

  let head = null;
  let end = null;
  let rows = 0;
  const keys = new Map();
  const users = [];
  for await (const line of linesOf(file)) {
    if (!head) {
      if (line.backup !== FORMAT) throw new Error('not a backup this version can read');
      head = line;
      emit(head.schema.map((o) => again(o.sql)));
      flush();
      continue;
    }
    if (line.end) { end = line; continue; }
    if (!keys.has(line.t)) {
      keys.set(line.t, db.prepare('SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk').all(line.t).map((c) => c.name));
    }
    emit(line.t === 'books' ? insertBook(line.r) : insert(line.t, keys.get(line.t), line.r));
    if (line.t === 'users' && line.r.email && line.r.status !== 'deleted') {
      users.push({ localId: line.r.uid, email: line.r.email, emailVerified: true, disabled: line.r.status === 'suspended' });
    }
    rows++;
  }
  flush();
  if (!end || end.rows !== rows) throw new Error('the backup is cut short');

  // Every row, as the file has it.
  const counts = new Map();
  for await (const line of linesOf(file)) {
    if (!line.t) continue;
    counts.set(line.t, (counts.get(line.t) || 0) + 1);
    const where = keys.get(line.t).length ? keys.get(line.t) : Object.keys(line.r);
    const got = db.prepare('SELECT * FROM ' + quote(line.t) + ' WHERE ' + where.map((k) => quote(k) + ' IS ?').join(' AND '))
      .get(...where.map((k) => line.r[k]));
    if (!got || Object.keys(line.r).some((k) => got[k] !== line.r[k])) throw new Error('a row of ' + line.t + ' did not come back as it was');
  }
  for (const [table, n] of counts) {
    if (db.prepare('SELECT COUNT(*) AS n FROM ' + quote(table)).get().n !== n) throw new Error(table + ' does not have the rows it had');
  }
  db.close();
  fs.writeFileSync(path.join(dir, 'firebase-users.json'), JSON.stringify({ users }, null, 1) + '\n', { mode: 0o600 });
  return { at: head.at, rows, files, counts };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [file, dir] = process.argv.slice(2);
  if (!file || !dir) { console.error('usage: node tools/backup/restore.mjs <file.ndjson.gz> <new folder>'); process.exit(2); }
  try {
    const done = await restore(file, dir);
    console.log('Backup of ' + done.at + ': every row came back as it was.');
    for (const [table, n] of done.counts) console.log('  ' + String(n).padStart(8) + '  ' + table);
    console.log(done.files + ' SQL files for a new database in ' + path.join(dir, 'sql'));
  } catch (err) {
    console.error('✗ ' + err.message);
    process.exit(1);
  }
}
