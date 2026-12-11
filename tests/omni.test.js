// URL bar history filter: only matching rows, case-insensitive, best match
// first, and recent history for an empty query. No Electron needed.
'use strict';
const assert = require('assert');
const { search } = require('../lib/omni.js');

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
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].title, 'OAuth application authorized');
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
