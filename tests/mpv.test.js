// mpv handoff: URL rules, argument parsing, and a detached spawn.
// The child process is faked: a real mpv must not open during a test run.
// Run with: npm test
const { EventEmitter } = require('events');
const {
  parseMpvArgs, isMpvUrl, isVideoFileUrl, usableVideoAddress, copyableVideoAddress,
  buildMpvArgv, openInMpv
} = require('../lib/mpv.js');

let fail = 0;
const check = (name, cond, extra) => {
  console.log((cond ? 'ok   ' : 'FAIL ') + name + (cond || !extra ? '' : ' — ' + extra));
  if (!cond) fail++;
};

// ---------- which addresses may go to mpv ----------
check('http is allowed', isMpvUrl('http://a.test/v.mp4'));
check('https is allowed', isMpvUrl('https://a.test/v.mp4'));
check('a normal port 443 is allowed', isMpvUrl('https://a.test:443/v.mp4'));
check('a normal port 80 is allowed', isMpvUrl('http://a.test:80/v.mp4'));
check('userinfo is refused', !isMpvUrl('https://user:pw@a.test/v.mp4'));
check('a username alone is refused', !isMpvUrl('https://user@a.test/v.mp4'));
check('an odd port is refused', !isMpvUrl('https://a.test:8080/v.mp4'));
check('blob is refused (page-only address)', !isMpvUrl('blob:https://a.test/1234'));
check('data is refused', !isMpvUrl('data:video/mp4;base64,AAAA'));
check('file is refused', !isMpvUrl('file:///tmp/v.mp4'));
check('an empty string is refused', !isMpvUrl(''));
check('a non-URL is refused', !isMpvUrl('not a url'));

// ---------- which links look like media files ----------
check('an .mp4 link is a video file', isVideoFileUrl('https://a.test/movie.mp4'));
check('a .webm link with a query is a video file', isVideoFileUrl('https://a.test/clip.webm?x=1'));
check('an .m3u8 link is a live stream', isVideoFileUrl('https://a.test/live/index.m3u8'));
check('a plain page is not a video file', !isVideoFileUrl('https://a.test/page.html'));
check('an odd port still fails for media', !isVideoFileUrl('https://a.test:9000/v.mp4'));

// ---------- what the menu offers ----------
check('a blob is skipped in favor of a real address',
  usableVideoAddress('blob:https://a.test/1', 'https://a.test/v.mp4') === 'https://a.test/v.mp4');
check('nothing usable when every address is a blob',
  usableVideoAddress('blob:https://a.test/1') === '');
check('a blob is never offered to copy',
  copyableVideoAddress('blob:https://a.test/1') === '');
check('an http address is offered to copy even on an odd port',
  copyableVideoAddress('blob:https://a.test/1', 'http://a.test:8080/v.mp4') === 'http://a.test:8080/v.mp4');

// ---------- command line ----------
check('extra arguments are split on spaces',
  JSON.stringify(parseMpvArgs('--fs --no-border')) === '["--fs","--no-border"]');
check('double quotes keep one argument together',
  JSON.stringify(parseMpvArgs('--title "my clip" --fs')) === '["--title","my clip","--fs"]');
check('empty extra arguments add nothing',
  JSON.stringify(parseMpvArgs('   ')) === '[]');
{
  const a = buildMpvArgv({ command: '/usr/bin/mpv', extraArgs: '--fs', url: 'https://a.test/v.mp4' });
  check('the command is the configured path', a.command === '/usr/bin/mpv');
  check('extra arguments come before the url',
    JSON.stringify(a.args) === '["--fs","https://a.test/v.mp4"]');
  const d = buildMpvArgv({ command: '', extraArgs: '', url: 'https://a.test/v.mp4' });
  check('an empty path falls back to mpv', d.command === 'mpv');
}

// ---------- the spawn itself ----------
function fakeSpawn(plan) {
  const calls = [];
  const fn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const child = new EventEmitter();
    child.unref = () => { child.unrefCalled = true; };
    setImmediate(() => child.emit(plan, plan === 'error' ? { code: 'ENOENT' } : undefined));
    return child;
  };
  return { fn, calls };
}

(async () => {
  {
    const spawn = fakeSpawn('spawn');
    const r = await openInMpv({ command: '/usr/bin/mpv', extraArgs: '--fs', url: 'https://a.test/v.mp4', spawn: spawn.fn });
    check('a working mpv reports success', r.ok === true);
    check('mpv is spawned detached', spawn.calls.length === 1 && spawn.calls[0].opts.detached === true);
    check('mpv does not share our output', spawn.calls[0].opts.stdio === 'ignore');
    check('the url is the last argument', spawn.calls[0].args[spawn.calls[0].args.length - 1] === 'https://a.test/v.mp4');
  }
  {
    const spawn = fakeSpawn('error');
    const r = await openInMpv({ command: '/nope/mpv', url: 'https://a.test/v.mp4', spawn: spawn.fn });
    check('a missing mpv reports failure', r.ok === false);
    check('the error names the missing path', /mpv not found at "\/nope\/mpv"/.test(r.error || ''), String(r.error));
  }
  {
    const spawn = () => { throw new Error('spawn exploded'); };
    const r = await openInMpv({ command: 'mpv', url: 'https://a.test/v.mp4', spawn });
    check('a throwing spawn is reported, not raised', r.ok === false && /spawn exploded/.test(r.error || ''));
  }
  // a real binary, so the detached spawn call itself is exercised
  {
    const r = await openInMpv({ command: '/bin/true', url: 'https://a.test/v.mp4', spawn: require('child_process').spawn });
    check('a real binary starts detached', r.ok === true, String(r.error));
    const miss = await openInMpv({ command: '/nonexistent/darkblood-mpv', url: 'https://a.test/v.mp4', spawn: require('child_process').spawn });
    check('a real missing binary reports the path', miss.ok === false && /darkblood-mpv/.test(miss.error || ''), String(miss.error));
  }

  console.log(fail ? `\n${fail} check(s) failed` : '\nall checks passed');
  process.exit(fail ? 1 : 0);
})();
