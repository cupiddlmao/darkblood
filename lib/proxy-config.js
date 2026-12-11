'use strict';
// Pure proxy configuration rules. main.js applies the result with
// session.setProxy(); this file stays free of Electron so npm test can check it.
//
// Chrome's ProxyConfig is smaller than Chromium's proxy grammar. The mapping
// here covers what Proton VPN and ordinary extensions use: direct, system,
// auto-detect, a fixed server set, and a PAC URL or inline PAC script.

const PROXY_SCHEMES = new Set(['http', 'https', 'socks4', 'socks5']);
const SERVER_KEYS = ['singleProxy', 'proxyForHttp', 'proxyForHttps', 'proxyForFtp', 'fallbackProxy'];
const PRIVACY_PATHS = [
  'network.networkPredictionEnabled',
  'network.webRTCIPHandlingPolicy',
  'services.autofillAddressEnabled',
  'services.autofillCreditCardEnabled',
  'services.passwordSavingEnabled',
  'websites.hyperlinkAuditingEnabled'
];

const PRIVACY_DEFAULTS = Object.freeze({
  'network.networkPredictionEnabled': true,
  'network.webRTCIPHandlingPolicy': 'default',
  'services.autofillAddressEnabled': true,
  'services.autofillCreditCardEnabled': true,
  'services.passwordSavingEnabled': true,
  'websites.hyperlinkAuditingEnabled': true
});

const fail = (error) => ({ ok: false, error });

function normalizeServer(value, name) {
  if (!value || typeof value !== 'object') return fail(name + ' must be an object');
  const scheme = String(value.scheme || 'http').toLowerCase();
  if (!PROXY_SCHEMES.has(scheme)) return fail(name + ' has an unsupported scheme');
  const host = String(value.host || '').trim();
  if (!host) return fail(name + ' has no host');
  const port = Number(value.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return fail(name + ' has no valid port');
  return { ok: true, server: { scheme, host, port } };
}

// Validate an extension's ProxyConfig and return only the fields darkblood
// understands. Unknown keys are dropped, not rejected: Chrome adds keys over
// time and an old browser ignores them too.
function normalizeProxyConfig(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return fail('Proxy config must be an object');
  }
  const mode = String(input.mode || 'system');
  if (mode === 'direct' || mode === 'system' || mode === 'auto_detect') {
    return { ok: true, config: { mode } };
  }
  if (mode === 'pac_script') {
    const pac = input.pacScript;
    if (!pac || typeof pac !== 'object') return fail('pac_script needs a pacScript object');
    if (typeof pac.url === 'string' && pac.url.trim()) {
      let u;
      try { u = new URL(pac.url); } catch { return fail('PAC URL is not valid'); }
      if (!/^(https?|file):$/.test(u.protocol)) return fail('PAC URL must be http, https or file');
      return { ok: true, config: { mode, pacScript: { url: u.href, mandatory: pac.mandatory === true } } };
    }
    if (typeof pac.data === 'string' && pac.data) {
      return { ok: true, config: { mode, pacScript: { data: pac.data, mandatory: pac.mandatory === true } } };
    }
    return fail('pac_script needs a URL or data');
  }
  if (mode !== 'fixed_servers') return fail('Unsupported proxy mode: ' + mode);

  const source = input.rules;
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return fail('fixed_servers needs a rules object');
  }
  const rules = {};
  for (const key of SERVER_KEYS) {
    if (source[key] === undefined || source[key] === null) continue;
    const one = normalizeServer(source[key], 'rules.' + key);
    if (!one.ok) return one;
    rules[key] = one.server;
  }
  if (!Object.keys(rules).some((k) => k !== 'bypassList')) {
    return fail('fixed_servers has no proxy server');
  }
  if (Array.isArray(source.bypassList)) {
    const bypass = source.bypassList.map((v) => String(v || '').trim()).filter(Boolean);
    if (bypass.length) rules.bypassList = bypass;
  }
  return { ok: true, config: { mode, rules } };
}

function proxyUrl(server) {
  // Chromium's proxy-uri grammar is [<proxy-scheme>"://"]<host>[:<port>].
  // Keep the scheme: Proton's singleProxy is an HTTPS (TLS) proxy, and an
  // unprefixed host would silently become a plain HTTP proxy.
  const host = server.host.includes(':') && !server.host.startsWith('[')
    ? '[' + server.host + ']'
    : server.host;
  return server.scheme + '://' + host + ':' + server.port;
}

function serverRule(server, protocol, fallback) {
  if (!server) {
    if (!fallback) return '';
    server = fallback;
  }
  return protocol + '=' + proxyUrl(server);
}

// Chromium proxy rules use one string. A singleProxy is used for every
// protocol; otherwise each proxyFor* goes to its protocol. A fallbackProxy
// fills the protocols that have no explicit entry.
function buildProxyRules(config) {
  const r = config && config.rules;
  if (!r) return '';
  const out = [];
  if (r.singleProxy) {
    if (/^socks/i.test(r.singleProxy.scheme)) {
      out.push('socks=' + proxyUrl(r.singleProxy));
    } else {
      out.push(serverRule(r.singleProxy, 'http'));
      out.push(serverRule(r.singleProxy, 'https'));
      out.push(serverRule(r.singleProxy, 'ftp'));
    }
  } else {
    out.push(serverRule(r.proxyForHttp, 'http', r.fallbackProxy));
    out.push(serverRule(r.proxyForHttps, 'https', r.fallbackProxy));
    out.push(serverRule(r.proxyForFtp, 'ftp', r.fallbackProxy));
    // Chromium's "other proxies" slot is the only one that covers ws/wss and
    // anything outside http/https/ftp. chrome.proxy's fallbackProxy covers
    // those, so keep it on that slot as well as filling the missing three.
    if (r.fallbackProxy) out.push('socks=' + proxyUrl(r.fallbackProxy));
  }
  return out.filter(Boolean).join(';');
}

// Convert a normalized config to Electron's ProxyConfig. Inline PAC data
// needs a file; main.js writes it and passes pacFile.
function toElectronProxy(config, pacFile) {
  if (!config) return fail('No proxy config');
  if (config.mode === 'direct' || config.mode === 'system' || config.mode === 'auto_detect') {
    return { ok: true, proxy: { mode: config.mode } };
  }
  if (config.mode === 'pac_script') {
    const p = config.pacScript || {};
    const url = pacFile || p.url;
    if (!url) return fail('PAC data has no file URL');
    return { ok: true, proxy: { mode: 'pac_script', pacScript: url } };
  }
  if (config.mode === 'fixed_servers') {
    const proxy = { mode: 'fixed_servers', proxyRules: buildProxyRules(config) };
    const bypass = config.rules && config.rules.bypassList;
    if (Array.isArray(bypass) && bypass.length) proxy.proxyBypassRules = bypass.join(';');
    return { ok: true, proxy };
  }
  return fail('Unsupported proxy mode: ' + config.mode);
}

// Chromium only reports a failed request. These are the proxy-specific net
// errors that can stand in for chrome.proxy.onProxyError; an origin error
// while a proxy is set is not reported as a proxy failure.
function isProxyError(error) {
  const e = String(error || '');
  return /^net::(ERR_PROXY_|ERR_TUNNEL_|ERR_PAC_|ERR_MANDATORY_PROXY_|ERR_SOCKS_|ERR_NO_SUPPORTED_PROXIES|ERR_PROXY_AUTH_UNSUPPORTED)/.test(e);
}

function privacyDefault(path) {
  return Object.prototype.hasOwnProperty.call(PRIVACY_DEFAULTS, path) ? PRIVACY_DEFAULTS[path] : undefined;
}

module.exports = {
  PROXY_SCHEMES,
  SERVER_KEYS,
  PRIVACY_PATHS,
  PRIVACY_DEFAULTS,
  normalizeProxyConfig,
  buildProxyRules,
  toElectronProxy,
  isProxyError,
  privacyDefault
};
