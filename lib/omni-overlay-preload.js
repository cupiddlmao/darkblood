'use strict';

const { ipcRenderer } = require('electron');

// A trusted, sandboxed view. History and bookmarks are untrusted text and
// are never interpolated as HTML, executed, or navigated to by this view.
let latest = null;
function paint() {
  const list = document.getElementById('omni');
  if (!list || !latest) return;
  const { rev, rows } = latest;
  list.replaceChildren(...rows.map((item, index) => {
    const row = document.createElement('div');
    row.className = 'omni-item';
    if (item.notice) {
      row.classList.add('notice');
      row.textContent = item.title;
      return row;
    }
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(item.selected));
    if (item.selected) row.classList.add('sel');
    const ico = document.createElement('span');
    ico.className = 'ico';
    ico.textContent = item.icon;
    const txt = document.createElement('span');
    txt.className = 'txt';
    const title = document.createElement('span');
    title.className = 't';
    title.textContent = item.title;
    const address = document.createElement('span');
    address.className = 'u';
    address.textContent = item.address;
    txt.append(title, address);
    row.append(ico, txt);
    row.addEventListener('pointerdown', (event) => {
      if (!event.isPrimary || event.button !== 0) return;
      event.preventDefault();
      ipcRenderer.send('omni-overlay:pick', { rev, index });
    });
    return row;
  }));
  list.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
}

ipcRenderer.on('omni-overlay:render', (_event, data) => { latest = data; paint(); });
window.addEventListener('DOMContentLoaded', paint);
