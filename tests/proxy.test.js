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

console.log('\n' + pass + ' proxy checks passed');
