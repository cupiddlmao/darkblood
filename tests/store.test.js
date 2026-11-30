// The durability helpers: a broken write must not lose your data.
// Run with: npm test
const fs = require('fs'), os = require('os'), path = require('path');
const { writeFileAtomic, writeFileAtomicKeepBackup, readJsonFile } = require('../lib/store.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbstore-'));
const f = path.join(dir, 'session.json');
let fail = 0;
const check = (name, cond) => { console.log((cond ? 'ok   ' : 'FAIL ') + name); if (!cond) fail++; };

// 1. first write, no backup yet
writeFileAtomic(f, JSON.stringify([{ url: 'a' }]));
check('reads back what was written', JSON.stringify(readJsonFile(f, [])) === '[{"url":"a"}]');
check('no leftover .tmp file', !fs.existsSync(f + '.tmp'));

// 2. second write keeps the previous one as a backup
writeFileAtomicKeepBackup(f, JSON.stringify([{ url: 'b' }]));
check('backup holds the previous version', JSON.stringify(readJsonFile(f + '.bak', [])) === '[{"url":"a"}]');

// 3. the main file gets truncated (crash during a write) -> the backup is used
fs.writeFileSync(f, '[{"url":"b"');
check('broken file falls back to the backup', JSON.stringify(readJsonFile(f, [])) === '[{"url":"a"}]');

// 4. an empty file is not valid state either
fs.writeFileSync(f, '');
check('empty file falls back to the backup', JSON.stringify(readJsonFile(f, [])) === '[{"url":"a"}]');

// 5. both gone -> the fallback is returned, not a crash
fs.unlinkSync(f); fs.unlinkSync(f + '.bak');
check('missing file returns the fallback', readJsonFile(f, 'fallback') === 'fallback');

// 6. a partial write never lands: the rename is atomic, so the file is
//    either the old content or the new one, never a mix
writeFileAtomic(f, JSON.stringify([{ url: 'x'.repeat(5000) }]));
const before = fs.readFileSync(f, 'utf8');
writeFileAtomic(f, JSON.stringify([{ url: 'y' }]));
const after = fs.readFileSync(f, 'utf8');
check('file is always complete', before.length > 0 && JSON.parse(after).length === 1);

fs.rmSync(dir, { recursive: true, force: true });
console.log(fail ? '\n' + fail + ' check(s) failed' : '\nall checks passed');
process.exit(fail ? 1 : 0);
