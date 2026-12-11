// The UI test starts a local HTTP proxy and asks this worker to set it through
// chrome.proxy.settings. The same worker answers the proxy's Basic challenge
// through chrome.webRequest.onAuthRequired. Nothing here is shipped.
'use strict';

const state = {
  auth: [],
  errors: [],
  sets: [],
  clears: [],
  listenerError: '',
  proxy: null
};
const credentials = { username: 'proxy-user', password: 'proxy-pass' };

try {
  // The first listener abstains; the owner's second listener still supplies credentials.
  chrome.webRequest.onAuthRequired.addListener(() => ({}), { urls: ['<all_urls>'] }, ['blocking']);
  chrome.webRequest.onAuthRequired.addListener((details, callback) => {
    state.auth.push({
      url: details.url,
      isProxy: !!details.isProxy,
      scheme: details.scheme || '',
      realm: details.realm || '',
      challenger: details.challenger || null
    });
    callback({ authCredentials: credentials });
  }, { urls: ['<all_urls>'] }, ['asyncBlocking']);
} catch (e) {
  state.listenerError = String(e && e.message || e);
}

try {
  chrome.proxy.onProxyError.addListener((details) => {
    state.errors.push(details);
  });
} catch (e) {
  state.listenerError = state.listenerError || String(e && e.message || e);
}

const result = (value) => ({ ok: !(value && value.ok === false), error: (value && value.error) || '', value: value || null });

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  const op = message && message.op;
  if (op === 'proxy-set') {
    chrome.proxy.settings.set({ value: message.value, scope: 'regular' }, (r) => {
      state.proxy = message.value;
      state.sets.push(message.value);
      reply(result(r));
    });
    return true;
  }
  if (op === 'proxy-clear') {
    chrome.proxy.settings.clear({ scope: 'regular' }, (r) => {
      state.proxy = null;
      state.clears.push(true);
      reply(result(r));
    });
    return true;
  }
  if (op === 'proxy-get') {
    chrome.proxy.settings.get({ incognito: false }, (r) => reply(r));
    return true;
  }
  if (op === 'state') {
    chrome.proxy.settings.get({ incognito: false }, (r) => {
      reply({ ...state, current: r });
    });
    return true;
  }
  reply({ ok: false, error: 'unknown operation' });
  return true;
});
