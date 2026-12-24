// Fetches public data for the content script (the extension may reach these hosts; the Gate page may not).
const OK = [/^https:\/\/api\.gateio\.ws\/api\/v4\//, /^https:\/\/raw\.githubusercontent\.com\/Chatur19005\/market-signals\//, /^https:\/\/api\.github\.com\/repos\/Chatur19005\/market-signals\//];
chrome.runtime.onMessage.addListener((msg, _s, reply) => {
  if (!msg || msg.type !== 'get' || !OK.some(r => r.test(msg.url))) { reply({ ok: false, error: 'blocked url' }); return; }
  const h = msg.url.includes('api.github.com') ? { Accept: 'application/vnd.github.raw+json' } : {};
  fetch(msg.url, { cache: 'no-store', headers: h })
    .then(r => r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)))
    .then(data => reply({ ok: true, data }))
    .catch(e => reply({ ok: false, error: String(e.message || e) }));
  return true;
});
