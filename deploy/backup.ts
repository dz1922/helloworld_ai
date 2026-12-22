// Copy the relay's live database to <dir>/helloworld-YYYY-MM-DD.db (UTC date) and keep the newest 14.
//
//   node deploy/backup.ts <database> <dir>
//
// It runs while the relay writes. The database is in WAL mode, so its newest pages sit in the -wal file and a copy of
// the .db file alone is not a backup. VACUUM INTO writes one consistent snapshot of both. The live database is opened
// read-only, but SQLite still creates its -wal and -shm files when the relay is not running, so <database>'s folder
// must be writable. The copy is checked and synced under a dot name, then renamed, so a backup's name never holds a
// half-written file. Any failure exits non-zero.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const KEEP = 14;
const BACKUP = /^helloworld-\d{4}-\d{2}-\d{2}\.db$/;

const [database, dir] = process.argv.slice(2);
if (!database || !dir) {
  console.error('usage: node deploy/backup.ts <database> <dir>');
  process.exit(2);
}

const name = `helloworld-${new Date().toISOString().slice(0, 10)}.db`;
const partial = path.join(dir, `.${name}.partial`);
for (const file of fs.readdirSync(dir)) if (file.endsWith('.partial')) fs.rmSync(path.join(dir, file));

const live = new DatabaseSync(database, { readOnly: true, timeout: 10_000 });
live.prepare('VACUUM INTO ?').run(partial);
live.close();

const copy = new DatabaseSync(partial, { readOnly: true });
const { quick_check: check } = copy.prepare('PRAGMA quick_check').get() as { quick_check: string };
copy.close();
if (check !== 'ok') throw new Error(`${partial} fails quick_check: ${check}`);

const sync = (file: string) => {
  const fd = fs.openSync(file, 'r');
  fs.fsyncSync(fd);
  fs.closeSync(fd);
};
sync(partial); // VACUUM INTO does not sync its output
fs.renameSync(partial, path.join(dir, name));
sync(dir);

const backups = fs.readdirSync(dir).filter((file) => BACKUP.test(file)).sort().reverse();
for (const old of backups.slice(KEEP)) fs.rmSync(path.join(dir, old));
console.log(`backed up ${database} to ${path.join(dir, name)}; ${Math.min(backups.length, KEEP)} backups kept`);
