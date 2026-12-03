#!/usr/bin/env python3
"""One-shot import from Brave: bookmarks + history into darkblood.

Reads ~/.config/BraveSoftware/Brave-Browser/Default/{Bookmarks,History}.
Safe to re-run: existing darkblood entries are kept and duplicates skipped.
History is copied to a private temporary directory first because Brave locks
its SQLite while running.

Usage:
  import-brave.py              bookmarks and history
  import-brave.py bookmarks    bookmarks only
  import-brave.py history      history only
"""
import json, os, shutil, sqlite3, tempfile, time, sys

DATA = os.path.expanduser('~/.config/darkblood-browser')
BRAVE = os.path.expanduser('~/.config/BraveSoftware/Brave-Browser/Default')
HISTORY_MAX = 5000

def load(name):
    p = os.path.join(DATA, name)
    if os.path.exists(p):
        with open(p) as f:
            return json.load(f)
    return []

def save(name, arr):
    # Atomic, like lib/store.js: a crash or full disk mid-write must not leave
    # the browser's live file truncated. Write a sibling temp file, fsync it,
    # then rename over the target - the rename is atomic.
    p = os.path.join(DATA, name)
    tmp = p + '.tmp'
    with open(tmp, 'w') as f:
        json.dump(arr, f)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, p)

def norm(u):
    return u.rstrip('/')

# ---------- bookmarks ----------
def walk(node, out):
    if node.get('type') == 'url' and node.get('url', '').startswith('http'):
        out.append({'name': node.get('name') or node['url'], 'url': node['url']})
    for c in node.get('children', []) or []:
        walk(c, out)

what = sys.argv[1].lower() if len(sys.argv) > 1 else 'all'
if what not in ('all', 'bookmarks', 'history'):
    print(__doc__)
    sys.exit(1)

if what in ('all', 'bookmarks'):
    bookmarks = load('bookmarks.json')
    have = {norm(b['url']) for b in bookmarks}
    src = os.path.join(BRAVE, 'Bookmarks')
    added_b = 0
    if os.path.exists(src):
        with open(src) as f:
            tree = json.load(f)['roots']
        flat = []
        for root in tree.values():
            if isinstance(root, dict):
                walk(root, flat)
        for e in flat:
            if norm(e['url']) not in have:
                bookmarks.append({'url': e['url'], 'title': e['name'], 'ts': int(time.time() * 1000), 'scrollY': 0})
                have.add(norm(e['url']))
                added_b += 1
        save('bookmarks.json', bookmarks)
    print(f'bookmarks: +{added_b} imported, {len(bookmarks)} total')

# ---------- history ----------
if what in ('all', 'history'):
    have_h = {norm(h['url']) for h in load('history.json')}
    history = load('history.json')
    added_h = 0
    src = os.path.join(BRAVE, 'History')
    if os.path.exists(src):
        # a fresh private directory, not a fixed /tmp name: a pre-planted
        # symlink must not be able to redirect the copy over another file
        tmpdir = tempfile.mkdtemp(prefix='darkblood-brave-')
        tmp = os.path.join(tmpdir, 'History')
        try:
            shutil.copy(src, tmp)  # brave keeps the file locked; read the copy
            con = sqlite3.connect(tmp)
            try:
                rows = con.execute('SELECT url, title, last_visit_time FROM urls WHERE url LIKE "http%"').fetchall()
            finally:
                con.close()
        finally:
            shutil.rmtree(tmpdir, ignore_errors=True)
        # chrome epoch: microseconds since 1601
        CHROME_EPOCH = 11644473600
        for url, title, lvt in rows:
            if norm(url) in have_h:
                continue
            ts = int((lvt / 1_000_000 - CHROME_EPOCH) * 1000) if lvt else int(time.time() * 1000)
            history.append({'url': url, 'title': title or url, 'ts': max(0, ts)})
            have_h.add(norm(url))
            added_h += 1
        history.sort(key=lambda h: h['ts'])
        history = history[-HISTORY_MAX:]
        save('history.json', history)
    print(f'history: +{added_h} imported, {len(history)} total')
