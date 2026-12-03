// Hosts that get Google's Chrome client hints (main.js chromeBrandHeaders).
// The label after "google" has to be a real Google domain: google.com/.net/.org,
// a bare country domain (google.de), or a second level under a common public
// suffix (google.co.uk, google.com.au). Anything else, such as google.bad.com,
// belongs to someone else and must not get Google's headers.
const GOOGLE = /(?:^|\.)google\.(?:(?:com?|org|net|gov|edu|ac)\.[a-z]{2}|[a-z]{2}|com|net|org)$/;
const GOOGLE_SERVED = /(?:^|\.)(?:googleusercontent\.com|gstatic\.com)$/;

function isGoogleHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return GOOGLE.test(h) || GOOGLE_SERVED.test(h);
}

function isGoogleUrl(url) {
  try { return isGoogleHost(new URL(url).hostname); } catch { return false; }
}

module.exports = { isGoogleHost, isGoogleUrl };
