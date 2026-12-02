// "Check for updates": asks GitHub for the latest published release and says
// whether it is newer than the running version. Releases are tagged vMAJOR.MINOR.PATCH.
//
// fetch is injected (Electron's net.fetch in main.js) so tests can stand in
// for the network.

const REPO = 'cupiddlmao/darkblood';
const LATEST_API = `https://api.github.com/repos/${REPO}/releases/latest`;
const RELEASES_PAGE = `https://github.com/${REPO}/releases`;

// "v1.2.3" or "1.2.3" -> [1, 2, 3]; anything else -> null
function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v || '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function isNewerVersion(latest, current) {
  const a = parseVersion(latest);
  const b = parseVersion(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

// Always resolves; problems are reported in result.error so the settings page
// can show them instead of throwing.
async function checkForUpdate({ fetch, current }) {
  const result = { current, latest: null, available: false, url: RELEASES_PAGE, error: null };
  try {
    const res = await fetch(LATEST_API, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'darkblood/' + current },
      signal: AbortSignal.timeout(10000)
    });
    if (res.status === 404) {
      result.error = 'No release has been published on GitHub yet';
      return result;
    }
    if (!res.ok) throw new Error('GitHub answered HTTP ' + res.status);
    const release = await res.json();
    const tag = String(release.tag_name || '');
    if (!parseVersion(tag)) throw new Error('unrecognised release tag "' + tag + '"');
    result.latest = tag.replace(/^v/, '');
    result.available = isNewerVersion(tag, current);
    if (typeof release.html_url === 'string' && release.html_url.startsWith('https://github.com/')) {
      result.url = release.html_url;
    }
  } catch (e) {
    result.error = 'Could not check GitHub: ' + e.message;
  }
  return result;
}

module.exports = { checkForUpdate, isNewerVersion, parseVersion, RELEASES_PAGE };
