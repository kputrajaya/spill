(() => {
  /* ------------------------------------------------------------------ */
  /* Sync                                                               */
  /* ------------------------------------------------------------------ */

  const SYNC_HOST = 'wss://pubsub.h.kvn.pt';
  const SYNC_APP_KEY = 'spill';
  const SYNC_KEY_PARAM = 'k';
  const SYNC_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
  // The SDK's own timer is disabled; the page publishes explicitly after a
  // local edit and never before the first snapshot has been read.
  const PUB_FREQUENCY_MS = 24 * 60 * 60 * 1000;
  // Live edits arrive by broadcast. This poll only resyncs a missed message;
  // it does not extend the server cache TTL, which only a publish refreshes.
  const SUB_FREQUENCY_MS = 60 * 1000;
  const SYNC_READY_TIMEOUT_MS = 5000;

  const makeSyncKey = () => {
    const bytes = new Uint8Array(30);
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
      crypto.getRandomValues(bytes);
    } else {
      for (let index = 0; index < bytes.length; index++) {
        bytes[index] = Math.floor(Math.random() * 256);
      }
    }
    return Array.from(bytes, (byte) => SYNC_ALPHABET[byte % SYNC_ALPHABET.length]).join('');
  };

  const readUrlKey = () => {
    try {
      return (new URLSearchParams(window.location.search).get(SYNC_KEY_PARAM) || '')
        .trim()
        .slice(0, 100);
    } catch {
      return '';
    }
  };

  const setUrlKey = (key) => {
    if (!key) return;
    try {
      const url = new URL(window.location.href);
      url.searchParams.set(SYNC_KEY_PARAM, key);
      window.history.replaceState(null, '', url);
    } catch { }
  };
  // The SDK reads `k` from the URL only. Add it temporarily when needed.
  const withUrlSyncKey = (key, callback) => {
    const url = new URL(window.location.href);
    const existing = url.searchParams.get(SYNC_KEY_PARAM);
    if (existing) return callback();

    url.searchParams.set(SYNC_KEY_PARAM, key);
    try {
      window.history.replaceState(null, '', url);
    } catch {
      return callback();
    }

    try {
      return callback();
    } finally {
      if (existing === null) url.searchParams.delete(SYNC_KEY_PARAM);
      else url.searchParams.set(SYNC_KEY_PARAM, existing);
      try {
        window.history.replaceState(null, '', url);
      } catch { }
    }
  };

  // Localhost needs a local PubSub server: the deployed host rejects local
  // origins with a 403. Run `node server.js` in the pubsub project for dev.
  const getSyncHost = () => {
    const name = window.location.hostname;
    if (
      name === 'localhost' ||
      name === '127.0.0.1' ||
      name === '0.0.0.0' ||
      name === '::1' ||
      name === '[::1]'
    ) {
      return 'ws://localhost:8075';
    }
    return SYNC_HOST;
  };

  const createSyncClient = (key, { getData, setData }) => {
    if (!key || typeof PubSub === 'undefined') return null;
    return withUrlSyncKey(
      key,
      () =>
        new PubSub({
          host: getSyncHost(),
          appKey: SYNC_APP_KEY,
          subKeyParam: SYNC_KEY_PARAM,
          getData,
          setData,
          pubFrequency: PUB_FREQUENCY_MS,
          subFrequency: SUB_FREQUENCY_MS,
        })
    );
  };
  const sync = {
    SYNC_KEY_PARAM,
    SYNC_READY_TIMEOUT_MS,
    makeSyncKey,
    readUrlKey,
    setUrlKey,
    createSyncClient,
  };
  if (typeof module === 'object' && module.exports) module.exports = sync;
  if (typeof window !== 'undefined') window.SpillSync = sync;
})();
