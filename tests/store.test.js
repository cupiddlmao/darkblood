// The durability helpers: a broken write must not lose your data.
// Also covers scrubUrl: dropping OAuth secrets must leave a valid URL.
// Run with: npm test
const fs = require('fs'), os = require('os'), path = require('path');
const {
  writeFileAtomic, writeFileAtomicKeepBackup, readJsonFile, removeFileCopies, serializeFileOperations
} = require('../lib/store.js');
const { scrubUrl } = require('../lib/scrub-url.js');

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

writeFileAtomicKeepBackup(f, '[{"url":"previous"}]');
fs.writeFileSync(f + '.tmp', '[{"url":"interrupted"}]');
removeFileCopies(f);
check('explicit erase removes the primary, backup and interrupted write', ['', '.bak', '.tmp']
  .every((suffix) => !fs.existsSync(f + suffix)));
check('removing a missing set of copies succeeds', (() => { removeFileCopies(f); return true; })());

// ---------- scrubUrl: sensitive query params leave a valid URL behind ----------
// The old regex-and-patch implementation turned ?state=Y&code=X&foo=Z into
// ?state=Y?foo=Z, which is not a URL the browser can use.
const S = 'https://a.test/cb';
check('drops a lone sensitive param', scrubUrl(S + '?code=abc') === S);
check('drops a leading param', scrubUrl(S + '?code=abc&state=Y') === S + '?state=Y');
check('drops a middle param without breaking the query',
  scrubUrl(S + '?state=Y&code=abc&foo=Z') === S + '?state=Y&foo=Z');
check('drops a trailing param', scrubUrl(S + '?state=Y&token=abc') === S + '?state=Y');
check('drops every sensitive param',
  scrubUrl(S + '?code=1&token=2&access_token=3&refresh_token=4&id_token=5&session_state=6&state=Y') === S + '?state=Y');
check('is case-insensitive about the key', scrubUrl(S + '?Code=abc&state=Y') === S + '?state=Y');
check('leaves a URL with nothing sensitive untouched', scrubUrl(S + '?q=1&b=2') === S + '?q=1&b=2');
check('leaves a URL with no query untouched', scrubUrl(S) === S);
check('leaves non-URLs alone', scrubUrl('not a url') === 'not a url');
check('every scrubbed output parses as a URL', (() => {
  const cases = [
    S + '?code=abc',
    S + '?state=Y&code=abc&foo=Z',
    S + '?code=1&token=2&access_token=3&refresh_token=4&id_token=5&session_state=6'
  ];
  return cases.every((u) => {
    try { new URL(scrubUrl(u)); return true; } catch { return false; }
  });
})());

// A snapshot already reading the jar may finish, but must do so before
// privacy clear. A snapshot queued behind the clear reads only the new jar.
(async () => {
  const serial = serializeFileOperations();
  const writes = [];
  let release;
  let jar = ['old cookie'];
  const blocked = new Promise((resolve) => { release = resolve; });
  const stale = serial(async () => {
    const cookies = jar;
    await blocked;
    writes.push(cookies);
    writeFileAtomicKeepBackup(f, JSON.stringify(cookies));
  });
  const clear = serial(() => {
    jar = [];
    removeFileCopies(f);
  });
  const fresh = serial(() => {
    writes.push(jar);
  });
  release();
  await Promise.all([stale, clear, fresh]);
  check('queued snapshots cannot restore pre-clear cookies',
    JSON.stringify(writes) === '[["old cookie"],[]]' && !fs.existsSync(f) && !fs.existsSync(f + '.bak'));
  await serial(() => { throw new Error('fixture'); }).catch(() => {});
  check('a broken snapshot does not prevent a later clear', await serial(() => true));
})().catch((error) => {
  console.error(error);
  fail++;
}).finally(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(fail ? '\n' + fail + ' check(s) failed' : '\nall checks passed');
  process.exitCode = fail ? 1 : 0;
});
