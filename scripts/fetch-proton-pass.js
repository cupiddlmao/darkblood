// Fetch the Proton Pass CRX from the Chrome Web Store update service and unpack
// it into extensions/proton-pass. Run it again to update the extension.
// Usage: node scripts/fetch-proton-pass.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const AdmZip = require('adm-zip');

const ID = 'ghmbeldphafepmbegfdlkpapadhbakde';
const OUT = path.join(__dirname, '..', 'extensions', 'proton-pass');
const URL = 'https://clients2.google.com/service/update2/crx' +
  '?response=redirect&acceptformat=crx2,crx3&prodversion=138.0.7204.251' +
  '&prodchannel=stable&os=linux&arch=x64' +
  '&x=' + encodeURIComponent('id=' + ID + '&installsource=ondemand&uc');

function fetchBuf(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('too many redirects'));
    https.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return fetchBuf(new URL(res.headers.location, url).href, redirects + 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('download failed: HTTP ' + res.statusCode));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    }).on('error', reject);
  });
}

(async () => {
  console.log('fetching Proton Pass (' + ID + ')…');
  const crx = await fetchBuf(URL);
  if (crx.slice(0, 4).toString() !== 'Cr24') throw new Error('not a CRX file');
  const headerLen = crx.readUInt32LE(8);
  const zip = new AdmZip(crx.slice(12 + headerLen));
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  zip.extractAllTo(OUT, true);
  const manifest = JSON.parse(fs.readFileSync(path.join(OUT, 'manifest.json'), 'utf8'));
  console.log('unpacked ' + manifest.name + ' ' + manifest.version + ' to ' + OUT);
})().catch((e) => {
  console.error('fetch failed:', e.message);
  process.exit(1);
});
