const status = document.getElementById('status');
const report = (text) => { status.textContent = text; };
const fail = (error) => report('error=' + (error && error.message || error));

document.getElementById('open-window').addEventListener('click', () => {
  report('opening window');
  try {
    Promise.resolve(chrome.windows.create({
      url: 'signin.html?mode=window',
      type: 'popup',
      width: 460,
      height: 620
    })).then((win) => {
      report('window=' + (win && win.id));
    }).catch(fail);
  } catch (error) { fail(error); }
});

document.getElementById('open-tab').addEventListener('click', () => {
  report('opening tab');
  try {
    Promise.resolve(chrome.tabs.create({ url: 'signin.html?mode=tab' }))
      .then((tab) => { report('tab=' + (tab && tab.id)); })
      .catch(fail);
  } catch (error) { fail(error); }
  // Proton Pass closes its action popup once sign-in has been started.
  setTimeout(() => window.close(), 400);
});

document.getElementById('open-self').addEventListener('click', () => {
  report('opening here');
  location.href = 'signin.html?mode=self';
});
