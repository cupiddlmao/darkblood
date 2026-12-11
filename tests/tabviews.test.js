// Bounds, owner map and URL rules for tab views. No Electron needed.
'use strict';
const assert = require('assert');
const { setOwner, ownerOf, forgetOwner, clampBounds, isUserScriptUrl, FullscreenState } = require('../lib/tabviews.js');

let passed = 0;
function ok(name, fn) {
  fn();
  passed++;
  console.log('ok   ' + name);
}

ok('a rect inside the window is kept', () => {
  assert.deepStrictEqual(clampBounds({ x: 10, y: 20, width: 300, height: 400 }, 800, 600),
    { x: 10, y: 20, width: 300, height: 400 });
});

ok('a rect is clipped to the window', () => {
  assert.deepStrictEqual(clampBounds({ x: 700, y: 500, width: 300, height: 300 }, 800, 600),
    { x: 700, y: 500, width: 100, height: 100 });
});

ok('a negative rect is clamped to zero', () => {
  assert.deepStrictEqual(clampBounds({ x: -40, y: -5, width: 100, height: 100 }, 800, 600),
    { x: 0, y: 0, width: 100, height: 100 });
});

ok('an empty rect becomes one pixel, never zero', () => {
  const b = clampBounds({ x: 0, y: 0, width: 0, height: 0 }, 800, 600);
  assert.strictEqual(b.width, 1);
  assert.strictEqual(b.height, 1);
});

ok('a missing rect is safe', () => {
  assert.deepStrictEqual(clampBounds(null, 800, 600), { x: 0, y: 0, width: 800, height: 600 });
});

ok('a fractional rect is rounded', () => {
  assert.deepStrictEqual(clampBounds({ x: 10.6, y: 20.4, width: 100.5, height: 200.6 }, 800, 600),
    { x: 11, y: 20, width: 101, height: 201 });
});

ok('the owner map finds the shell window', () => {
  const win = { isDestroyed: () => false };
  const contents = { id: 41 };
  setOwner(contents, win);
  assert.strictEqual(ownerOf(contents), win);
});

ok('a destroyed window is dropped from the owner map', () => {
  let dead = false;
  const win = { isDestroyed: () => dead };
  const contents = { id: 42 };
  setOwner(contents, win);
  dead = true;
  assert.strictEqual(ownerOf(contents), null);
  assert.strictEqual(ownerOf(contents), null);
});

ok('forgetOwner removes a page', () => {
  const win = { isDestroyed: () => false };
  const contents = { id: 43 };
  setOwner(contents, win);
  forgetOwner(contents);
  assert.strictEqual(ownerOf(contents), null);
});

ok('a userscript URL is recognised', () => {
  assert.strictEqual(isUserScriptUrl('https://example.com/a.user.js'), true);
  assert.strictEqual(isUserScriptUrl('http://example.com/x/y.USER.JS?x=1'), true);
});

ok('a normal page is not a userscript', () => {
  assert.strictEqual(isUserScriptUrl('https://example.com/a.js'), false);
  assert.strictEqual(isUserScriptUrl('file:///tmp/a.user.js'), false);
  assert.strictEqual(isUserScriptUrl('not a url'), false);
});

ok('fullscreen is off until a path enters it', () => {
  const f = new FullscreenState();
  assert.strictEqual(f.pageFull, false);
  assert.strictEqual(f.pageOwnsWindow(false), false);
});

ok('the window state is read live, never copied into the tracker', () => {
  const f = new FullscreenState();
  assert.strictEqual('windowFull' in f, false);
  assert.strictEqual(f.pageOwnsWindow(false), false);
});

ok('a page request hides the chrome and owns the window it raised', () => {
  const f = new FullscreenState();
  f.enterPage();
  assert.strictEqual(f.pageFull, true);
  assert.strictEqual(f.pageOwnsWindow(true), true);
});

ok('leaving the page clears the page state without any window event', () => {
  const f = new FullscreenState();
  f.enterPage();
  f.leavePage();
  assert.strictEqual(f.pageFull, false);
  assert.strictEqual(f.pageOwnsWindow(false), false);
});

ok('a page in a user-fullscreen window does not own it', () => {
  const f = new FullscreenState();
  f.setUserWindow(true);
  f.enterPage();
  assert.strictEqual(f.pageOwnsWindow(true), false);
  f.leavePage();
  assert.strictEqual(f.pageOwnsWindow(true), false);  // F11 still owns it
});

ok('F11 leaving the window ends the page fullscreen too', () => {
  const f = new FullscreenState();
  f.setUserWindow(true);
  f.enterPage();
  f.leaveWindow();
  assert.strictEqual(f.pageFull, false);
  assert.strictEqual(f.userWindowFull, false);
  assert.strictEqual(f.pageOwnsWindow(false), false);
});

ok('a page that raised the window leaves it on exit', () => {
  const f = new FullscreenState();
  f.enterPage();
  f.leavePage();
  assert.strictEqual(f.pageOwnsWindow(true), true);   // caller lowers the window
});

console.log('\nall checks passed');
