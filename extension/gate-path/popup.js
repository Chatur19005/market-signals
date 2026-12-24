document.getElementById('reset').onclick = () => chrome.storage.local.set({ tpPos: null, tpHidden: false }, () => window.close());
