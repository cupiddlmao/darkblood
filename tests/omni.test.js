// URL bar history filter: only matching rows, case-insensitive, best match
// first, and recent history for an empty query. No Electron needed.
'use strict';
const assert = require('assert');
const { search, inlineFill } = require('../lib/omni.js');

let passed = 0;
function ok(name, fn) {
  fn();
  passed++;
  console.log('ok   ' + name);
}

const history = [
  { url: 'https://dash.cloudflare.com/login/github?id=x', title: 'OAuth application authorized', ts: 1 },
  { url: 'https://accounts.google.com/v3/signin/accountchooser', title: 'Log in or sign up - OpenAI', ts: 2 },
  { url: 'https://plain.test/', title: 'No relation', ts: 3 },
  { url: 'https://example.test/ggd-page', title: 'GGD Page', ts: 4 },
  { url: 'https://third.test/x', title: 'A second GGD', ts: 5 }
];

ok('the typed text removes every non-matching row', () => {
  assert.deepStrictEqual(search(history, [], 'ggd').map((r) => r.title),
    ['GGD Page', 'A second GGD']);
});

ok('the filter ignores case in the title', () => {
  assert.deepStrictEqual(search(history, [], 'OAUTH').map((r) => r.title),
    ['OAuth application authorized']);
});

ok('the filter matches the URL as well as the title', () => {
  const out = search(history, [], 'DASH.CLOUDFLARE');
  assert.strictEqual(out[0].url, 'https://dash.cloudflare.com/');
  assert.strictEqual(out[1].title, 'OAuth application authorized');
});

ok('a match in the middle of a word still appears', () => {
  const out = search([{ url: 'https://x.test/', title: 'freecode', ts: 1 }], [], 'ggd');
  assert.deepStrictEqual(out, []);
  const hit = search([{ url: 'https://x.test/', title: 'xggdy', ts: 1 }], [], 'ggd');
  assert.strictEqual(hit.length, 1);
});

ok('an exact field is the first result', () => {
  const list = [
    { url: 'https://x.test/results?q=ggd', title: 'Search results', ts: 9 },
    { url: 'https://y.test/', title: 'ggd', ts: 1 }
  ];
  assert.strictEqual(search(list, [], 'ggd')[0].title, 'ggd');
});

ok('a title prefix beats a later word match, even when it is older', () => {
  const out = search(history, [], 'ggd');
  assert.strictEqual(out[0].title, 'GGD Page');
  assert.strictEqual(out[1].title, 'A second GGD');
});

ok('the newest entry does not outrank a better match', () => {
  const list = [
    { url: 'https://a.test/', title: 'ggd hit', ts: 10 },
    { url: 'https://b.test/', title: 'older ggd', ts: 1 }
  ];
  assert.strictEqual(search(list, [], 'ggd')[0].title, 'ggd hit');
});

ok('a bookmarked address appears once, as a bookmark', () => {
  const out = search(history,
    [{ url: 'https://example.test/ggd-page', title: 'GGD Page', ts: 9 }], 'ggd');
  const same = out.filter((r) => r.url === 'https://example.test/ggd-page');
  assert.strictEqual(same.length, 1);
  assert.strictEqual(same[0].type, 'bookmark');
});

ok('a bookmark can be the best match', () => {
  const out = search(history, [{ url: 'https://bm.test/', title: 'ggd', ts: 1 }], 'ggd');
  assert.strictEqual(out[0].title, 'ggd');
});

ok('an empty query shows recent history, newest first', () => {
  const out = search(history, [{ url: 'https://bm.test/', title: 'Bookmark', ts: 1 }], '');
  assert.deepStrictEqual(out.map((r) => r.title),
    ['A second GGD', 'GGD Page', 'No relation', 'Log in or sign up - OpenAI', 'OAuth application authorized']);
  assert.ok(out.every((r) => r.type === 'history'));
});

ok('the recent list repeats no address', () => {
  const out = search([
    { url: 'https://a.test/', title: 'old', ts: 1 },
    { url: 'https://a.test/', title: 'new', ts: 2 }
  ], [], '');
  assert.deepStrictEqual(out.map((r) => r.title), ['new']);
});

ok('the list is capped at eight rows', () => {
  const many = Array.from({ length: 20 }, (_, i) => ({
    url: 'https://x.test/' + i, title: 'ggd ' + i, ts: i
  }));
  assert.strictEqual(search(many, [], 'ggd').length, 8);
  assert.strictEqual(search(many, [], '').length, 8);
});

ok('surrounding spaces in the query are ignored', () => {
  assert.strictEqual(search(history, [], '  ggd  ').length, 2);
});

ok('bad input does not throw', () => {
  assert.deepStrictEqual(search(null, null, null), []);
  assert.deepStrictEqual(search([null, {}, { title: 'ggd' }], [null, {}], 'ggd'), []);
});

// ---------- inline completion ----------

const ggdRow = { type: 'history', title: 'GGD Page', url: 'https://example.test/ggd-page' };

ok('the fill adds the rest of the best title', () => {
  assert.strictEqual(inlineFill('ggd', [ggdRow]), ' Page');
});

ok('the fill follows the typed case', () => {
  assert.strictEqual(inlineFill('GG', [ggdRow]), 'D Page');
});

ok('the fill uses only the hostname when the title does not match', () => {
  assert.strictEqual(inlineFill('git', [{ title: 'Code', url: 'https://github.com/noah' }]),
    'hub.com');
});

ok('accepting the fill completes the text and leaves nothing more to fill', () => {
  const typed = 'gg';
  const filled = typed + inlineFill(typed, [ggdRow]);
  assert.strictEqual(filled, 'ggD Page');
  assert.strictEqual(inlineFill(filled, [ggdRow]), '');
});

ok('editing the typed part only changes the remainder', () => {
  assert.strictEqual(inlineFill('ggd', [ggdRow]), ' Page');
  assert.strictEqual(inlineFill('gg', [ggdRow]), 'D Page');
  assert.strictEqual(inlineFill('g', [ggdRow]), 'GD Page');
});

ok('an address, localhost or a path gets no fill', () => {
  assert.strictEqual(inlineFill('https://exa', [ggdRow]), '');
  assert.strictEqual(inlineFill('about:bl', [ggdRow]), '');
  assert.strictEqual(inlineFill('localhost:80', [{ title: 'localhost:8080' }]), '');
  assert.strictEqual(inlineFill('example.test/x', [{ title: 'example.test/x' }]), '');
});

ok('a row selected by keyboard gets no fill', () => {
  assert.strictEqual(inlineFill('ggd', [ggdRow], { selected: true }), '');
});

ok('a notice row gets no fill', () => {
  assert.strictEqual(inlineFill('ggd', [{ notice: 'No extension with that id' }]), '');
  assert.strictEqual(inlineFill('ggd', []), '');
});

// A site prefix should resolve to the most-used matching host, not the last URL.
const visitedSites = [
  { url: 'https://www.youtube.com/watch?v=older', title: 'Old video', ts: 1 },
  { url: 'https://www.youtube.com/feed/subscriptions', title: 'Subscriptions', ts: 2, visits: 3 },
  { url: 'https://youtubex.test/redirect', title: 'Unrelated recent page', ts: 20 },
  { url: 'https://www.youtube.com/watch?v=latest', title: 'Latest video', ts: 22 },
  { url: 'https://mail.google.com/mail/u/1/#inbox', title: 'Gmail account inbox', ts: 23 },
  { url: 'https://accounts.google.com/v3/signin?continue=mail.google.com', title: 'Login', ts: 24 }
];

ok('youtu prefers the most-visited YouTube host without a random video path', () => {
  const rows = search(visitedSites, [], 'youtu');
  assert.strictEqual(rows[0].url, 'https://www.youtube.com/');
  assert.strictEqual(inlineFill('youtu', rows), 'be.com');
  assert.ok(rows.some((row) => row.url.includes('/watch?v=latest')));
});

ok('mail.goo completes the actual mail hostname, not inbox or login URLs', () => {
  const rows = search(visitedSites, [], 'mail.goo');
  assert.strictEqual(rows[0].url, 'https://mail.google.com/');
  assert.strictEqual(inlineFill('mail.goo', rows), 'gle.com');
});

ok('when only the deep links compete, visit count wins a match tie', () => {
  const rows = search([
    { url: 'https://first.test/video', title: 'Video first', ts: 1, visits: 9 },
    { url: 'https://second.test/video', title: 'Video second', ts: 2 }
  ], [], 'video');
  assert.strictEqual(rows[0].title, 'Video first');
});

ok('an exact hostname wins over a longer, more-visited lookalike', () => {
  const rows = search([
    { url: 'https://example.test/', ts: 1 },
    { url: 'https://example.test.other.test/elsewhere', ts: 2, visits: 30 }
  ], [], 'example.test');
  assert.strictEqual(rows[0].url, 'https://example.test/');
  assert.strictEqual(inlineFill('example.test', rows), '');
});

ok('a site result retains the real web origin and does not copy its path or query', () => {
  const rows = search([
    { url: 'http://example.test:8181/a?next=abc', title: 'Example', ts: 1 }
  ], [], 'exam');
  assert.strictEqual(rows[0].url, 'http://example.test:8181/');
  assert.strictEqual(inlineFill('exam', rows), 'ple.test:8181');
});
