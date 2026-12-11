'use strict';
// Electron exposes `chrome` to an extension page as a Proxy whose get trap
// throws a V8 invariant for the non-configurable native API objects
// ("property 'runtime' is a read-only and non-configurable data property...").
// The values are still reachable through their property descriptors, and the
// page global is writable. Replace the Proxy with a plain object before
// electron-chrome-extensions builds its API on top of it.
const { contextBridge } = require('electron');

function fixChrome() {
  try {
    const native = globalThis.chrome;
    if (!native || typeof native !== 'object') return;
    const plain = {};
    for (const key of Object.getOwnPropertyNames(native)) {
      try {
        const desc = Object.getOwnPropertyDescriptor(native, key);
        if (desc && 'value' in desc) plain[key] = desc.value;
      } catch {}
    }
    globalThis.chrome = plain;
  } catch {}
}

try {
  if (process.contextIsolated && contextBridge.executeInMainWorld) {
    contextBridge.executeInMainWorld({ func: fixChrome });
  } else {
    fixChrome();
  }
} catch {
  try { fixChrome(); } catch {}
}
