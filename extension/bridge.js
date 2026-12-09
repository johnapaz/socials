// Runs on the Socials site. Tells the page the extension is present, relays the page's Sync
// requests to the service worker, relays progress back, and posts harvests to the site's own API
// from the page's origin (so Cloudflare Access sees an ordinary first-party request).
(() => {
  const PATH = '/socials/api/owner/threads/saves/sync';
  document.documentElement.dataset.socialsExtension = chrome.runtime.getManifest().version;

  const toPage = (data) => window.postMessage({ source: 'socials-extension', ...data }, location.origin);

  window.addEventListener('message', async (event) => {
    if (event.source !== window || event.origin !== location.origin) return;
    const data = event.data;
    if (data?.source !== 'socials-site' || data.type !== 'sync-request') return;
    try {
      const reply = await chrome.runtime.sendMessage({ type: 'sync-request', trigger: String(data.trigger ?? 'button').slice(0, 20) });
      if (reply?.error) toPage({ type: 'sync-error', message: reply.error });
      else if (reply?.busy) toPage({ type: 'sync-progress', found: reply.found ?? 0 });
    } catch (error) {
      toPage({ type: 'sync-error', message: `The Socials extension did not answer (${error?.message ?? error}). Reload the page and try again.` });
    }
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'relay') {
      toPage(message.data);
      return false;
    }
    if (message?.type === 'post-sync') {
      (async () => {
        try {
          const response = await fetch(PATH, {
            method: 'POST',
            credentials: 'same-origin',
            redirect: 'manual',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(message.payload),
          });
          if (response.type === 'opaqueredirect') return sendResponse({ status: 401, data: { error: 'unauthenticated' } });
          let data = null;
          try {
            data = await response.json();
          } catch {
            data = null;
          }
          sendResponse({ status: response.status, data });
        } catch (error) {
          sendResponse({ status: 0, data: { error: 'network', detail: String(error?.message ?? error) } });
        }
      })();
      return true;
    }
    return false;
  });
})();
