// Proxy config mapping, proxy error classification and privacy defaults.
// No Electron and no network. Run with: npm test
'use strict';
const assert = require('assert');
const {
  normalizeProxyConfig, buildProxyRules, toElectronProxy, isProxyError,
  PRIVACY_PATHS, privacyDefault
} = require('../lib/proxy-config.js');

let pass = 0;
const ok = (name, fn) => {
  try {
    fn();
    pass++;
    console.log('ok   ' + name);
  } catch (e) {
    console.log('FAIL ' + name + ' — ' + e.message);
    process.exitCode = 1;
  }
};

ok('a single HTTP server covers HTTP, HTTPS and FTP', () => {
  const n = normalizeProxyConfig({
    mode: 'fixed_servers',
    rules: { singleProxy: { scheme: 'http', host: '127.0.0.1', port: 8080 } }
  });
  assert.strictEqual(n.ok, true);
  assert.strictEqual(buildProxyRules(n.config),
    'http=http://127.0.0.1:8080;https=http://127.0.0.1:8080;ftp=http://127.0.0.1:8080');
});

ok('a single HTTPS server stays an HTTPS proxy', () => {
  const n = normalizeProxyConfig({
    mode: 'fixed_servers',
    rules: { singleProxy: { scheme: 'https', host: 'proxy.example', port: 443 } }
  });
  assert.strictEqual(n.ok, true);
  assert.strictEqual(buildProxyRules(n.config),
    'http=https://proxy.example:443;https=https://proxy.example:443;ftp=https://proxy.example:443');
});

ok('an IPv6 proxy host is bracketed', () => {
  const n = normalizeProxyConfig({
    mode: 'fixed_servers',
    rules: { singleProxy: { scheme: 'https', host: '::1', port: 443 } }
  });
  assert.strictEqual(buildProxyRules(n.config),
    'http=https://[::1]:443;https=https://[::1]:443;ftp=https://[::1]:443');
});

ok('a single SOCKS server uses the socks rule', () => {
  const n = normalizeProxyConfig({
    mode: 'fixed_servers',
    rules: { singleProxy: { scheme: 'socks5', host: '127.0.0.1', port: 1080 } }
  });
  assert.strictEqual(buildProxyRules(n.config), 'socks=socks5://127.0.0.1:1080');
});

ok('per-scheme servers become their own rules', () => {
  const n = normalizeProxyConfig({
    mode: 'fixed_servers',
    rules: {
      proxyForHttp: { host: 'http-proxy', port: 3128 },
      proxyForHttps: { scheme: 'https', host: 'secure-proxy', port: 8443 }
    }
  });
  assert.strictEqual(buildProxyRules(n.config),
    'http=http://http-proxy:3128;https=https://secure-proxy:8443');
});

ok('a fallback fills protocols without their own proxy', () => {
  const n = normalizeProxyConfig({
    mode: 'fixed_servers',
    rules: {
      proxyForHttps: { host: 'secure-proxy', port: 8443 },
      fallbackProxy: { host: 'fallback', port: 9000 }
    }
  });
  assert.strictEqual(buildProxyRules(n.config),
    'http=http://fallback:9000;https=http://secure-proxy:8443;ftp=http://fallback:9000;socks=http://fallback:9000');
});

ok('bypassList is joined for Electron', () => {
  const n = normalizeProxyConfig({
    mode: 'fixed_servers',
    rules: {
      singleProxy: { host: '127.0.0.1', port: 8080 },
      bypassList: ['<local>', '*.example.com', '10.0.0.0/8']
    }
  });
  const e = toElectronProxy(n.config);
  assert.strictEqual(e.ok, true);
  assert.strictEqual(e.proxy.proxyBypassRules, '<local>;*.example.com;10.0.0.0/8');
});

ok('PAC URL and inline data are accepted', () => {
  const url = normalizeProxyConfig({ mode: 'pac_script', pacScript: { url: 'https://example.test/proxy.pac' } });
  assert.strictEqual(url.ok, true);
  assert.strictEqual(toElectronProxy(url.config).proxy.pacScript, 'https://example.test/proxy.pac');
  const data = normalizeProxyConfig({ mode: 'pac_script', pacScript: { data: 'function FindProxyForURL(){return "DIRECT";}' } });
  assert.strictEqual(data.ok, true);
  assert.strictEqual(toElectronProxy(data.config, 'file:///tmp/test.pac').proxy.pacScript, 'file:///tmp/test.pac');
});

ok('direct, system and auto_detect pass through', () => {
  for (const mode of ['direct', 'system', 'auto_detect']) {
    const n = normalizeProxyConfig({ mode });
    assert.strictEqual(n.ok, true);
    assert.strictEqual(toElectronProxy(n.config).proxy.mode, mode);
  }
});

ok('an invalid proxy config is rejected, not applied', () => {
  assert.strictEqual(normalizeProxyConfig({ mode: 'fixed_servers' }).ok, false);
  assert.strictEqual(normalizeProxyConfig({ mode: 'fixed_servers', rules: { singleProxy: { host: 'x', port: 0 } } }).ok, false);
  assert.strictEqual(normalizeProxyConfig({ mode: 'pac_script', pacScript: {} }).ok, false);
  assert.strictEqual(normalizeProxyConfig({ mode: 'not_a_mode' }).ok, false);
});

ok('proxy net errors are distinguished from origin errors', () => {
  assert.strictEqual(isProxyError('net::ERR_PROXY_CONNECTION_FAILED'), true);
  assert.strictEqual(isProxyError('net::ERR_TUNNEL_CONNECTION_FAILED'), true);
  assert.strictEqual(isProxyError('net::ERR_PAC_SCRIPT_FAILED'), true);
  assert.strictEqual(isProxyError('net::ERR_CONNECTION_REFUSED'), false);
});

ok('privacy reads have a default for every known flag', () => {
  for (const path of PRIVACY_PATHS) {
    assert.notStrictEqual(privacyDefault(path), undefined, path);
  }
  assert.strictEqual(privacyDefault('network.webRTCIPHandlingPolicy'), 'default');
});

// Exercise the real main-process bridge with in-memory Electron objects.
async function checkBridge() {
  const fs = require('node:fs');
  const vm = require('node:vm');
  const { EventEmitter } = require('node:events');
  const app = new EventEmitter();
  const ipcMain = new EventEmitter();
  const handles = new Map();
  ipcMain.handle = (name, fn) => handles.set(name, fn);
  const contexts = [];
  const mock = { app, ipcMain, webContents: { getAllWebContents: () => contexts } };
  const m = { exports: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../lib/proxy-bridge.js'), 'utf8'), {
    require: (id) => id === 'electron' ? mock : id === './proxy-config.js'
      ? require('../lib/proxy-config.js') : require(id),
    module: m, console: { log() {} }, setTimeout, clearTimeout
  });

  const extensions = new Map();
  const serviceWorkers = new EventEmitter();
  serviceWorkers.getAllRunning = () => ({});
  const workerEvents = [];
  serviceWorkers.startWorkerForScope = async (scope) => ({
    send: (channel, ...args) => workerEvents.push({ scope, channel, args })
  });
  const session = {
    extensions: { getExtension: (id) => extensions.get(id) },
    serviceWorkers,
    setProxy: async () => {},
    webRequest: { onErrorOccurred() {} }
  };
  const add = (letter, name) => {
    const id = letter.repeat(32);
    const prefix = 'chrome-extension://' + id + '/';
    extensions.set(id, { id, manifest: { permissions: ['proxy', 'webRequest', 'privacy'] } });
    return { prefix, event: frame(prefix + name) };
  };
  function frame(url) {
    const sender = Object.assign(new EventEmitter(), {
      id: contexts.length + 1,
      session,
      events: [],
      policies: [],
      getURL: () => url,
      isDestroyed: () => false,
      send(channel, ...args) { this.events.push({ channel, args }); },
      setWebRTCIPHandlingPolicy(value) { this.policies.push(value); }
    });
    contexts.push(sender);
    return { sender };
  }
  m.exports.setupProxyBridge(session);
  const owner = add('a', 'setup.html');
  const ownerSecond = frame(owner.prefix + 'other.html');
  const another = add('b', 'controls.html');
  const tab = frame('https://example.test');
  const path = 'network.webRTCIPHandlingPolicy';
  const policy = 'disable_non_proxied_udp';
  await handles.get('db-privacy:set')(owner.event, path, { value: policy });
  ok('WebRTC changes reach existing tabs immediately', () => {
    assert.strictEqual(tab.sender.policies.at(-1), policy);
  });
  const newTab = frame('https://example.test/new');
  app.emit('web-contents-created', {}, newTab.sender);
  ok('new tabs inherit the WebRTC choice and clear restores the default', () => {
    assert.strictEqual(newTab.sender.policies.at(-1), policy);
    handles.get('db-privacy:clear')(owner.event, path);
    assert.strictEqual(tab.sender.policies.at(-1), 'default');
    assert.strictEqual(newTab.sender.policies.at(-1), 'default');
  });

  await handles.get('db-proxy:set')(owner.event, { value: {
    mode: 'fixed_servers', rules: { singleProxy: { host: 'example.test', port: 8080 } }
  } });
  for (const event of [owner.event, ownerSecond, another.event]) {
    ipcMain.emit('db-proxy:auth-listener', event, { op: 'add', id: 'test' });
  }
  const calls = [];
  let prevented = false;
  const login = () => app.emit('login', { preventDefault() { prevented = true; } }, null,
    { url: 'https://example.test/' }, { isProxy: true }, (...args) => calls.push(args));
  const request = () => owner.event.sender.events.filter((e) => e.channel === 'db-proxy:auth-required').at(-1).args[0];
  login();
  await new Promise(setImmediate);
  const id = request();
  ok("only the proxy owner's contexts are asked to authenticate", () => {
    assert(prevented);
    assert(!another.event.sender.events.some((e) => e.channel === 'db-proxy:auth-required'));
    assert(workerEvents.some((e) => e.channel === 'db-proxy:auth-required' && e.scope === owner.prefix));
  });
  ipcMain.emit('db-proxy:auth-response', owner.event, id, null);
  ok('an owner context may abstain without cancelling the whole request', () => {
    assert.deepStrictEqual(calls, []);
  });
  ipcMain.emit('db-proxy:auth-response', ownerSecond, id,
    { authCredentials: { username: 'fixture', password: 'test-only' } });
  ok('the later owner response supplies credentials exactly once', () => {
    assert.deepStrictEqual(calls, [['fixture', 'test-only']]);
  });
  login();
  ipcMain.emit('db-proxy:auth-response', ownerSecond, request(), { cancel: true });
  ok('explicit cancellation by a delivery target still cancels immediately', () => {
    assert.deepStrictEqual(calls.at(-1), []);
    assert.strictEqual(calls.length, 2);
  });
  await handles.get('db-proxy:clear')(owner.event, {});
  prevented = false;
  login();
  ok('system or direct mode does not hand credentials to unrelated extensions', () => {
    assert.strictEqual(prevented, false);
  });
}

checkBridge().then(() => console.log('\n' + pass + ' proxy checks passed'), (error) => {
  console.error(error);
  process.exitCode = 1;
});
