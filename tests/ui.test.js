// End-to-end UI smoke test: starts the real app headless, drives it over the
// DevTools protocol, and checks the Bookmarks and Downloads side panels.
// Run with: npm run test:ui   (needs Node 22+ for the global WebSocket)
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { startProxy } = require('./proxy-server.js');

const ROOT = path.join(__dirname, '..');
const launcher = process.env.DB_TEST_LAUNCHER;
const electron = launcher || require('electron');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fail = 0;
const check = (name, cond, extra) => {
  console.log((cond ? 'ok   ' : 'FAIL ') + name + (cond || !extra ? '' : ' — ' + extra));
  if (!cond) fail++;
};

// A tiny valid PDF, with a real xref table so Chromium's viewer accepts it.
function makePdf(text = 'PDF test') {
  const stream = `BT /F1 24 Tf 20 100 Td (${text}) Tj ET`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  ];
  let out = '%PDF-1.4\n';
  const offsets = [0];
  objs.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) out += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out);
}

if (typeof WebSocket !== 'function') {
  console.error('test:ui needs Node 22 or newer (global WebSocket)');
  process.exit(1);
}

// PNG size from the IHDR chunk: width at 16, height at 20 (big endian)
function pngSize(file) {
  const b = fs.readFileSync(file);
  if (b.length < 24 || b.slice(0, 8).toString('hex') !== '89504e470d0a1a0a') return null;
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function targetList(port) {
  const r = await fetch(`http://127.0.0.1:${port}/json/list`);
  return r.json();
}

async function waitFor(fn, timeout = 10000, step = 150) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
      last = v;
    } catch (e) { last = e; }
    await sleep(step);
  }
  return last;
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let seq = 0;
    const pending = new Map();
    ws.onopen = () => {
      const send = (method, params) => new Promise((res, rej) => {
        const id = ++seq;
        if (ws.readyState !== WebSocket.OPEN) return rej(new Error('CDP target closed'));
        const timer = setTimeout(() => {
          pending.delete(id);
          rej(new Error('CDP request timed out: ' + method));
        }, 15000);
        pending.set(id, { res, rej, timer });
        ws.send(JSON.stringify({ id, method, params: params || {} }));
      });
      resolve({
        send,
        eval(expression) {
          return send('Runtime.evaluate', {
            expression, returnByValue: true, awaitPromise: true, userGesture: true
          }).then((r) => {
            if (r && r.exceptionDetails) {
              throw new Error(r.exceptionDetails.exception?.description || 'page exception');
            }
            return r && r.result ? r.result.value : undefined;
          });
        },
        close() { try { ws.close(); } catch {} }
      });
    };
    ws.onerror = () => reject(new Error('CDP socket failed'));
    ws.onclose = () => {
      const error = new Error('CDP target closed');
      reject(error);
      for (const p of pending.values()) { clearTimeout(p.timer); p.rej(error); }
      pending.clear();
    };
    ws.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      const p = m.id && pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) return p.rej(new Error(m.error.message));
      p.res(m.result);
    };
  });
}

async function waitTarget(port, needle, timeout = 12000) {
  let hit = null;
  await waitFor(async () => {
    const list = await targetList(port);
    hit = list.find((t) => t.url.includes(needle));
    return !!hit;
  }, timeout);
  return hit;
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dbui-'));
  const config = path.join(tmp, 'config');
  const home = path.join(tmp, 'home');
  const profile = path.join(config, 'darkblood-browser');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  // screenshots go to the test profile, not the real Pictures folder
  const shotDir = path.join(tmp, 'shots');
  // the app must keep the download in this test profile, not hand it to AB DM
  fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({
    downloadsUseAbd: false, screenshotDir: shotDir
  }));
  // Test extensions load through the app's normal startup directory. This
  // keeps the fixture loading out of the shipped main and preload code.
  const fixtureDir = path.join(profile, 'extensions');
  fs.mkdirSync(fixtureDir, { recursive: true });
  for (const name of ['ext-popup', 'ext-window', 'ext-proxy']) {
    fs.cpSync(path.join(ROOT, 'tests', 'fixtures', name), path.join(fixtureDir, name), { recursive: true });
  }

  const testPage = '<!doctype html><title>UI Test Page</title><h1>UI Test Page</h1>';
  const blob = Buffer.alloc(100 * 1024, 7);
  const pdf = makePdf();
  // a real 1 s WebM clip, so the display-sleep check plays actual video;
  // skipped when ffmpeg is not installed
  const clipFile = path.join(tmp, 'clip.webm');
  await new Promise((resolve) => {
    const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi',
      '-i', 'testsrc=size=160x120:rate=10', '-t', '1', '-c:v', 'libvpx', '-b:v', '150k', clipFile]);
    ff.on('close', resolve);
    ff.on('error', resolve);
  });
  const originHits = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Fixture Site Home</title><h1>Fixture Site Home</h1>');
    } else if (req.url === '/page.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(testPage);
    } else if (req.url === '/file.bin') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': blob.length });
      res.end(blob);
    } else if (req.url === '/file2.bin') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': blob.length });
      res.end(blob);
    } else if (req.url === '/private.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Private Test Page</title><h1>Private Test Page</h1>');
    } else if (req.url === '/sample.pdf') {
      res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': pdf.length });
      res.end(pdf);
    } else if (req.url.startsWith('/proxy-target.html')) {
      originHits.push({ url: req.url, at: Date.now() });
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end('<!doctype html><title>DIRECT</title><h1>DIRECT</h1><p>origin server</p>');
    } else if (req.url.startsWith('/auth-target.html')) {
      originHits.push({ url: req.url, at: Date.now() });
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end('<!doctype html><title>DIRECT</title><h1>DIRECT</h1><p>origin server</p>');
    } else if (req.url === '/login.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Login Page</title>' +
        '<form><input name="email" type="email" autocomplete="username">' +
        '<input name="password" type="password" autocomplete="current-password">' +
        '<button>Sign in</button></form>');
    } else if (req.url === '/tall.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Tall Page</title><body style="margin:0">' +
        '<div style="height:3000px;background:linear-gradient(#123,#abc)"></div></body>');
    } else if (req.url === '/drop.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Drop Page</title><body style="margin:0">' +
        '<div id="zone" style="height:80px">zone</div><div id="log"></div>' +
        '<script>' +
        'const z = document.getElementById("zone");' +
        'z.addEventListener("dragover", (e) => e.preventDefault());' +
        'z.addEventListener("drop", (e) => { e.preventDefault(); ' +
        'document.getElementById("log").textContent = "zone:" + e.dataTransfer.files.length; });' +
        '</script></body>');
    } else if (req.url === '/fs.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Fullscreen Page</title><body style="margin:0">' +
        '<h1>fs</h1></body>');
    } else if (req.url === '/video.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Video Test Page</title>' +
        '<video id="v" src="/clip.webm" autoplay muted loop playsinline></video>');
    } else if (req.url === '/clip.webm') {
      let data;
      try { data = fs.readFileSync(clipFile); } catch { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': 'video/webm', 'content-length': data.length });
      res.end(data);
    } else if (req.url === '/sample.user.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(
        '// ==UserScript==\n' +
        '// @name        UI Test Script\n' +
        '// @description Installed by the UI test\n' +
        '// @match       *://127.0.0.1/*\n' +
        '// ==/UserScript==\n' +
        "document.title = 'userscript ran';\n"
      );
    } else {
      res.writeHead(404); res.end('not found');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const srvPort = server.address().port;

  // a fake AB Download Manager REST server: /add records each handoff
  const abdPosts = [];
  const abdServer = http.createServer((req, res) => {
    if (req.url !== '/add') { res.writeHead(404); res.end(); return; }
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      try { abdPosts.push(JSON.parse(body)); } catch {}
      res.writeHead(200); res.end('ok');
    });
  });
  await new Promise((r) => abdServer.listen(0, '127.0.0.1', r));
  const abdPort = abdServer.address().port;

  const cdpPort = await freePort();
  let log = '';
  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: config,
    XDG_CACHE_HOME: path.join(tmp, 'cache'),
    DB_ABD_PORT: String(abdPort)
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = spawn(electron, [
    ...(process.env.DB_TEST_NATIVE ? [] : ['--ozone-platform=headless']),
    '--disable-gpu', '--autoplay-policy=no-user-gesture-required',
    '--host-resolver-rules=MAP proxy-test.test 127.0.0.1', '--ignore-certificate-errors',
    `--remote-debugging-port=${cdpPort}`, ...(launcher ? [] : [ROOT])
  ], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  app.stdout.on('data', (d) => { log += d; });
  app.stderr.on('data', (d) => { log += d; });

  let shell = null, bm = null, dl = null, localProxy = null, tlsProxy = null;
  try {
    localProxy = await startProxy();
    tlsProxy = await startProxy({ secure: true });
    const shellTarget = await waitFor(async () => {
      const list = await targetList(cdpPort);
      return list.find((t) => t.type === 'page' && t.url.includes('index.html'));
    }, 20000);
    check('app starts and exposes the shell', !!shellTarget);
    if (!shellTarget) throw new Error('no shell target');
    shell = await connect(shellTarget.webSocketDebuggerUrl);
    const ready = await waitFor(async () =>
      await shell.eval("typeof navigate === 'function' && !!document.getElementById('btn-star')"));
    check('shell UI is ready', !!ready);
    if (!ready) throw new Error('shell UI did not become ready');
    // the first guest can still be attaching when the shell script is ready;
    // navigating before dom-ready throws "WebView must be attached"
    const guestReady = await waitFor(async () => await shell.eval(
      "(() => { try { const t = tabs.find((x) => x.id === active); return !!(t && t.webview && t.webview.getWebContentsId()); } catch { return false; } })()"), 10000);
    check('first tab is ready', !!guestReady);
    if (!guestReady) throw new Error('first tab did not become ready');


    // ---------- real page zoom through shell and guest input ----------
    const zoomUrl = `http://127.0.0.1:${srvPort}/page.html`;
    await shell.eval(`navigate(${JSON.stringify(zoomUrl)}).then(() => 'ok')`);
    const zoomTarget = await waitTarget(cdpPort, zoomUrl);
    check('zoom test page opens', !!zoomTarget);
    if (!zoomTarget) throw new Error('no zoom test target');
    const pageZoom = await connect(zoomTarget.webSocketDebuggerUrl);
    const scaleOf = (cdp) => cdp.eval('window.devicePixelRatio');
    const atScale = (cdp, scale) => waitFor(async () =>
      Math.abs(await scaleOf(cdp) - scale) < 0.001, 3000);
    const ctrlKey = async (cdp, key, code, vk, modifiers = 2) => {
      const props = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...props });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...props });
    };
    try {
      const base = await scaleOf(pageZoom);
      await ctrlKey(pageZoom, '=', 'Equal', 187);
      check('Ctrl+= in the page increases page zoom', !!await atScale(pageZoom, base * 1.1));
      await ctrlKey(shell, '-', 'Minus', 189);
      check('Ctrl+- in the shell changes the page, not the shell', !!await atScale(pageZoom, base));
      await ctrlKey(pageZoom, '+', 'Equal', 187, 10);
      check('Ctrl+Shift+= also increases zoom', !!await atScale(pageZoom, base * 1.1));
      const otherHost = `http://localhost:${srvPort}/page.html`;
      await shell.eval(`navigate(${JSON.stringify(otherHost)}).then(() => 'ok')`);
      await waitTarget(cdpPort, otherHost);
      check('an unzoomed site opens at its default scale', !!await atScale(pageZoom, base));
      await shell.eval(`navigate(${JSON.stringify(zoomUrl)}).then(() => 'ok')`);
      await waitTarget(cdpPort, zoomUrl);
      check('returning to a site restores its remembered scale', !!await atScale(pageZoom, base * 1.1));
      const sameHost = `http://127.0.0.1:${srvPort}/tall.html`;
      await shell.eval(`createTab(${JSON.stringify(sameHost)}); 'ok'`);
      const secondTarget = await waitTarget(cdpPort, sameHost);
      check('a second tab on the site opens', !!secondTarget);
      if (!secondTarget) throw new Error('no second zoom test target');
      const secondZoom = await connect(secondTarget.webSocketDebuggerUrl);
      try {
        check('a new tab uses the saved site scale', !!await atScale(secondZoom, base * 1.1));
        await ctrlKey(secondZoom, '0', 'Digit0', 48);
        check('Ctrl+0 resets only the site and updates both tabs',
          !!await atScale(secondZoom, base) && !!await atScale(pageZoom, base));
      } finally {
        secondZoom.close();
        await shell.eval("requestClose(active); 'ok'");
        // The tab-close animation settles asynchronously; do not use the destroyed view.
        const original = await waitFor(() => shell.eval(`tabs.find((t) => t.id === active)?.url === ${JSON.stringify(zoomUrl)}`));
        if (!original) throw new Error('original zoom tab did not become active');
      }
    } finally { pageZoom.close(); }

    if (process.argv.includes('--zoom-only')) {
      process.exitCode = fail ? 1 : 0;
      return;
    }

    // ---------- Proton Pass (only when the extension is fetched) ----------
    const ppDir = path.join(ROOT, 'extensions', 'proton-pass');
    const hasPP = fs.existsSync(path.join(ppDir, 'manifest.json'));
    if (hasPP) {
      // A tab is a WebContentsView now, so extension content scripts run in it.
      // Proton Pass patches navigator.credentials from its MAIN-world script at
      // document_start; that is proof its content script reached this page even
      // when the vault is signed out (the orchestrator draws nothing then).
      await shell.eval(`navigate('http://127.0.0.1:${srvPort}/login.html').then(() => 'ok')`);
      const ppHook = await waitFor(async () => await shell.eval(
        "(() => { const t = tabs.find((x) => x.id === active); if (!t || !t.webview) return false; " +
        "return t.webview.executeJavaScript('String(navigator.credentials.get).indexOf(\"native code\") < 0').catch(() => false); })()"), 20000);
      check('Proton Pass content script runs in a tab', !!ppHook);
      await shell.eval("createTab('chrome-extension://ghmbeldphafepmbegfdlkpapadhbakde/popup.html'); 'ok'");
      const ppUrl = await waitFor(async () => {
        const u = await shell.eval("(() => { try { const t = tabs.find((x) => x.id === active); return t.webview.getURL(); } catch { return ''; } })()");
        return /^chrome-extension:\/\//.test(String(u)) ? u : '';
      }, 15000);
      check('the Proton Pass popup opens', !!ppUrl, String(ppUrl));
      const ppText = await waitFor(async () => {
        const t = await shell.eval("(() => { try { const t = tabs.find((x) => x.id === active); return t.webview.executeJavaScript('document.body.innerText.slice(0, 300)').catch(() => ''); } catch (e) { return ''; } })()");
        return /Proton|Sign in/i.test(String(t)) ? t : '';
      }, 10000);
      check('the popup shows the Proton Pass sign-in', !!ppText, String(ppText).slice(0, 80));
    } else {
      console.log('skip Proton Pass checks (extensions/proton-pass is not fetched)');
    }

    // ---------- address schemes ----------
    const stateOf = async () => shell.eval("(() => { const t = tabs.find((t) => t.id === active) || {}; const n = document.querySelector('#omni .omni-item.notice'); return { url: t.url || '', title: t.title || '', notice: n ? n.textContent : '' }; })()");
    await shell.eval("navigate('about:blank').then(() => 'ok')");
    const aboutUrl = await waitFor(async () => {
      const s = await stateOf();
      return s && s.url === 'about:blank';
    }, 6000);
    check('about: loads instead of searching', !!aboutUrl);
    await shell.eval("navigate('devtools://devtools/bundled/inspector.html').then(() => 'ok')");
    const devUrl = await waitFor(async () => {
      const s = await stateOf();
      return s && s.url.startsWith('devtools://');
    }, 8000);
    check('devtools: loads instead of searching', !!devUrl);
    if (hasPP) {
      await shell.eval("navigate('chrome-extension://ghmbeldphafepmbegfdlkpapadhbakde/popup.html').then(() => 'ok')");
      const typedExt = await waitFor(async () => {
        const s = await stateOf();
        return /^chrome-extension:\/\/ghmbeldphafepmbegfdlkpapadhbakde\/popup\.html/.test(s.url);
      }, 10000);
      check('a typed extension URL loads in the current tab', !!typedExt);
    } else {
      console.log('skip typed extension URL check (extension not installed)');
    }
    await shell.eval("navigate('chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/popup.html').then(() => 'ok')");
    await sleep(500);
    const noExt = await stateOf();
    check('an unknown extension id shows one line, not a search',
      noExt.notice === 'No extension with that id' && !/google\./.test(noExt.url), JSON.stringify(noExt));
    await shell.eval("navigate('javascript:document.title=\"hacked\"').then(() => 'ok')");
    await sleep(300);
    const refused = await stateOf();
    check('a refused scheme shows one line, and the page does not change',
      refused.notice === 'That address is not allowed' && refused.title !== 'hacked' && !/google\./.test(refused.url),
      JSON.stringify(refused));
    await shell.eval("hideOmni(); 'ok'");

    // ---------- extension toolbar ----------
    await shell.eval(`navigate('http://127.0.0.1:${srvPort}/page.html').then(() => 'ok')`);
    await waitFor(async () =>
      (await shell.eval("(tabs.find((t) => t.id === active) || {}).title || ''")) === 'UI Test Page');
    if (hasPP) {
      const actionInfo = await waitFor(async () => {
        const a = await shell.eval(`(() => {
          const l = document.getElementById('ext-actions');
          const bs = l && l.shadowRoot ? Array.from(l.shadowRoot.querySelectorAll('button.action')) : [];
          const b = bs.find((n) => /Proton/i.test(n.title)) || null;
          if (!b) return null;
          const r = b.getBoundingClientRect();
          return { title: b.title, bg: getComputedStyle(b).backgroundImage,
            w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right), win: innerWidth };
        })()`);
        return a && a.title && a.bg && a.bg !== 'none' ? a : null;
      }, 10000);
      check('the extension action is a toolbar button with its name', !!actionInfo, JSON.stringify(actionInfo));
      if (actionInfo) {
        check('the action button shows its icon', /crx:|extension-icon/.test(actionInfo.bg), actionInfo.bg);
        check('the action button fits at 720 px', actionInfo.w > 0 && actionInfo.right <= actionInfo.win, JSON.stringify(actionInfo));
        await shell.eval("(() => { const l = document.getElementById('ext-actions'); const b = Array.from(l.shadowRoot.querySelectorAll('button.action')).find((n) => /Proton/i.test(n.title)); b.click(); return 'ok'; })()");
        const popTarget = await waitTarget(cdpPort, 'popup.html', 8000);
        check('clicking the action opens an extension popup', !!popTarget);
        if (popTarget) {
          const popup = await connect(popTarget.webSocketDebuggerUrl);
          try {
            const box = await waitFor(async () => {
            const v = await popup.eval("({ x: screenX, y: screenY, w: innerWidth, h: innerHeight, url: location.href })");
            return v && v.w >= 240 ? v : null;
          }, 6000);
            check('the popup is a small anchored panel',
              box && box.w >= 240 && box.h >= 120 && box.w <= 800 && box.h <= 600, JSON.stringify(box));
            const anchor = await shell.eval(`(() => {
              const l = document.getElementById('ext-actions');
              const b = Array.from(l.shadowRoot.querySelectorAll('button.action')).find((n) => /Proton/i.test(n.title));
              const r = b.getBoundingClientRect();
              return { x: screenX, y: screenY, right: r.right, bottom: r.bottom };
            })()`);
            check('the popup sits under its icon',
              !!box && !!anchor && Math.abs((box.x + box.w) - (anchor.x + anchor.right)) <= 2 &&
                box.y >= anchor.y + anchor.bottom - 1 && box.y <= anchor.y + anchor.bottom + 20,
              JSON.stringify({ box, anchor }));
            const ppBody = await waitFor(async () => {
              const t = await popup.eval("document.body.innerText.slice(0, 600)");
              return /Proton|Sign in|Log in/i.test(String(t)) ? t : '';
            }, 8000);
            check('Proton Pass offers sign-in in its action popup', /Sign in with Proton/i.test(String(ppBody)), String(ppBody).slice(0, 80));
            const ppClicked = await popup.eval("(() => { const nodes = [...document.querySelectorAll('button,a')]; const b = nodes.find((n) => /log ?in|sign ?in/i.test((n.innerText||n.textContent||'').trim())); if (!b) return ''; b.click(); return (b.innerText||b.textContent||'').trim(); })()");
            check('Proton Pass starts sign-in from its action popup', !!ppClicked, String(ppClicked));
            const ppSignIn = await waitFor(async () =>
              (await targetList(cdpPort)).find((t) => /^https:\/\/account\.proton\.me\//.test(t.url)), 15000);
            check('Proton Pass opens its sign-in page', !!ppSignIn, ppSignIn && ppSignIn.url);
            const ppBase = popTarget.url.replace(/#.*$/, '');
            const ppAlive = await waitFor(async () =>
              (await targetList(cdpPort)).some((t) => t.url.startsWith(ppBase)), 3000);
            check('Proton Pass keeps its action popup open', !!ppAlive);
          } finally { popup.close(); }
        }
      }
    } else {
      console.log('skip extension toolbar checks (extension not installed)');
    }

    // ---------- extension popup API fixture ----------
    const fixtureBtn = await waitFor(async () => {
      const b = await shell.eval(`(() => {
        const l = document.getElementById('ext-actions');
        const bs = l && l.shadowRoot ? Array.from(l.shadowRoot.querySelectorAll('button.action')) : [];
        const x = bs.find((n) => /Popup API Fixture/.test(n.title));
        if (!x) return null;
        const r = x.getBoundingClientRect();
        return { title: x.title, w: Math.round(r.width), right: Math.round(r.right), win: innerWidth };
      })()`);
      return b && b.title ? b : null;
    }, 8000);
    check('the popup API fixture is in the toolbar', !!fixtureBtn, JSON.stringify(fixtureBtn));
    if (fixtureBtn) {
      await shell.eval("(() => { const l = document.getElementById('ext-actions'); const b = Array.from(l.shadowRoot.querySelectorAll('button.action')).find((n) => /Popup API Fixture/.test(n.title)); b.click(); return 'ok'; })()");
      const fxTarget = await waitFor(async () =>
        (await targetList(cdpPort)).find((t) => t.type === 'page' &&
          /^chrome-extension:\/\/[a-p]{32}\/popup\.html/.test(t.url) &&
          /Popup API Fixture/.test(t.title || '')), 8000);
      check('the fixture popup opens', !!fxTarget, fxTarget && fxTarget.url);
      const fixtureId = fxTarget && (fxTarget.url.match(/^chrome-extension:\/\/([a-p]{32})\//) || [])[1];
      if (fxTarget && fixtureId) {
        const fx = await connect(fxTarget.webSocketDebuggerUrl);
        try {
          const text = await waitFor(async () => {
            const t = await fx.eval("document.getElementById('out') ? document.getElementById('out').textContent : ''");
            return /read=ok|error=/.test(String(t)) ? t : '';
          }, 8000);
          check('the popup reads its extension id, storage and messaging',
            !!text && text.includes(`id=${fixtureId}`) && text.includes('read=ok') &&
              text.includes('msg=pong') && !/proxy/i.test(text), String(text));
          const badge = await waitFor(async () => {
            const b = await shell.eval(`(() => {
              const l = document.getElementById('ext-actions');
              const a = Array.from(l.shadowRoot.querySelectorAll('button.action')).find((n) => /Popup API Fixture/.test(n.title));
              const g = a && a.querySelector('[part=badge]');
              if (!g) return null;
              const r = g.getBoundingClientRect();
              return { text: g.textContent, w: Math.round(r.width), h: Math.round(r.height) };
            })()`);
            return b && b.text === '3' ? b : null;
          }, 5000);
          check('the action shows a badge set by its extension', !!badge && badge.w > 0, JSON.stringify(badge));
        } finally { fx.close(); }
      }
    }

    // ---------- bookmarks ----------
    await shell.eval(`navigate('http://127.0.0.1:${srvPort}/page.html').then(() => 'ok')`);
    const titled = await waitFor(async () =>
      (await shell.eval("(tabs.find((t) => t.id === active) || {}).title || ''")) === 'UI Test Page');
    check('test page opens', !!titled);
    if (!titled) throw new Error('test page did not open');

    // ---------- URL bar history dropdown ----------
    // The reported bug kept the whole history on screen after typing. The rows
    // must be only the matches, ranked, and the tab title must stay the page's.
    await shell.eval(`
      window.darkblood.historyAdd('https://filter.test/ggd-match', 'GGD Match');
      window.darkblood.historyAdd('https://filter.test/ggd-second', 'A second GGD');
      window.darkblood.historyAdd('https://filter.test/other', 'No relation');
      window.darkblood.historyAdd('http://127.0.0.1:${srvPort}/tall.html', 'Tall Page');
      'ok'`);
    await sleep(350);
    const omniState = async () => shell.eval(`(() => {
      const rows = [...document.querySelectorAll('#omni .omni-item')];
      return {
        open: document.getElementById('omni').classList.contains('open'),
        titles: rows.map((r) => { const t = r.querySelector('.t'); return t ? t.textContent : r.textContent; }),
        sel: rows.findIndex((r) => r.classList.contains('sel')),
        focus: document.activeElement ? document.activeElement.id : '',
        tabTitle: (tabs.find((t) => t.id === active) || {}).title || '',
        stripTitle: (() => { const n = document.querySelector('#tabs .tab.active .title'); return n ? n.textContent : ''; })(),
        value: document.getElementById('url').value
      };
    })()`);
    // Real key events, as a person types. Synthetic input events can hide a
    // keydown path; these go through the address bar's actual listeners.
    const press = async (key, opts = {}) => {
      const base = {
        key, code: opts.code || key,
        windowsVirtualKeyCode: opts.vk, nativeVirtualKeyCode: opts.vk
      };
      if (opts.text) base.text = opts.text;
      await shell.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
      await shell.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    };
    const typeReal = async (text) => {
      for (const ch of text) await press(ch, { code: 'Key' + ch.toUpperCase(), text: ch });
    };
    const focusAddress = () => shell.eval(
      "(() => { const i = document.getElementById('url'); i.focus(); i.select(); return i.value; })()");

    await focusAddress();
    const titleSamples = [];
    await typeReal('g');
    const gList = await waitFor(async () => {
      const s = await omniState();
      return s.open && s.titles.length > 2 ? s : null;
    }, 3000);
    check('the history dropdown opens while typing', !!gList, JSON.stringify(gList && gList.titles));
    titleSamples.push(await omniState());
    await typeReal('g');
    titleSamples.push(await omniState());
    await typeReal('d');
    const typedNow = await omniState();
    titleSamples.push(typedNow);
    check('a new keystroke drops the previous query\'s rows at once',
      typedNow.value === 'ggd' && typedNow.titles.every((t) => /ggd/i.test(t)),
      JSON.stringify({ value: typedNow.value, rows: typedNow.titles }));
    check('typing leaves the page title in the model and the tab strip',
      titleSamples.every((s) => s.tabTitle === 'UI Test Page' && s.stripTitle === 'UI Test Page'),
      JSON.stringify(titleSamples.map((s) => ({ v: s.value, model: s.tabTitle, strip: s.stripTitle }))));

    const ggdList = await waitFor(async () => {
      const s = await omniState();
      return s.titles.length === 2 && s.titles.every((t) => /ggd/i.test(t)) ? s : null;
    }, 3000);
    check('the history dropdown filters on every keystroke', !!ggdList, JSON.stringify(ggdList));
    check('the best match is first', !!ggdList && ggdList.titles[0] === 'GGD Match',
      JSON.stringify(ggdList && ggdList.titles));
    const overlayTarget = await waitTarget(cdpPort, 'omni-overlay.html');
    check('address suggestions use a separate native view', !!overlayTarget);
    if (overlayTarget) {
      const dropdown = await connect(overlayTarget.webSocketDebuggerUrl);
      try {
        check('the native view paints the matching rows',
          !!await waitFor(() => dropdown.eval(
            "document.querySelector('.omni-item .t')?.textContent === 'GGD Match' && getComputedStyle(document.getElementById('omni')).display === 'flex'"), 3000));
      } finally { dropdown.close(); }
    }

    // The model refuses a plain write. Before the read-only title this changed
    // both the model and the strip, so the check fails on that behaviour.
    const forced = await shell.eval(`(() => {
      'use strict';
      const t = tabs.find((x) => x.id === active);
      const before = t.title;
      let err = '';
      try { t.title = 'typed-text'; } catch (e) { err = String(e); }
      renderTabs();
      const n = document.querySelector('#tabs .tab.active .title');
      return { before, after: t.title, strip: n ? n.textContent : '', err };
    })()`);
    check('a plain title write is refused',
      forced.after === 'UI Test Page' && forced.strip === 'UI Test Page', JSON.stringify(forced));

    await press('ArrowDown', { code: 'ArrowDown', vk: 40 });
    const firstSel = await omniState();
    check('ArrowDown selects the best match', firstSel.sel === 0 && firstSel.titles[0] === 'GGD Match',
      JSON.stringify(firstSel));

    await press('Escape', { code: 'Escape', vk: 27 });
    const esc = await omniState();
    check('Escape closes the list and keeps focus in the address bar',
      !esc.open && esc.focus === 'url' && esc.tabTitle === 'UI Test Page', JSON.stringify(esc));

    // Delete the query with a real Backspace: an empty address shows recent
    // history again.
    await focusAddress();
    await press('Backspace', { code: 'Backspace', vk: 8 });
    const recent = await waitFor(async () => {
      const s = await omniState();
      return s.open && s.titles.length > 2 ? s : null;
    }, 3000);
    check('an empty address shows recent history', !!recent, JSON.stringify(recent && recent.titles));

    // ---------- inline completion and the panel's geometry ----------
    const fillState = () => shell.eval(`(() => {
      const f = document.getElementById('url-fill');
      const i = document.getElementById('url');
      return {
        fill: f.hidden ? '' : f.textContent,
        hidden: f.hidden,
        value: i.value,
        selStart: i.selectionStart, selEnd: i.selectionEnd,
        caretEnd: i.selectionStart === i.value.length,
        fillColor: getComputedStyle(f).color, inputColor: getComputedStyle(i).color,
        pointer: getComputedStyle(f).pointerEvents,
        open: document.getElementById('omni').classList.contains('open'),
        rows: document.querySelectorAll('#omni .omni-item').length,
        url: (tabs.find((t) => t.id === active) || {}).url || ''
      };
    })()`);
    const resetAddress = async () => {
      await shell.eval("(() => { const i = document.getElementById('url'); i.value = ''; i.dispatchEvent(new Event('input')); i.focus(); return 'ok'; })()");
      await waitFor(async () => (await fillState()).open, 3000);
    };

    await resetAddress();
    await typeReal('g');
    const oneChar = await waitFor(async () => {
      const s = await fillState();
      return s.value === 'g' && s.fill ? s : null;
    }, 3000);
    check('the best row fills the rest of the text inline',
      !!oneChar && oneChar.fill === 'GD Match' && oneChar.caretEnd, JSON.stringify(oneChar));
    check('the fill is dimmed against the typed text and ignores the pointer',
      !!oneChar && oneChar.fillColor !== oneChar.inputColor && oneChar.pointer === 'none',
      JSON.stringify(oneChar && { fill: oneChar.fillColor, typed: oneChar.inputColor, pointer: oneChar.pointer }));

    // The headless shell window is never mapped, so it reports a 1 px tall
    // viewport. Give the layout a real height for this one measurement.
    if (!process.env.DB_TEST_NATIVE) {
      await shell.send('Emulation.setDeviceMetricsOverride', {
        width: 720, height: 820, deviceScaleFactor: 1, mobile: false
      });
    }
    await sleep(300);
    const panelGeom = await shell.eval(`(() => {
      const el = document.getElementById('omni');
      const bar = document.getElementById('url').getBoundingClientRect();
      const p = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const rows = [...el.querySelectorAll('.omni-item')];
      const pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
      const border = parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
      const innerRight = p.right - parseFloat(cs.paddingRight) - parseFloat(cs.borderRightWidth);
      const rects = rows.map((r) => r.getBoundingClientRect());
      const page = computePageRect();
      el.classList.remove('open');
      const pageWithoutList = computePageRect();
      el.classList.add('open');
      return {
        rows: rows.length,
        page, pageWithoutList,
        width: p.width, height: p.height, top: p.top, barWidth: bar.width, win: innerWidth, winH: innerHeight,
        rowHeights: rects.map((r) => r.height),
        pad, border,
        bleed: Math.max(...rows.map((r) => Math.max(
          r.querySelector('.t').getBoundingClientRect().right,
          r.querySelector('.u').getBoundingClientRect().right) - innerRight)),
        overlap: Math.max(0, ...rects.slice(1).map((r, i) => rects[i].bottom - r.top)),
        overflowX: cs.overflowX,
        scrollW: el.scrollWidth, clientW: el.clientWidth,
        inPanel: rects.every((r) => r.left >= p.left && r.right <= p.right + 0.5 && r.bottom <= p.bottom + 0.5),
        urlsInRows: rows.every((r) => r.querySelector('.u').parentElement === r.querySelector('.txt'))
      };
    })()`);
    check('opening suggestions does not move or resize the page',
      JSON.stringify(panelGeom.page) === JSON.stringify(panelGeom.pageWithoutList),
      JSON.stringify({ open: panelGeom.page, closed: panelGeom.pageWithoutList }));
    const cap = Math.max(200, Math.min(720, panelGeom.win - 16));
    const wantW = Math.min(cap, Math.max(300, panelGeom.barWidth));
    check('the panel is as wide as the bar text area, capped',
      Math.abs(panelGeom.width - wantW) < 1, JSON.stringify({ got: panelGeom.width, want: wantW }));
    const rowsH = panelGeom.rows * panelGeom.rowHeights[0] + panelGeom.pad + panelGeom.border;
    const wantH = Math.min(rowsH, Math.min(420, panelGeom.winH - 96));
    check('the panel is exactly as tall as its rows',
      panelGeom.rowHeights.every((h) => Math.abs(h - panelGeom.rowHeights[0]) < 0.5) &&
      Math.abs(panelGeom.height - wantH) < 1.5,
      JSON.stringify({ rowsH, wantH, got: panelGeom.height, winH: panelGeom.winH }));
    check('no suggestion text leaves the panel',
      panelGeom.bleed <= 0.5 && panelGeom.overflowX === 'hidden' && panelGeom.scrollW <= panelGeom.clientW,
      JSON.stringify({ bleed: panelGeom.bleed, overflowX: panelGeom.overflowX, scrollW: panelGeom.scrollW, clientW: panelGeom.clientW }));
    check('rows stack in order and stay inside the panel',
      panelGeom.overlap === 0 && panelGeom.urlsInRows &&
      (panelGeom.height < rowsH - 0.5 ? panelGeom.overflowX === 'hidden' : panelGeom.inPanel),
      JSON.stringify({ overlap: panelGeom.overlap, inPanel: panelGeom.inPanel, urlsInRows: panelGeom.urlsInRows }));
    if (!process.env.DB_TEST_NATIVE) await shell.send('Emulation.clearDeviceMetricsOverride');
    await sleep(300);

    await typeReal('g');
    const twoChars = await waitFor(async () => {
      const s = await fillState();
      return s.value === 'gg' && s.fill ? s : null;
    }, 3000);
    check('the fill follows a second keystroke',
      !!twoChars && twoChars.fill === 'D Match', JSON.stringify(twoChars));
    await press('Backspace', { code: 'Backspace', vk: 8 });
    const edited = await waitFor(async () => {
      const s = await fillState();
      return s.value === 'g' && s.fill === 'GD Match' ? s : null;
    }, 3000) || await fillState();
    check('Backspace edits the typed part only and the fill shrinks with it',
      edited.value === 'g' && edited.fill === 'GD Match' && edited.selStart === 1,
      JSON.stringify(edited));

    await press('Escape', { code: 'Escape', vk: 27 });
    const dropped = await fillState();
    check('Escape drops the fill and keeps the list and the typed text',
      dropped.fill === '' && dropped.open && dropped.value === 'g', JSON.stringify(dropped));

    await typeReal('g');
    await waitFor(async () => (await fillState()).fill === 'D Match', 3000);
    await press('ArrowDown', { code: 'ArrowDown', vk: 40 });
    const selected = await waitFor(async () => {
      const s = await shell.eval(`(() => ({
        sel: [...document.querySelectorAll('#omni .omni-item')].findIndex((r) => r.classList.contains('sel')),
        fill: document.getElementById('url-fill').hidden ? '' : document.getElementById('url-fill').textContent
      }))()`);
      return s.sel === 0 ? s : null;
    }, 3000);
    check('a row chosen by keyboard turns the fill off',
      !!selected && selected.fill === '', JSON.stringify(selected));
    await press('Escape', { code: 'Escape', vk: 27 });

    await resetAddress();
    await typeReal('gg');
    const tabReady = await waitFor(async () => {
      const s = await fillState();
      return s.value === 'gg' && s.fill === 'D Match' ? s : null;
    }, 3000);
    const urlBeforeTab = tabReady && tabReady.url;
    await press('Tab', { code: 'Tab', vk: 9 });
    const afterTab = await fillState();
    check('Tab accepts the fill without a navigation',
      afterTab.value === 'ggD Match' && afterTab.fill === '' && afterTab.url === urlBeforeTab,
      JSON.stringify(afterTab));

    await resetAddress();
    await typeReal('ta');
    const rightReady = await waitFor(async () => {
      const s = await fillState();
      return s.value === 'ta' && s.fill === 'll Page' ? s : null;
    }, 3000);
    check('the best address fills while typing', !!rightReady, JSON.stringify(rightReady));
    await press('ArrowRight', { code: 'ArrowRight', vk: 39 });
    const afterRight = await fillState();
    check('Right accepts the fill and leaves the caret at the end',
      afterRight.value === 'tall Page' && afterRight.fill === '' && afterRight.selStart === 9,
      JSON.stringify(afterRight));

    await resetAddress();
    await typeReal('tall');
    const tallRow = await waitFor(async () => {
      const s = await omniState();
      return s.open && s.titles.includes('Tall Page') ? s : null;
    }, 3000);
    check('a title match is offered', !!tallRow, JSON.stringify(tallRow && tallRow.titles));
    await press('ArrowDown', { code: 'ArrowDown', vk: 40 });
    await press('Enter', { code: 'Enter', vk: 13 });
    const opened = await waitFor(async () => {
      const s = await shell.eval("(() => { const t = tabs.find((x) => x.id === active) || {}; return { url: t.url || '', title: t.title || '' }; })()");
      return s && /tall\.html/.test(s.url) && s.title === 'Tall Page' ? s : null;
    }, 8000);
    check('Enter opens the selected row and its page title arrives', !!opened, JSON.stringify(opened));
    await shell.eval(`navigate('http://127.0.0.1:${srvPort}/page.html').then(() => 'ok')`);
    await waitFor(async () =>
      (await shell.eval("(tabs.find((t) => t.id === active) || {}).title || ''")) === 'UI Test Page', 8000);

    // The browser must actually open the frequent site's root (including its
    // HTTP scheme and custom port), not the newer, unrelated history path.
    const fixtureOrigin = `http://127.0.0.1:${srvPort}`;
    await shell.eval(`
      window.darkblood.historyAdd('${fixtureOrigin}/tall.html', 'Tall Page');
      window.darkblood.historyAdd('${fixtureOrigin}/tall.html', 'Tall Page');
      window.darkblood.historyAdd('${fixtureOrigin}/tall.html', 'Tall Page');
      window.darkblood.historyAdd('http://127.0.0.2:${srvPort}/latest', 'Recent Other Site');
      'ok'`);
    const counted = await waitFor(async () =>
      await shell.eval(`window.darkblood.historyList().then(rows => rows.some(
        r => r.url === '${fixtureOrigin}/tall.html' && r.visits >= 3))`), 3000);
    check('consecutive visits count toward address ranking', !!counted);
    await resetAddress();
    await shell.eval(`(() => {
      const i = document.getElementById('url');
      i.value = '127.0';
      i.dispatchEvent(new Event('input'));
    })()`);
    const hostFill = await waitFor(async () => {
      const s = await fillState();
      return s.value === '127.0' && s.fill === '.0.1:' + srvPort ? s : null;
    }, 3000);
    check('autofill prefers the frequent hostname, not the recent deep link', !!hostFill);
    if (hostFill) {
      await press('Tab', { code: 'Tab', vk: 9 });
      await press('Enter', { code: 'Enter', vk: 13 });
      const rootOpened = await waitFor(async () => {
        const s = await fillState();
        return s.url === fixtureOrigin + '/' ? s : null;
      }, 5000);
      check('accepted host fill opens its actual origin and no deep path', !!rootOpened);
    }
    await shell.eval(`navigate('${fixtureOrigin}/page.html').then(() => 'ok')`);
    await waitFor(async () =>
      (await shell.eval("(tabs.find((t) => t.id === active) || {}).title || ''")) === 'UI Test Page', 8000);

    // ---------- find in page (through the tab view) ----------
    await shell.eval("openFind(); 'ok'");
    check('find bar opens', !!await shell.eval("document.getElementById('findbar').classList.contains('open')"));
    await shell.eval("const i = document.getElementById('find-input'); i.value = 'UI Test'; i.dispatchEvent(new Event('input')); 'ok'");
    const findCount = await waitFor(async () => {
      const c = await shell.eval("document.getElementById('find-count').textContent");
      return /\d+\/\d+/.test(String(c)) ? c : '';
    }, 8000);
    check('find counts matches in the page', !!findCount, String(findCount));
    await shell.eval("closeFind(); 'ok'");
    check('find bar closes', !await shell.eval("document.getElementById('findbar').classList.contains('open')"));

    // ---------- history for a tab view ----------
    await shell.eval(`navigate('http://127.0.0.1:${srvPort}/tall.html').then(() => 'ok')`);
    const tallOpen = await waitFor(async () =>
      String(await shell.eval("(tabs.find((t) => t.id === active) || {}).url || ''")).endsWith('/tall.html'));
    check('the next page opens', !!tallOpen);
    await shell.eval("navStep('back'); 'ok'");
    const backUrl = await waitFor(async () => {
      const u = String(await shell.eval("(tabs.find((t) => t.id === active) || {}).url || ''"));
      return u.endsWith('/page.html') ? u : '';
    }, 8000);
    check('back returns to the previous page', !!backUrl, String(backUrl));

    // ---------- drops: only the Notes panel accepts a picture ----------
    await shell.eval(`navigate('http://127.0.0.1:${srvPort}/drop.html').then(() => 'ok')`);
    const dropTitle = await waitFor(async () =>
      (await shell.eval("(tabs.find((t) => t.id === active) || {}).title || ''")) === 'Drop Page');
    check('drop test page opens', !!dropTitle);
    const pageDropJs = `(() => {
      const mk = () => { const d = new DataTransfer(); d.items.add(new File([new Uint8Array([137,80,78,71])], 'a.png', { type: 'image/png' })); return d; };
      const over = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: mk() });
      document.body.dispatchEvent(over);
      const drop = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: mk() });
      document.body.dispatchEvent(drop);
      return { over: over.defaultPrevented, drop: drop.defaultPrevented };
    })()`;
    const pageDrop = await shell.eval(`(() => { const t = tabs.find((x) => x.id === active); return t.webview.executeJavaScript(${JSON.stringify(pageDropJs)}, true); })()`);
    check('a drop on the page is not swallowed',
      pageDrop && pageDrop.over === false && pageDrop.drop === false, JSON.stringify(pageDrop));
    await sleep(500);
    check('a page drop does not open Notes',
      await shell.eval("sideOpen === '' && document.getElementById('side-panel').hidden"));

    const zoneDropJs = `(() => {
      const mk = () => { const d = new DataTransfer(); d.items.add(new File([new Uint8Array([1,2,3])], 'b.png', { type: 'image/png' })); return d; };
      const z = document.getElementById('zone');
      const over = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: mk() });
      z.dispatchEvent(over);
      const drop = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: mk() });
      z.dispatchEvent(drop);
      return { log: document.getElementById('log').textContent, prevented: drop.defaultPrevented };
    })()`;
    const zoneDrop = await shell.eval(`(() => { const t = tabs.find((x) => x.id === active); return t.webview.executeJavaScript(${JSON.stringify(zoneDropJs)}, true); })()`);
    check('the page keeps its own drop zone',
      zoneDrop && zoneDrop.log === 'zone:1' && zoneDrop.prevented === true, JSON.stringify(zoneDrop));
    check('the page drop zone does not open Notes',
      await shell.eval("sideOpen === '' && document.getElementById('side-panel').hidden"));

    const chromeDrop = await shell.eval(`(() => {
      const mk = () => { const d = new DataTransfer(); d.items.add(new File([new Uint8Array([1,2,3])], 'c.png', { type: 'image/png' })); return d; };
      const el = document.getElementById('toolbar');
      const over = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: mk() });
      el.dispatchEvent(over);
      const drop = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: mk() });
      el.dispatchEvent(drop);
      return { over: over.defaultPrevented, drop: drop.defaultPrevented, notes: !document.getElementById('side-panel').hidden };
    })()`);
    check('a drop on other chrome does nothing',
      chromeDrop && !chromeDrop.over && !chromeDrop.drop && !chromeDrop.notes, JSON.stringify(chromeDrop));

    // the notes panel itself still accepts a picture
    await shell.eval("document.getElementById('btn-notes').click(); 'ok'");
    const dropNotesTarget = await waitTarget(cdpPort, 'notes.html', 10000);
    check('the notes panel opens for a panel drop', !!dropNotesTarget);
    if (dropNotesTarget) {
      const notes = await connect(dropNotesTarget.webSocketDebuggerUrl);
      try {
        const editorReady = await waitFor(async () => await notes.eval(
          "typeof window.__dbNotesDrop === 'function' && !!document.getElementById('editor')"), 8000);
        const panelDrop = await shell.eval(`(() => {
          const mk = () => { const d = new DataTransfer(); d.items.add(new File([new Uint8Array([1,2,3,4])], 'd.png', { type: 'image/png' })); return d; };
          const el = document.getElementById('side-title');
          const over = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: mk() });
          el.dispatchEvent(over);
          const drop = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: mk() });
          el.dispatchEvent(drop);
          return { over: over.defaultPrevented, drop: drop.defaultPrevented };
        })()`);
        check('the notes panel accepts a drop',
          !!editorReady && panelDrop && panelDrop.over === true && panelDrop.drop === true, JSON.stringify(panelDrop));
        const gotImage = await waitFor(async () =>
          (await notes.eval("document.querySelectorAll('#editor .imgwrap').length")) > 0, 10000);
        check('the dropped picture reaches the note', !!gotImage);
      } finally {
        notes.close();
      }
      await shell.eval("document.getElementById('side-close').click(); 'ok'");
    } else {
      check('the notes panel accepts a drop', false, 'no notes target');
      check('the dropped picture reaches the note', false, 'no notes target');
    }

    // ---------- sleep and wake ----------
    const keepTab = await shell.eval("active");
    await shell.eval("prefs.sleepMinutes = -1; armQuickSleep(); 'ok'");
    await shell.eval(`createTab('http://127.0.0.1:${srvPort}/tall.html', { background: true }); 'ok'`);
    const slept = await waitFor(async () => await shell.eval(
      "tabs.some((t) => t.sleeping)"), 12000);
    check('an inactive tab falls asleep', !!slept);
    const sleptId = await shell.eval("(tabs.find((t) => t.sleeping) || {}).id || 0");
    if (sleptId) {
      await shell.eval(`activate(${sleptId}); 'ok'`);
      const woke = await waitFor(async () => await shell.eval(
        `(() => { const t = tabs.find((x) => x.id === ${sleptId}); return !!t && !t.sleeping && !!t.webview && t.webview.getWebContentsId() > 0; })()`), 12000);
      check('a sleeping tab wakes with a new view', !!woke);
    } else {
      check('a sleeping tab wakes with a new view', false, 'nothing slept');
    }
    await shell.eval(`activate(${keepTab}); prefs.sleepMinutes = 15; 'ok'`);
    // the drop checks above left this tab on drop.html; the bookmark checks
    // below expect the ordinary test page
    await shell.eval(`navigate('http://127.0.0.1:${srvPort}/page.html').then(() => 'ok')`);
    await waitFor(async () =>
      (await shell.eval("(tabs.find((t) => t.id === active) || {}).title || ''")) === 'UI Test Page');

    await shell.eval("document.getElementById('btn-star').click(); 'ok'");
    const marked = await waitFor(async () =>
      await shell.eval("document.getElementById('btn-star').classList.contains('marked')"));
    check('star bookmarks the page', !!marked);

    await shell.eval("document.getElementById('btn-side-bookmarks').click(); 'ok'");
    const bmTarget = await waitTarget(cdpPort, 'bookmarks.html');
    check('bookmarks panel opens', !!bmTarget);
    if (!bmTarget) throw new Error('no bookmarks target');
    bm = await connect(bmTarget.webSocketDebuggerUrl);

    const oneRow = await waitFor(async () =>
      (await bm.eval("document.querySelectorAll('.row').length")) === 1);
    check('bookmarks panel lists the page', !!oneRow);
    if (oneRow) {
      const title = await bm.eval("document.querySelector('.row .ttl').textContent");
      check('bookmark row shows the page title', title === 'UI Test Page', String(title));
    } else {
      check('bookmark row shows the page title', false, 'no row');
    }

    if (oneRow) {
      await bm.eval("document.querySelector('.row .del').click(); 'ok'");
      const empty = await waitFor(async () =>
        /No bookmarks yet/.test(await bm.eval("document.querySelector('.empty') ? document.querySelector('.empty').textContent : ''")));
      check('removing the bookmark shows the empty state', !!empty);
    }

    // ---------- downloads ----------
    await shell.eval(`navigate('http://127.0.0.1:${srvPort}/file.bin').then(() => 'ok').catch(() => 'ok')`);
    const saved = await waitFor(() =>
      fs.existsSync(path.join(home, 'file.bin')) || fs.existsSync(path.join(home, 'Downloads', 'file.bin')), 15000);
    check('file downloads into the test profile', !!saved);

    await shell.eval("document.getElementById('btn-side-downloads').click(); 'ok'");
    const dlTarget = await waitTarget(cdpPort, 'downloads.html');
    check('downloads panel opens', !!dlTarget);
    if (!dlTarget) throw new Error('no downloads target');
    dl = await connect(dlTarget.webSocketDebuggerUrl);

    const dlRow = await waitFor(async () =>
      (await dl.eval("document.querySelectorAll('.row').length")) >= 1);
    check('downloads panel lists the file', !!dlRow);

    if (dlRow) {
      const labels = await dl.eval("[...document.querySelectorAll('.row button')].map((b) => b.textContent)");
      check('finished row offers Open, Show and Remove',
        Array.isArray(labels) && labels.includes('Open') && labels.includes('Show') && labels.includes('✕'),
        JSON.stringify(labels));
      const remove = await dl.eval(
        "[...document.querySelectorAll('.row button')].some((b) => b.title === 'Remove from list')");
      check('finished row has a remove button', !!remove);
      if (remove) {
        await dl.eval("[...document.querySelectorAll('.row button')].find((b) => b.title === 'Remove from list').click(); 'ok'");
        const dlEmpty = await waitFor(async () =>
          /No downloads yet/.test(await dl.eval("document.querySelector('.empty') ? document.querySelector('.empty').textContent : ''")));
        check('removing the download shows the empty state', !!dlEmpty);
      }
    }

    // ---------- the floating panel ----------
    const popBox = await shell.eval(`(() => {
      const r = document.getElementById('pop-panel').getBoundingClientRect();
      return { w: r.width, h: r.height, winW: innerWidth, winH: innerHeight,
        hidden: document.getElementById('pop-panel').hidden };
    })()`);
    check('the panel is a docked column beside the page',
      popBox && !popBox.hidden && popBox.w >= 360 && popBox.w <= 560 &&
      popBox.w <= popBox.winW * 0.75,
      JSON.stringify(popBox));
    const pageWidthOpen = await shell.eval("document.getElementById('views').getBoundingClientRect().width");
    await shell.eval("document.getElementById('pop-close').click(); 'ok'");
    const pageWidthClosed = await shell.eval("document.getElementById('views').getBoundingClientRect().width");
    check('the panel takes its own column and shrinks the page',
      pageWidthOpen < pageWidthClosed - 100, pageWidthOpen + ' vs ' + pageWidthClosed);

    await shell.eval("document.getElementById('btn-side-downloads').click(); 'ok'");
    await shell.eval("document.querySelector('#pop-tabs button[data-pop=\"history\"]').click(); 'ok'");
    const popTab = await shell.eval("document.querySelector('#pop-tabs button.on')?.dataset.pop");
    const popTitle = await shell.eval("document.getElementById('pop-title').textContent");
    check('the panel switches to History', popTab === 'history' && popTitle === 'History', String(popTab) + ' / ' + String(popTitle));

    await shell.eval("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); 'ok'");
    const escClosed = await waitFor(async () => await shell.eval("document.getElementById('pop-panel').hidden"), 4000);
    check('Escape closes the panel', !!escClosed);

    await shell.eval("document.getElementById('btn-side-downloads').click(); 'ok'");
    await shell.eval("document.getElementById('btn-side-downloads').click(); 'ok'");
    check('the same button closes the panel', !!await shell.eval("document.getElementById('pop-panel').hidden"));

    await shell.eval("document.getElementById('btn-side-bookmarks').click(); 'ok'");
    await shell.eval("document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); 'ok'");
    check('a click outside closes the panel', !!await shell.eval("document.getElementById('pop-panel').hidden"));

    // ---------- fullscreen: only the page remains ----------
    await shell.eval(`navigate('http://127.0.0.1:${srvPort}/fs.html').then(() => 'ok')`);
    const fsTitle = await waitFor(async () =>
      (await shell.eval("(tabs.find((t) => t.id === active) || {}).title || ''")) === 'Fullscreen Page');
    check('fullscreen test page opens', !!fsTitle);
    const chromeVisible = () => shell.eval(`(() =>
      !document.body.classList.contains('fullscreen') &&
      getComputedStyle(document.getElementById('toolbar')).display !== 'none' &&
      getComputedStyle(document.getElementById('side-rail')).display !== 'none'
    )()`);
    const chromeHidden = () => shell.eval("document.body.classList.contains('fullscreen')");
    const fullscreenKey = async (repeat = false) => {
      const key = { key: 'F11', code: 'F11', windowsVirtualKeyCode: 122, nativeVirtualKeyCode: 122 };
      await shell.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', autoRepeat: repeat, ...key });
      await shell.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
    };
    const docFullscreen = (expression) => shell.eval(`
      tabs.find((t) => t.id === active).webview.executeJavaScript(${JSON.stringify(expression)}, true)`);
    await fullscreenKey();
    check('F11 fullscreen hides the toolbar and rail', !!await waitFor(chromeHidden, 3000));
    await fullscreenKey(true);
    check('holding F11 does not toggle fullscreen again', !!await chromeHidden());
    await docFullscreen('document.documentElement.requestFullscreen()');
    await docFullscreen('document.exitFullscreen()');
    check('exiting HTML fullscreen keeps a user-owned F11 fullscreen', !!await chromeHidden());
    await fullscreenKey();
    check('F11 exit restores both bars', !!await waitFor(chromeVisible, 3000));
    await shell.eval("window.darkblood.win('fullscreen', true); window.darkblood.win('fullscreen', false); 'ok'");
    check('a quick enter then exit restores both bars', !!await waitFor(chromeVisible, 3000));
    await sleep(850);
    check('a delayed enter does not hide the restored bars', !!await chromeVisible());

    // a docked panel with a scrolled page, so both its open state and its
    // scroll position can be compared after the exit
    await shell.eval("document.getElementById('btn-side-bookmarks').click(); 'ok'");
    const fsPanel = await waitFor(async () => await shell.eval(
      "(() => { const p = document.getElementById('pop-panel'); return !p.hidden && document.getElementById('pop-title').textContent === 'Bookmarks'; })()"), 4000);
    check('the docked panel is open before fullscreen', !!fsPanel);
    if (bm) {
      await bm.eval("document.body.insertAdjacentHTML('beforeend', '<div style=\"height:3000px\"></div>'); scrollTo(0, 250); 'ok'");
    }
    const fsActive = await shell.eval('active');
    await shell.eval("(() => { const t = tabs.find((x) => x.id === active); return t.webview.executeJavaScript('document.documentElement.requestFullscreen()', true); })()");
    const fsOn = await waitFor(async () => await shell.eval("document.body.classList.contains('fullscreen')"), 6000);
    check('a page fullscreen request hides the browser chrome', !!fsOn);
    const fsBoxes = await shell.eval(`(() => {
      const ids = ['tabstrip', 'toolbar', 'bmbar', 'findbar', 'side-rail', 'side-panel', 'pop-panel'];
      const out = {};
      for (const id of ids) {
        const el = document.getElementById(id);
        const s = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        out[id] = { display: s.display, visibility: s.visibility, left: Math.round(r.left),
          w: Math.round(r.width), h: Math.round(r.height) };
      }
      const v = document.getElementById('views').getBoundingClientRect();
      out.views = { w: Math.round(v.width), h: Math.round(v.height), top: Math.round(v.top), winW: innerWidth, winH: innerHeight };
      return out;
    })()`);
    check('the tab strip, rail and bars have no visible box',
      fsBoxes && ['tabstrip', 'toolbar', 'bmbar', 'findbar', 'side-rail']
        .every((id) => fsBoxes[id].display === 'none' && !fsBoxes[id].w && !fsBoxes[id].h),
      JSON.stringify(fsBoxes));
    check('the docked panel is hidden off-screen but still open',
      fsBoxes && fsBoxes['pop-panel'].visibility === 'hidden' && fsBoxes['pop-panel'].left < -1000 &&
      fsBoxes['pop-panel'].display !== 'none' &&
      await shell.eval("!document.getElementById('pop-panel').hidden"),
      JSON.stringify(fsBoxes['pop-panel']));
    check('the page fills the whole window',
      fsBoxes && fsBoxes.views.w === fsBoxes.views.winW && fsBoxes.views.h === fsBoxes.views.winH &&
      fsBoxes.views.top === 0, JSON.stringify(fsBoxes && fsBoxes.views));
    const fsFocus = await shell.eval(`(async () => {
      const t = tabs.find((x) => x.id === active);
      return { shell: document.activeElement && (document.activeElement.id || document.activeElement.tagName),
        page: await t.webview.executeJavaScript('document.hasFocus()') };
    })()`);
    check('the page owns the keyboard in fullscreen',
      fsFocus && fsFocus.shell !== 'url' && fsFocus.page === true, JSON.stringify(fsFocus));
    await shell.eval("(() => { const t = tabs.find((x) => x.id === active); return t.webview.executeJavaScript('document.exitFullscreen()', true); })()");
    const fsOff = await waitFor(async () => !(await shell.eval("document.body.classList.contains('fullscreen')")), 6000);
    check('leaving fullscreen restores the browser chrome', !!fsOff);
    const fsBack = await shell.eval(`(() => {
      const p = document.getElementById('pop-panel');
      const r = document.getElementById('side-rail');
      return { active, panel: !p.hidden, title: document.getElementById('pop-title').textContent,
        rail: getComputedStyle(r).display, strip: getComputedStyle(document.getElementById('tabstrip')).display,
        viewsW: Math.round(document.getElementById('views').getBoundingClientRect().width), winW: innerWidth };
    })()`);
    check('the active tab and the docked panel come back unchanged',
      fsBack && fsBack.active === fsActive && fsBack.panel && fsBack.title === 'Bookmarks' &&
      fsBack.rail === 'flex' && fsBack.strip === 'flex' && fsBack.viewsW < fsBack.winW - 100,
      JSON.stringify(fsBack));
    if (bm) {
      // The panel restores its scroll as the fullscreen layout settles; read it
      // after it reaches the saved position, not on the first frame back.
      const fsScroll = await waitFor(async () => {
        const y = Number(await bm.eval('scrollY'));
        return Math.abs(y - 250) < 2 ? y : '';
      }, 8000);
      check('the docked panel keeps its scroll position', Math.abs(Number(fsScroll) - 250) < 2, String(fsScroll));
    }
    await shell.eval("document.getElementById('pop-close').click(); 'ok'");

    // ---------- fullscreen: the sidebar keeps its scroll ----------
    await shell.eval("document.getElementById('btn-notes').click(); 'ok'");
    const notesTarget = await waitTarget(cdpPort, 'notes.html', 10000);
    check('the sidebar opens before fullscreen', !!notesTarget);
    if (notesTarget) {
      const notes = await connect(notesTarget.webSocketDebuggerUrl);
      try {
        await waitFor(async () => await notes.eval("!!document.getElementById('list')"), 6000);
        await sleep(400);
        await notes.eval("const d = document.createElement('div'); d.style.height = '2000px'; document.getElementById('list').appendChild(d); document.getElementById('list').scrollTop = 120; 'ok'");
        const nActive = await shell.eval('active');
        await shell.eval("(() => { const t = tabs.find((x) => x.id === active); return t.webview.executeJavaScript('document.documentElement.requestFullscreen()', true); })()");
        const nOn = await waitFor(async () => await shell.eval("document.body.classList.contains('fullscreen')"), 6000);
        check('a page fullscreen request hides the sidebar', !!nOn);
        const nBox = await shell.eval("(() => { const p = document.getElementById('side-panel'); const s = getComputedStyle(p); const r = p.getBoundingClientRect(); return { display: s.display, visibility: s.visibility, left: Math.round(r.left), hidden: p.hidden }; })()");
        check('the sidebar is hidden off-screen but stays open',
          nBox && nBox.visibility === 'hidden' && nBox.left < -1000 && nBox.hidden === false && nBox.display !== 'none',
          JSON.stringify(nBox));
        await shell.eval("(() => { const t = tabs.find((x) => x.id === active); return t.webview.executeJavaScript('document.exitFullscreen()', true); })()");
        await waitFor(async () => !(await shell.eval("document.body.classList.contains('fullscreen')")), 6000);
        const nBack = await shell.eval("(() => { const p = document.getElementById('side-panel'); return { open: !p.hidden, title: document.getElementById('side-title').textContent, active }; })()");
        check('the sidebar comes back on the same tab',
          nBack && nBack.open && nBack.title === 'Notes' && nBack.active === nActive, JSON.stringify(nBack));
        const nScroll = await notes.eval("document.getElementById('list').scrollTop");
        check('the sidebar keeps its scroll position', Math.abs(Number(nScroll) - 120) < 2, String(nScroll));
      } finally {
        notes.close();
      }
      await shell.eval("document.getElementById('side-close').click(); 'ok'");
    } else {
      check('the sidebar is hidden off-screen but stays open', false, 'no notes target');
      check('the sidebar comes back on the same tab', false, 'no notes target');
      check('the sidebar keeps its scroll position', false, 'no notes target');
    }

    // ---------- PDF viewer ----------
    await shell.eval(`navigate('http://127.0.0.1:${srvPort}/sample.pdf').then(() => 'ok').catch(() => 'ok')`);
    const pdfUrl = await waitFor(async () => {
      const u = await shell.eval("(() => { try { const t = tabs.find((x) => x.id === active); return t && t.webview ? t.webview.getURL() : ''; } catch { return ''; } })()");
      return /\/sample\.pdf$/.test(String(u)) ? u : '';
    }, 15000);
    check('PDF opens in a tab', !!pdfUrl);
    if (pdfUrl) {
      const pdfType = await shell.eval("(() => { try { const t = tabs.find((x) => x.id === active); return t.webview.executeJavaScript('document.contentType'); } catch { return ''; } })()");
      check('PDF viewer loads the document', pdfType === 'application/pdf', String(pdfType));
    } else {
      check('PDF viewer loads the document', false, 'no PDF tab');
    }

    // ---------- display sleep while a video plays ----------
    if (fs.existsSync(clipFile) && fs.statSync(clipFile).size > 0) {
      const logBefore = log.length;
      await shell.eval(`navigate('http://127.0.0.1:${srvPort}/video.html').then(() => 'ok')`);
      const blocked = await waitFor(() => /\[powersave\] blocked/.test(log.slice(logBefore)), 15000);
      check('a playing video blocks display sleep', !!blocked);
      const paused = await shell.eval(`(() => {
        try {
          const t = tabs.find((x) => x.id === active);
          return t.webview.executeJavaScript('(() => { const v = document.querySelector("video"); if (!v) return "novideo"; v.pause(); return "paused"; })()');
        } catch (e) { return 'error: ' + e.message; }
      })()`);
      check('the test page can pause its video', paused === 'paused', String(paused));
      const released = await waitFor(() => /\[powersave\] released/.test(log.slice(logBefore)), 10000);
      check('pausing the video releases display sleep', !!released);
    } else {
      console.log('skip display-sleep video checks (no ffmpeg clip)');
    }

    // ---------- screenshots ----------
    {
      const newestShot = (skip) => {
        try {
          const list = fs.readdirSync(shotDir)
            .filter((f) => /^darkblood-\d{8}-\d{6}(-\d+)?\.png$/.test(f))
            .map((f) => path.join(shotDir, f))
            .filter((f) => f !== skip);
          return list.length ? list[list.length - 1] : null;
        } catch { return null; }
      };
      await shell.eval("window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, shiftKey: true })); 'ok'");
      const picker = await waitFor(async () =>
        await shell.eval("!document.getElementById('shot-menu').hidden"), 5000);
      check('Ctrl+Shift+S opens the screenshot picker', !!picker);
      await shell.eval("document.querySelector('#shot-menu button[data-shot=\"visible\"]').click(); 'ok'");
      const visibleShot = await waitFor(() => newestShot(null), 10000);
      check('a visible-page screenshot is saved', !!visibleShot, 'no file');
      if (visibleShot) {
        const size = pngSize(visibleShot);
        // A headless window has no painted frame; check that the save made a
        // valid PNG, not a size that only a test fake could produce.
        check('the saved screenshot is a real PNG', !!size && size.width > 0 && size.height > 0, JSON.stringify(size));
      }

      // full page: a 3000 px page must give a much taller image than the window
      await shell.eval(`navigate('http://127.0.0.1:${srvPort}/tall.html').then(() => 'ok')`);
      await waitFor(async () =>
        (await shell.eval("(tabs.find((x) => x.id === active) || {}).title || ''")) === 'Tall Page', 10000);
      await shell.eval("window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, shiftKey: true })); 'ok'");
      const picker2 = await waitFor(async () =>
        await shell.eval("!document.getElementById('shot-menu').hidden"), 5000);
      check('the picker opens on the tall page', !!picker2);
      if (picker2) await shell.eval("document.querySelector('#shot-menu button[data-shot=\"full\"]').click(); 'ok'");
      const fullShot = await waitFor(() => newestShot(visibleShot), 15000);
      const shotToast = await shell.eval("document.querySelector('.host-toast') ? document.querySelector('.host-toast').textContent : ''");
      check('a full-page screenshot is saved', !!fullShot, 'no file; toast: ' + String(shotToast));
      if (fullShot) {
        const size = pngSize(fullShot);
        // The real CDP capture of the 3000 px page must reach the save path.
        check('the full-page mode reaches the capture', !!size && size.width > 0 && size.height >= 3000, JSON.stringify(size));
      }
    }

    // ---------- private window ----------
    await shell.eval("document.getElementById('btn-private').click(); 'ok'");
    const privTarget = await waitTarget(cdpPort, 'private=1', 15000);
    check('private window opens', !!privTarget);
    if (privTarget) {
      const priv = await connect(privTarget.webSocketDebuggerUrl);
      try {
        const privReady = await waitFor(async () =>
          await priv.eval("typeof navigate === 'function' && document.body.classList.contains('private')"));
        check('private window marks itself', !!privReady);
        const part = await priv.eval("PARTITION");
        check('private window uses a private partition', /^private-/.test(String(part)), String(part));
        await priv.eval(`navigate('http://127.0.0.1:${srvPort}/private.html').then(() => 'ok')`);
        const privTitle = await waitFor(async () =>
          (await priv.eval("(tabs.find((t) => t.id === active) || {}).title || ''")) === 'Private Test Page');
        check('private page opens', !!privTitle);
        await priv.eval(`navigate('http://127.0.0.1:${srvPort}/login.html').then(() => 'ok')`);
        const privateNativeCred = await waitFor(async () => await priv.eval(
          "(() => { const t = tabs.find((x) => x.id === active); if (!t || !t.webview) return false; " +
          "return t.webview.executeJavaScript('String(navigator.credentials.get).indexOf(\"native code\") >= 0').catch(() => false); })()"), 15000);
        check('private tabs never get the Proton Pass content script', !!privateNativeCred);
        const histClean = await waitFor(() => {
          try {
            const list = JSON.parse(fs.readFileSync(path.join(profile, 'history.json'), 'utf8'));
            return Array.isArray(list) && !list.some((e) => String(e.url).includes('/private.html'));
          } catch { return true; }
        }, 5000);
        check('private page stays out of history', !!histClean);
        const sessClean = await waitFor(() => {
          try {
            const list = JSON.parse(fs.readFileSync(path.join(profile, 'session.json'), 'utf8'));
            return Array.isArray(list) && !list.some((e) => String(e.url).includes('/private.html'));
          } catch { return true; }
        }, 5000);
        check('private page stays out of the saved session', !!sessClean);
        const privCookie = await priv.eval("(() => { const t = tabs.find((x) => x.id === active); return t.webview.executeJavaScript(\"document.cookie='dbpriv=1; path=/'; document.cookie\"); })()");
        check('private window keeps its own cookie', String(privCookie).includes('dbpriv=1'), String(privCookie));
        await priv.eval("window.darkblood.win('close'); 'ok'");
      } finally {
        priv.close();
      }
    } else {
      check('private window marks itself', false, 'no window');
      check('private window uses a private partition', false, 'no window');
      check('private page opens', false, 'no window');
      check('private page stays out of history', false, 'no window');
      check('private page stays out of the saved session', false, 'no window');
      check('private window keeps its own cookie', false, 'no window');
    }

    // a closed private window must not leave its cookies for the next one
    if (privTarget) {
      await waitFor(async () =>
        !(await targetList(cdpPort)).some((t) => t.url === privTarget.url), 5000);
    }
    await shell.eval("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, shiftKey: true, bubbles: true })); 'ok'");
    const priv2Target = await waitTarget(cdpPort, 'private=1', 15000);
    check('second private window opens', !!priv2Target);
    if (priv2Target) {
      const priv2 = await connect(priv2Target.webSocketDebuggerUrl);
      try {
        await waitFor(async () => await priv2.eval("typeof navigate === 'function'"));
        await priv2.eval(`navigate('http://127.0.0.1:${srvPort}/private.html').then(() => 'ok')`);
        await waitFor(async () =>
          (await priv2.eval("(tabs.find((t) => t.id === active) || {}).title || ''")) === 'Private Test Page');
        const cookie2 = await priv2.eval("(() => { const t = tabs.find((x) => x.id === active); return t.webview.executeJavaScript('document.cookie'); })()");
        check('private cookies do not survive the window', !String(cookie2).includes('dbpriv=1'), String(cookie2));
        await priv2.eval("window.darkblood.win('close'); 'ok'");
      } finally {
        priv2.close();
      }
    } else {
      check('private cookies do not survive the window', false, 'no window');
    }

    // ---------- one-click userscript install ----------
    await shell.eval(`navigate('http://127.0.0.1:${srvPort}/sample.user.js').then(() => 'ok')`);
    const usPrompt = await waitFor(async () =>
      await shell.eval("!document.getElementById('us-install').hidden"), 10000);
    check('userscript prompt opens', !!usPrompt);
    if (usPrompt) {
      const usName = await shell.eval("document.getElementById('us-name').textContent");
      check('prompt shows the userscript name', usName === 'UI Test Script', String(usName));
      await shell.eval("document.getElementById('us-ok').click(); 'ok'");
      const usClosed = await waitFor(async () =>
        await shell.eval("document.getElementById('us-install').hidden"));
      check('install closes the prompt', !!usClosed);
      const usSaved = await waitFor(() => {
        try {
          const list = JSON.parse(fs.readFileSync(path.join(profile, 'userscripts.json'), 'utf8'));
          return Array.isArray(list) && list.some((s) =>
            s && s.name === 'UI Test Script' && s.enabled === true && Array.isArray(s.matches));
        } catch { return false; }
      }, 8000);
      check('userscripts.json has the installed script', !!usSaved);
    } else {
      check('prompt shows the userscript name', false, 'no prompt');
      check('install closes the prompt', false, 'no prompt');
      check('userscripts.json has the installed script', false, 'no prompt');
    }

    // ---------- clear browsing data ----------
    await shell.eval("createTab(new URL('settings.html', location.href).href); 'ok'");
    const settingsTarget = await waitTarget(cdpPort, 'settings.html', 12000);
    check('settings page opens', !!settingsTarget);
    if (settingsTarget) {
      const settings = await connect(settingsTarget.webSocketDebuggerUrl);
      try {
        const ready = await waitFor(async () =>
          /Installed v/.test(await settings.eval("document.getElementById('upd-status').textContent")), 10000);
        check('privacy controls are ready', !!ready);
        if (hasPP) {
          const ppState = await settings.eval("document.getElementById('pp-state').textContent");
          check('Settings shows Proton Pass loaded', /Loaded/.test(String(ppState)), String(ppState));
        }
        const backupReady = await settings.eval(
          "!!document.getElementById('btn-backup') && !!document.getElementById('btn-restore')");
        check('backup controls are present', !!backupReady);
        if (ready) {
          const oldHistory = path.join(profile, 'history.json');
          fs.writeFileSync(oldHistory + '.bak', '[{"url":"https://old-history.test/"}]');
          fs.writeFileSync(oldHistory + '.tmp', '[{"url":"https://pending-history.test/"}]');
          await settings.eval(
            "document.getElementById('clear-cookies').checked = false;" +
            "document.getElementById('clear-cache').checked = false;" +
            "document.getElementById('clear-history').checked = true; 'ok'");
          await settings.eval("document.getElementById('btn-clear').click(); 'ok'");
          await settings.eval("document.getElementById('btn-clear').click(); 'ok'");
          const status = await waitFor(async () => {
            const t = await settings.eval("document.getElementById('clear-status').textContent");
            return /Cleared/.test(t) ? t : '';
          }, 8000);
          check('clearing history reports success', !!status, String(status));
          // Wait past the normal history debounce, including anything queued before clear.
          await sleep(650);
          const hasOldHistory = ['history.json', 'history.json.bak', 'history.json.tmp'].some((name) => {
            const file = path.join(profile, name);
            return fs.existsSync(file) && /127\.0\.0\.1|old-history|pending-history/.test(fs.readFileSync(file, 'utf8'));
          });
          check('clearing history removes old entries and their other copies', !hasOldHistory);
          await settings.eval("document.getElementById('f-abd').checked = true; document.getElementById('f-abd').dispatchEvent(new Event('change')); 'ok'");
          const abdOn = await waitFor(() => {
            try { return JSON.parse(fs.readFileSync(path.join(profile, 'settings.json'), 'utf8')).downloadsUseAbd === true; } catch { return false; }
          }, 5000);
          check('AB Download Manager can be enabled', !!abdOn);
        }
      } finally {
        settings.close();
      }
    }

    // ---------- AB Download Manager row and retry ----------
    // the settings tab took the focus and hid the panel: show it again so its
    // relay answers and the list is live before we read the row
    await shell.eval("if (document.getElementById('pop-panel').hidden) document.getElementById('btn-side-downloads').click(); 'ok'");
    await shell.eval(`navigate('http://127.0.0.1:${srvPort}/file2.bin').then(() => 'ok').catch(() => 'ok')`);
    // the panel's own 1.2 s timer is paused while the window is not shown, so
    // ask it to reread the list before each read and click
    const refreshPanel = () => dl.eval("window.__dbRefresh ? window.__dbRefresh() : null");
    const abdRow = await waitFor(async () => {
      await refreshPanel();
      return await dl.eval("[...document.querySelectorAll('.row .meta')].some((m) => /AB Download Manager/.test(m.textContent))");
    }, 12000);
    check('AB Download Manager row appears', !!abdRow);
    if (abdRow) {
      // read the buttons and click Retry in one evaluation: the panel re-renders
      // on every refresh, so separate reads can hit a replaced row
      const before = abdPosts.length;
      const abdInfo = await waitFor(async () => {
        await refreshPanel();
        const info = await dl.eval(`(() => {
          const r = [...document.querySelectorAll('.row')].find((x) => /AB Download Manager/.test(x.textContent));
          if (!r) return null;
          const retry = r.querySelector('button[title="Retry download"]');
          const remove = r.querySelector('button[title="Remove from list"]');
          if (retry) retry.click();
          return { buttons: r.querySelectorAll('button').length, retry: !!retry, remove: !!remove };
        })()`);
        return info && info.buttons === 2 ? info : null;
      }, 5000);
      check('AB Download Manager row has Retry and Remove', !!abdInfo && abdInfo.retry && abdInfo.remove, JSON.stringify(abdInfo));
      const retried = await waitFor(() => abdPosts.length > before, 5000);
      check('Retry sends the download to AB DM again', !!retried);
      const removed = await waitFor(async () => {
        await refreshPanel();
        const ok = await dl.eval(`(() => {
          const r = [...document.querySelectorAll('.row')].find((x) => /AB Download Manager/.test(x.textContent));
          const b = r && r.querySelector('button[title="Remove from list"]');
          if (b) b.click();
          return !!b;
        })()`);
        return ok;
      }, 5000);
      check('AB Download Manager row can be removed', !!removed);
      const abdGone = await waitFor(async () => {
        await refreshPanel();
        return !(await dl.eval("[...document.querySelectorAll('.row .meta')].some((m) => /AB Download Manager/.test(m.textContent))"));
      }, 5000);
      check('AB Download Manager row is gone', !!abdGone);
    } else {
      check('AB Download Manager row has Retry and Remove', false, 'no row');
      check('Retry sends the download to AB DM again', false, 'no row');
      check('AB Download Manager row can be removed', false, 'no row');
      check('AB Download Manager row is gone', false, 'no row');
    }

    // ---------- Proton VPN: installed by id from the Chrome Web Store ----------
    // The extension is standalone and its popup is the UI. Its Connect path
    // needs chrome.proxy and proxy auth, which this extension layer does not
    // provide; the check covers installation and the UI, not a tunnel.
    const vpnId = 'jplgfhpmjnbigmhklmmbgecoobifkmpa';
    const vpnInstall = await shell.eval(`window.darkblood.extInstall('${vpnId}')`);
    if (!vpnInstall || !vpnInstall.ok) {
      console.log('skip Proton VPN checks (' + ((vpnInstall && vpnInstall.error) || 'Chrome Web Store download failed') + ')');
    } else {
      check('Proton VPN installs from the Chrome Web Store',
        vpnInstall.id === vpnId && /Proton VPN/.test(String(vpnInstall.name)), JSON.stringify(vpnInstall));
      check('the Proton VPN install reports no app error', !/\[ext\] install failed/.test(log));
      const vpnBtn = await waitFor(async () => {
        const b = await shell.eval(`(() => {
          const l = document.getElementById('ext-actions');
          const bs = l && l.shadowRoot ? Array.from(l.shadowRoot.querySelectorAll('button.action')) : [];
          const x = bs.find((n) => /Proton VPN/.test(n.title));
          if (!x) return null;
          const r = x.getBoundingClientRect();
          return { title: x.title, w: Math.round(r.width) };
        })()`);
        return b && b.title ? b : null;
      }, 8000);
      check('the Proton VPN action is in the toolbar', !!vpnBtn, JSON.stringify(vpnBtn));
      if (vpnBtn) {
        await shell.eval("(() => { const l = document.getElementById('ext-actions'); const b = Array.from(l.shadowRoot.querySelectorAll('button.action')).find((n) => /Proton VPN/.test(n.title)); b.click(); return 'ok'; })()");
        const vpnPopup = await waitFor(async () =>
          (await targetList(cdpPort)).find((t) => t.type === 'page' &&
            t.url.startsWith(`chrome-extension://${vpnId}/`) && /popup\.html/.test(t.url)), 10000);
        check('the Proton VPN popup opens', !!vpnPopup, vpnPopup && vpnPopup.url);
        if (vpnPopup) {
          const c = await connect(vpnPopup.webSocketDebuggerUrl);
          try {
            const ui = await waitFor(async () =>
              await c.eval("!!document.querySelector('#sign-in-view, #logged-view, img[alt=\"Proton VPN\"]')"), 8000);
            check('the Proton VPN popup shows its UI', !!ui);
            const proxyApis = await c.eval("!!(chrome.proxy && chrome.proxy.settings && " +
              "typeof chrome.proxy.settings.set === 'function' && chrome.proxy.onProxyError && " +
              "typeof chrome.proxy.onProxyError.addListener === 'function' && " +
              "chrome.webRequest && chrome.webRequest.onAuthRequired && " +
              "typeof chrome.webRequest.onAuthRequired.addListener === 'function' && " +
              "chrome.privacy && chrome.privacy.network && chrome.privacy.network.webRTCIPHandlingPolicy && " +
              "typeof chrome.privacy.network.webRTCIPHandlingPolicy.get === 'function')");
            check('the Proton VPN popup has the proxy and proxy-auth APIs', !!proxyApis);
          } finally { c.close(); }
        }
      }

      // The Settings button is the user's path. It uses the page relay and
      // the same production install function, and must report the result.
      await shell.eval("createTab(new URL('settings.html#vpn', location.href).href); 'ok'");
      const vpnSettings = await waitTarget(cdpPort, 'settings.html#vpn', 12000);
      if (vpnSettings) {
        const s = await connect(vpnSettings.webSocketDebuggerUrl);
        try {
          const shown = await waitFor(async () => {
            const st = await s.eval("document.getElementById('vpn-state') ? document.getElementById('vpn-state').textContent : ''");
            const btn = await s.eval("document.getElementById('btn-vpn') ? document.getElementById('btn-vpn').textContent : ''");
            return /Loaded, version/.test(String(st)) && /Reinstall/.test(String(btn)) ? { st, btn } : null;
          }, 10000);
          check('Settings shows Proton VPN installed', !!shown, JSON.stringify(shown));
          if (shown) {
            await s.eval("document.getElementById('btn-vpn').click(); 'ok'");
            const busy = await waitFor(async () => await s.eval("document.getElementById('btn-vpn').disabled"), 3000);
            check('Settings starts the Proton VPN reinstall', !!busy);
            const done = await waitFor(async () => {
              const r = await s.eval("(() => ({ d: document.getElementById('btn-vpn').disabled, t: document.getElementById('vpn-state').textContent }))()");
              return r && r.d === false && /Loaded, version/.test(String(r.t)) ? r : null;
            }, 30000);
            check('Settings reinstalls Proton VPN', !!done, JSON.stringify(done));
          }
        } finally { s.close(); }
      } else {
        check('Settings shows Proton VPN installed', false, 'no settings target');
      }
    }

    // ---------- an extension's own sign-in flow ----------
    // Proton Pass starts sign-in with chrome.tabs.create and then closes its
    // popup; other extensions use chrome.windows.create or navigate the popup
    // itself. All three must leave the anchored panel alive and show the page.
    const winFixtureBtn = await waitFor(async () => {
      const b = await shell.eval(`(() => {
        const l = document.getElementById('ext-actions');
        const bs = l && l.shadowRoot ? Array.from(l.shadowRoot.querySelectorAll('button.action')) : [];
        const x = bs.find((n) => /Window Fixture/.test(n.title));
        if (!x) return null;
        const r = x.getBoundingClientRect();
        return { title: x.title, w: Math.round(r.width), right: Math.round(r.right), win: innerWidth };
      })()`);
      return b && b.title ? b : null;
    }, 8000);
    check('the window fixture is in the toolbar', !!winFixtureBtn, JSON.stringify(winFixtureBtn));
    if (winFixtureBtn) {
      const findPopup = async () =>
        (await targetList(cdpPort)).find((t) => t.type === 'page' &&
          /^chrome-extension:\/\/[a-p]{32}\/popup\.html/.test(t.url) &&
          /Window Fixture/.test(t.title || ''));
      const clickAction = () => shell.eval(`(() => {
        const l = document.getElementById('ext-actions');
        const bs = l && l.shadowRoot ? Array.from(l.shadowRoot.querySelectorAll('button.action')) : [];
        const x = bs.find((n) => /Window Fixture/.test(n.title));
        if (!x) return false;
        x.click();
        return true;
      })()`);
      const openPopup = async () => {
        if (await findPopup()) {
          await clickAction();
          await waitFor(async () => !(await findPopup()), 4000);
        }
        await clickAction();
        return await waitFor(findPopup, 8000);
      };
      const closePopup = async () => {
        if (!(await findPopup())) return;
        await clickAction();
        await waitFor(async () => !(await findPopup()), 4000);
      };
      const clickInPopup = async (target, id) => {
        const c = await connect(target.webSocketDebuggerUrl);
        try {
          return await waitFor(async () => {
            const r = await c.eval("(() => { const b = document.getElementById('" + id + "'); if (!b) return ''; b.click(); return 'clicked'; })()");
            return r === 'clicked' ? r : '';
          }, 5000);
        } finally { c.close(); }
      };
      const apiText = async (target) => {
        const c = await connect(target.webSocketDebuggerUrl);
        try {
          return await waitFor(async () => {
            const t = await c.eval("document.getElementById('api') ? document.getElementById('api').textContent : ''");
            return /id=/.test(String(t)) ? t : '';
          }, 8000);
        } finally { c.close(); }
      };

      // 1. Proton Pass's path: a tab, then the extension closes its popup.
      let popTarget = await openPopup();
      check('the window fixture popup opens', !!popTarget, popTarget && popTarget.url);
      const popupId = popTarget && (popTarget.url.match(/^chrome-extension:\/\/([a-p]{32})\//) || [])[1];
      const extBase = popupId ? `chrome-extension://${popupId}/` : '';
      if (popTarget && popupId) {
        check('the fixture can start a tab sign-in', !!(await clickInPopup(popTarget, 'open-tab')));
        const tabTarget = await waitFor(async () =>
          (await targetList(cdpPort)).find((t) => t.type === 'page' &&
            t.url.startsWith(extBase + 'signin.html?mode=tab')), 10000);
        check('a tab sign-in page opens', !!tabTarget, tabTarget && tabTarget.url);
        // The fixture closes its own popup 400 ms after the tab request, as
        // Proton Pass does. Wait for that close before checking the panel.
        await sleep(800);
        const stayed = await waitFor(async () => !!(await findPopup()), 3000);
        check('the popup stays open after the tab sign-in starts', !!stayed);
        await closePopup();
      }

      // 2. windows.create: the extension asks for its own window.
      popTarget = await openPopup();
      if (popTarget && popupId) {
        check('the fixture can start a window sign-in', !!(await clickInPopup(popTarget, 'open-window')));
        const signTarget = await waitFor(async () =>
          (await targetList(cdpPort)).find((t) => t.type === 'page' &&
            t.url.startsWith(extBase + 'signin.html?mode=window')), 10000);
        check('chrome.windows.create opens the extension page', !!signTarget, signTarget && signTarget.url);
        const stayed = await waitFor(async () => !!(await findPopup()), 3000);
        check('the popup stays open after the window sign-in starts', !!stayed);
        if (signTarget) {
          const text = await apiText(signTarget);
          check('the sign-in window has the extension API',
            String(text).includes(`id=${popupId}`) &&
              String(text).includes(`chrome-extension://${popupId}`), String(text));
          const c = await connect(signTarget.webSocketDebuggerUrl);
          try { await c.eval("window.close(); 'ok'"); } catch {} finally { c.close(); }
        }
      }

      // 3. self-navigation: the popup itself shows the sign-in page.
      popTarget = await findPopup() || await openPopup();
      if (popTarget && popupId) {
        check('the fixture can start an in-popup sign-in', !!(await clickInPopup(popTarget, 'open-self')));
        const selfTarget = await waitFor(async () =>
          (await targetList(cdpPort)).find((t) => t.type === 'page' &&
            t.url.startsWith(extBase + 'signin.html?mode=self')), 8000);
        check('the popup shows the sign-in page it navigates to', !!selfTarget, selfTarget && selfTarget.url);
        if (selfTarget) {
          const text = await apiText(selfTarget);
          check('the in-popup sign-in page has the extension API',
            String(text).includes(`id=${popupId}`), String(text));
        }
      }
      await closePopup();
    }

    // ---------- chrome.proxy, proxy auth and privacy through a real proxy ----------
    check('the local test proxy is running', !!localProxy && localProxy.port > 0);
    const loadProxyPage = async (name, expected) => {
      const url = `http://proxy-test.test:${srvPort}/${name}.html?t=${Date.now()}`;
      try { await shell.eval(`navigate(${JSON.stringify(url)}).then(() => 'ok')`); } catch {}
      return await waitFor(async () => {
        const s = await shell.eval("(() => { const t = tabs.find((x) => x.id === active); " +
          "if (!t) return null; let src = ''; try { src = t.webview ? t.webview.getURL() : ''; } catch {} " +
          "return { url: t.url || '', title: t.title || '', src: src || '' }; })()");
        return s && (s.url === url || s.src === url) && s.title === expected ? s.title : '';
      }, 15000);
    };
    const directBaseline = await loadProxyPage('proxy-target', 'DIRECT');
    check('normal browsing is direct before any proxy is set',
      directBaseline === 'DIRECT' && originHits.length > 0, String(directBaseline));

    const proxyAction = await waitFor(async () => {
      const b = await shell.eval(`(() => {
        const l = document.getElementById('ext-actions');
        const bs = l && l.shadowRoot ? Array.from(l.shadowRoot.querySelectorAll('button.action')) : [];
        const x = bs.find((n) => /Proxy Test Fixture/.test(n.title));
        if (!x) return null;
        return { title: x.title };
      })()`);
      return b && b.title ? b : null;
    }, 8000);
    check('the proxy fixture action is in the toolbar', !!proxyAction, JSON.stringify(proxyAction));
    if (proxyAction) {
      await shell.eval("(() => { const l = document.getElementById('ext-actions'); const b = Array.from(l.shadowRoot.querySelectorAll('button.action')).find((n) => /Proxy Test Fixture/.test(n.title)); b.click(); return 'ok'; })()");
      const controlTarget = await waitFor(async () =>
        (await targetList(cdpPort)).find((t) => t.type === 'page' &&
          /^chrome-extension:\/\/[a-p]{32}\/control\.html/.test(t.url)), 10000);
      check('the proxy fixture control popup opens', !!controlTarget, controlTarget && controlTarget.url);
      if (controlTarget) {
        // Navigating a guest focuses it and legitimately closes the action popup.
        // Keep the fixture controller in its own extension window.
        const controllerUrl = controlTarget.url + '?controller=1';
        const popup = await connect(controlTarget.webSocketDebuggerUrl);
        try {
          const launched = await waitFor(() => popup.eval("typeof chrome.windows?.create === 'function'"));
          if (!launched) throw new Error('proxy fixture popup did not load its APIs');
          await popup.eval(`chrome.windows.create({ url: ${JSON.stringify(controllerUrl)}, type: 'popup' }).then(() => 'ok')`);
        } finally { popup.close(); }
        const controller = await waitTarget(cdpPort, controllerUrl);
        if (!controller) throw new Error('proxy fixture controller did not open');
        const control = await connect(controller.webSocketDebuggerUrl);
        const send = (message) => control.eval(
          `new Promise((resolve) => { try { chrome.runtime.sendMessage(${JSON.stringify(message)}, (r) => resolve(r === undefined ? null : r)); } catch (e) { resolve({ ok: false, error: String(e && e.message || e) }); } })`);
        try {
          const ready = await waitFor(async () => {
            const s = await send({ op: 'state' });
            return s && Array.isArray(s.auth) ? s : null;
          }, 10000);
          check('the proxy fixture background answers', !!ready, JSON.stringify(ready));
          check('the proxy fixture installed its auth listener', !!ready && !ready.listenerError,
            ready && ready.listenerError);

          const fixed = { mode: 'fixed_servers', rules: {
            singleProxy: { scheme: 'http', host: '127.0.0.1', port: localProxy.port }
          } };
          const setResult = await send({ op: 'proxy-set', value: fixed });
          check('the extension sets a fixed proxy through chrome.proxy.settings.set',
            !!setResult && setResult.ok !== false, JSON.stringify(setResult));
          const got = await send({ op: 'proxy-get' });
          check('chrome.proxy.settings.get returns the fixed mode',
            !!got && got.value && got.value.mode === 'fixed_servers', JSON.stringify(got));

          const beforeProxy = localProxy.state.log.length;
          const originBefore = originHits.length;
          const proxied = await loadProxyPage('proxy-target', 'VIA_PROXY');
          const proxyEntry = localProxy.state.log.find((e) =>
            /proxy-test\.test/.test(e.url) && /\/proxy-target\.html/.test(e.url));
          check('the fixed proxy is used for the page request',
            proxied === 'VIA_PROXY' && !!proxyEntry, proxied + ' ' + JSON.stringify(proxyEntry));
          check('the origin was not used while the proxy was active',
            originHits.length === originBefore);
          check('the proxy request count grew once', localProxy.state.log.length > beforeProxy);

          const clearResult = await send({ op: 'proxy-clear' });
          check('chrome.proxy.settings.clear succeeds', !!clearResult && clearResult.ok !== false,
            JSON.stringify(clearResult));
          const logBeforeDirect = localProxy.state.log.length;
          const originBeforeDirect = originHits.length;
          const directAgain = await loadProxyPage('proxy-target', 'DIRECT');
          check('clear sends the next page back to the origin',
            directAgain === 'DIRECT' && originHits.length > originBeforeDirect, String(directAgain));
          check('the cleared page did not touch the proxy',
            localProxy.state.log.length === logBeforeDirect);

          // Proton VPN sets singleProxy.scheme to "https", so the proxy itself
          // is reached over TLS. Prove that rule mapping against a TLS proxy.
          const tlsFixed = { mode: 'fixed_servers', rules: {
            singleProxy: { scheme: 'https', host: '127.0.0.1', port: tlsProxy.port }
          } };
          const tlsSet = await send({ op: 'proxy-set', value: tlsFixed });
          check('an HTTPS proxy can be set for the TLS check', !!tlsSet && tlsSet.ok !== false,
            JSON.stringify(tlsSet));
          const httpLogBeforeTls = localProxy.state.log.length;
          const tlsPage = await loadProxyPage('proxy-tls-target', 'VIA_HTTPS_PROXY');
          const tlsEntry = tlsProxy.state.log.find((e) =>
            /proxy-test\.test/.test(e.url) && /\/proxy-tls-target\.html/.test(e.url));
          check('an HTTPS single proxy is reached over TLS',
            tlsPage === 'VIA_HTTPS_PROXY' && !!tlsEntry, tlsPage + ' ' + JSON.stringify(tlsEntry));
          check('the HTTPS proxy did not fall back to the HTTP proxy',
            localProxy.state.log.length === httpLogBeforeTls);
          await send({ op: 'proxy-clear' });

          localProxy.state.requireAuth = true;
          const authSet = await send({ op: 'proxy-set', value: fixed });
          check('the proxy can be set for the auth test', !!authSet && authSet.ok !== false,
            JSON.stringify(authSet));
          const authPage = await loadProxyPage('auth-target', 'VIA_PROXY_AUTH');
          check('the proxy challenges and the extension answers', authPage === 'VIA_PROXY_AUTH',
            String(authPage) + ' challenges=' + localProxy.state.challenges +
            ' log=' + JSON.stringify(localProxy.state.log.slice(-2)));
          const authEntry = localProxy.state.authLog.find((e) => /\/auth-target\.html/.test(e.url));
          check('the proxy received a Proxy-Authorization header', !!authEntry, JSON.stringify(authEntry));
          if (authEntry) {
            const b64 = String(authEntry.authorization).replace(/^Basic\s+/i, '');
            check('the proxy received the extension credentials',
              Buffer.from(b64, 'base64').toString() === 'proxy-user:proxy-pass', authEntry.authorization);
          }
          const authState = await send({ op: 'state' });
          check('the extension listened to a proxy auth challenge',
            !!authState && authState.auth.some((a) => a.isProxy), JSON.stringify(authState && authState.auth));

          localProxy.state.requireAuth = false;
          const bad = { mode: 'fixed_servers', rules: {
            singleProxy: { scheme: 'http', host: '127.0.0.1', port: 1 }
          } };
          const badSet = await send({ op: 'proxy-set', value: bad });
          check('a bad proxy can be set for the error check', !!badSet && badSet.ok !== false,
            JSON.stringify(badSet));
          try { await shell.eval(`navigate(${JSON.stringify(`http://proxy-test.test:${srvPort}/proxy-error.html?t=${Date.now()}`)}).then(() => 'ok')`); } catch {}
          const errorState = await waitFor(async () => {
            const s = await send({ op: 'state' });
            return s && Array.isArray(s.errors) && s.errors.length ? s : null;
          }, 15000);
          check('chrome.proxy.onProxyError fires for a failed proxy request',
            !!errorState && /PROXY|TUNNEL|PAC/.test(String(errorState.errors[0].error)),
            errorState && JSON.stringify(errorState.errors[0]));

          const privacy = await control.eval("new Promise((resolve) => { try { " +
            "chrome.privacy.network.webRTCIPHandlingPolicy.get({}, (r) => resolve(r)); " +
            "} catch (e) { resolve({ error: String(e && e.message || e) }); } })");
          check('chrome.privacy returns a value without throwing',
            !!privacy && typeof privacy.value === 'string' && !!privacy.levelOfControl, JSON.stringify(privacy));

          await send({ op: 'proxy-clear' });
        } finally {
          try { await control.eval("setTimeout(() => window.close(), 0); 'ok'"); } catch {}
          control.close();
        }
      }
    }
  } catch (e) {
    console.log('FAIL test run — ' + e.message);
    fail++;
  } finally {
    try { shell && shell.close(); } catch {}
    try { bm && bm.close(); } catch {}
    try { dl && dl.close(); } catch {}
    try { app.kill('SIGTERM'); } catch {}
    await sleep(800);
    try { if (app.exitCode === null && app.signalCode === null) app.kill('SIGKILL'); } catch {}
    try { if (localProxy) await localProxy.close(); } catch {}
    try { if (tlsProxy) await tlsProxy.close(); } catch {}
    await new Promise((r) => server.close(r));
    await new Promise((r) => abdServer.close(r));
    if (fail) {
      const tail = log.trim().split('\n').slice(-30).join('\n');
      if (tail) console.log('\n--- app log (last lines) ---\n' + tail);
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log(fail ? `\n${fail} check(s) failed` : '\nall checks passed');
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error(e && e.stack || e);
  process.exit(1);
});
