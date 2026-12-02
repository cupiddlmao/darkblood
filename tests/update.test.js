// The update check: version comparison and how GitHub answers are read.
// The network is replaced by a fake fetch, so this runs offline.
// Run with: npm test
const { checkForUpdate, isNewerVersion } = require('../lib/update.js');

let fail = 0;
const check = (name, cond) => { console.log((cond ? 'ok   ' : 'FAIL ') + name); if (!cond) fail++; };

// a fetch that answers with the given status and JSON body
const fakeFetch = (status, body) => async () => ({
  status,
  ok: status >= 200 && status < 300,
  json: async () => body
});
const release = (tag) => ({ tag_name: tag, html_url: 'https://github.com/cupiddlmao/darkblood/releases/tag/' + tag });

(async () => {
  check('newer patch is an update', isNewerVersion('v0.1.1', '0.1.0'));
  check('newer minor is an update', isNewerVersion('v0.2.0', '0.1.9'));
  check('newer major is an update', isNewerVersion('v1.0.0', '0.9.9'));
  check('same version is not an update', !isNewerVersion('v0.1.0', '0.1.0'));
  check('older version is not an update', !isNewerVersion('v0.1.0', '0.2.0'));
  check('compares numerically, not as text', isNewerVersion('v0.10.0', '0.9.0'));
  check('garbage tag is never an update', !isNewerVersion('latest', '0.1.0'));

  const up = await checkForUpdate({ fetch: fakeFetch(200, release('v0.2.0')), current: '0.1.0' });
  check('reports an available update', up.available === true && up.latest === '0.2.0' && up.error === null);
  check('links to the release page', up.url === 'https://github.com/cupiddlmao/darkblood/releases/tag/v0.2.0');

  const same = await checkForUpdate({ fetch: fakeFetch(200, release('v0.1.0')), current: '0.1.0' });
  check('same version reports up to date', same.available === false && same.latest === '0.1.0');

  const none = await checkForUpdate({ fetch: fakeFetch(404, { message: 'Not Found' }), current: '0.1.0' });
  check('no release published is an error, not a crash', none.available === false && /No release/.test(none.error));

  const down = await checkForUpdate({ fetch: fakeFetch(503, {}), current: '0.1.0' });
  check('server error is reported', down.available === false && /HTTP 503/.test(down.error));

  const offline = await checkForUpdate({ fetch: async () => { throw new Error('net::ERR_INTERNET_DISCONNECTED'); }, current: '0.1.0' });
  check('offline is reported', offline.available === false && /Could not check GitHub/.test(offline.error));

  const odd = await checkForUpdate({ fetch: fakeFetch(200, { tag_name: 'nightly' }), current: '0.1.0' });
  check('unrecognised tag is reported', odd.available === false && /unrecognised/.test(odd.error));

  const badUrl = await checkForUpdate({ fetch: fakeFetch(200, { tag_name: 'v0.2.0', html_url: 'https://evil.example/x' }), current: '0.1.0' });
  check('only github.com release links are used', badUrl.url.startsWith('https://github.com/'));

  console.log(fail ? '\n' + fail + ' check(s) failed' : '\nall checks passed');
  process.exit(fail ? 1 : 0);
})();
