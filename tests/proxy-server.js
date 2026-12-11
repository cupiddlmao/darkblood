'use strict';
// A tiny HTTP or HTTPS proxy for the UI test. It never forwards: it answers the
// absolute-form request itself, so the page title proves whether Chromium used
// the proxy. It can demand Basic proxy auth and records the header.
//
// HTTPS mode makes the proxy itself speak TLS, which is what Chromium does for
// a proxy URI of https://host:port. Proton VPN sets singleProxy.scheme to
// "https", so the test has to cover it.

const { execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');

// A throwaway self-signed cert for 127.0.0.1. The test app runs with
// --ignore-certificate-errors, so only the test trusts it.
function makeCert() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-proxy-cert-'));
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', path.join(dir, 'key.pem'),
    '-out', path.join(dir, 'cert.pem'),
    '-days', '1', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1'
  ], { stdio: 'ignore' });
  return {
    dir,
    key: fs.readFileSync(path.join(dir, 'key.pem')),
    cert: fs.readFileSync(path.join(dir, 'cert.pem'))
  };
}

function startProxy(options = {}) {
  const secure = !!options.secure;
  return new Promise((resolve, reject) => {
    const state = {
      secure,
      port: 0,
      requireAuth: false,
      username: 'proxy-user',
      password: 'proxy-pass',
      log: [],
      authLog: [],
      challenges: 0
    };
    const expected = () => 'Basic ' + Buffer.from(state.username + ':' + state.password).toString('base64');
    const handler = (req, res) => {
      const entry = {
        method: req.method,
        url: req.url,
        authorization: String(req.headers['proxy-authorization'] || ''),
        at: Date.now()
      };
      state.log.push(entry);
      if (state.requireAuth) {
        if (entry.authorization !== expected()) {
          state.challenges++;
          res.writeHead(407, {
            'proxy-authenticate': 'Basic realm="darkblood-test"',
            'content-type': 'text/plain'
          });
          res.end('proxy authentication required');
          return;
        }
        state.authLog.push(entry);
        const body = '<!doctype html><title>VIA_PROXY_AUTH</title>' +
          '<h1>VIA_PROXY_AUTH</h1><p>proxy authentication accepted</p>';
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-length': Buffer.byteLength(body)
        });
        res.end(body);
        return;
      }
      const title = secure ? 'VIA_HTTPS_PROXY' : 'VIA_PROXY';
      const body = `<!doctype html><title>${title}</title><h1>${title}</h1>` +
        '<p>served by the local test proxy</p>';
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(body)
      });
      res.end(body);
    };

    let certDir = null;
    let server;
    try {
      if (secure) {
        const c = makeCert();
        certDir = c.dir;
        server = https.createServer({ key: c.key, cert: c.cert }, handler);
      } else {
        server = http.createServer(handler);
      }
    } catch (e) {
      if (certDir) fs.rmSync(certDir, { recursive: true, force: true });
      reject(e);
      return;
    }

    server.once('error', (e) => {
      if (certDir) fs.rmSync(certDir, { recursive: true, force: true });
      reject(e);
    });
    // Chromium keeps proxy connections alive; close must not wait for them.
    const sockets = new Set();
    server.on('connection', (s) => {
      sockets.add(s);
      s.on('close', () => sockets.delete(s));
    });
    server.listen(0, '127.0.0.1', () => {
      state.port = server.address().port;
      resolve({
        state,
        get port() { return state.port; },
        close() {
          return new Promise((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => {
              if (certDir) fs.rmSync(certDir, { recursive: true, force: true });
              done();
            });
          });
        }
      });
    });
  });
}

module.exports = { startProxy };
