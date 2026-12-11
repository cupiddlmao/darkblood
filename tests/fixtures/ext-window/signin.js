const mode = new URLSearchParams(location.search).get('mode') || 'unknown';
document.getElementById('mode').textContent = 'mode=' + mode;

try {
  document.getElementById('api').textContent =
    'id=' + chrome.runtime.id + '\norigin=' + location.origin;
} catch (error) {
  document.getElementById('api').textContent = 'error=' + error.message;
}

document.getElementById('done').addEventListener('click', () => window.close());
