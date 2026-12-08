// Wallet persistence in IndexedDB (extension origin). Offscreen documents and
// their workers only get chrome.runtime, so everything durable lives here,
// not in chrome.storage.
//
// One database per network (mdwa-<network>) for what belongs to that network.
// Its one object store, `meta`, holds:
//   wallet:   { network, shared: true, addresses, createdAt, birthday } for a
//             network the shared wallet has opened on, or, for a wallet of
//             the network's own (made before the wallet was shared),
//             { network, sealed, addresses, createdAt, birthday } (sealed: vault.js)
//   snapshot: the SDK wallets' serialized state, the transaction history and
//             the lifecycle records, encrypted with the seed's record key
//   txmeta:   what the wallet knows about transactions it made itself (kind,
//             dApp origin), encrypted the same way; kept across a rescan
//   tokenLabels: the user's names for custom tokens (tokens.js), in the
//             clear so they read the same locked or unlocked
// Settings shared by all networks live in mdwa-settings, and so does the
// wallet every network without one of its own uses (see engine-worker.js):
//   seed:     { sealed, createdAt, restored, date }: the sealed seed, when it
//             was created or restored, and the birthday date the user gave
//             to a restore or to the latest rescan from a date (null for
//             none), so its birthday can be placed on a network it first
//             opens on later
const SETTINGS_DB = 'mdwa-settings';
const opened = new Map();

function openDb(name) {
  if (!opened.has(name)) {
    opened.set(name, new Promise((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('meta');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }));
  }
  return opened.get(name);
}

const done = request => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
const committed = t => new Promise((resolve, reject) => { t.oncomplete = resolve; t.onerror = () => reject(t.error); });

function metaStore(name) {
  const store = async (mode = 'readonly') => (await openDb(name)).transaction('meta', mode).objectStore('meta');
  return {
    get: async key => done((await store()).get(key)),
    put: async (key, value) => done((await store('readwrite')).put(value, key)),
    delete: async key => done((await store('readwrite')).delete(key)),
    async clear() {
      const t = (await openDb(name)).transaction('meta', 'readwrite');
      t.objectStore('meta').clear();
      return committed(t);
    },
  };
}

/** The store of one network. */
export function forNetwork(network) {
  return { network, ...metaStore(`mdwa-${network}`) };
}

// ------------------------------------------------------------- settings ---
const settingsStore = metaStore(SETTINGS_DB);

export async function getSettings() {
  return (await settingsStore.get('settings')) ?? {};
}

export async function putSettings(settings) {
  return settingsStore.put('settings', settings);
}

// ---------------------------------------------------------- shared seed ---
export const getSeed = async () => (await settingsStore.get('seed')) ?? null;
export const putSeed = seed => settingsStore.put('seed', seed);
export const deleteSeed = () => settingsStore.delete('seed');

// ------------------------------------------------------ dApp key cache ---
// Compiled ZK key material ({ ir, proverKey, verifierKey }) uploaded by dApps,
// stored by its SHA-256 digest so reloads/restarts skip multi-chunk Base64 IPC.
// Metadata lives in `index` so LRU eviction never deserializes 200 MB blobs.
const DAPP_KEYS_DB = 'mdwa-dapp-keys';
export const DAPP_KEYS_MAX_BYTES = 2 * 2 ** 30;
let dappDbPromise = null;

function openDappKeysDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (!dappDbPromise) {
    dappDbPromise = new Promise(resolve => {
      try {
        const request = indexedDB.open(DAPP_KEYS_DB, 1);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains('keys')) db.createObjectStore('keys', { keyPath: 'digest' });
          if (!db.objectStoreNames.contains('index')) db.createObjectStore('index', { keyPath: 'digest' });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }
  return dappDbPromise;
}

export async function getDappKey(digest) {
  if (!digest) return null;
  const db = await openDappKeysDb();
  if (!db) return null;
  try {
    const tx = db.transaction(['keys', 'index'], 'readwrite');
    const row = await done(tx.objectStore('keys').get(digest));
    if (!row?.ir || !row?.proverKey || !row?.verifierKey) return null;
    const idx = await done(tx.objectStore('index').get(digest));
    if (idx) tx.objectStore('index').put({ ...idx, at: Date.now() });
    await committed(tx).catch(() => {});
    return { ir: row.ir, proverKey: row.proverKey, verifierKey: row.verifierKey };
  } catch {
    return null;
  }
}

export async function putDappKey({ digest, ir, proverKey, verifierKey, size }) {
  if (!digest) return;
  const db = await openDappKeysDb();
  if (!db) return;
  const bytes = size ?? (ir.length + proverKey.length + verifierKey.length);
  try {
    const tx = db.transaction(['keys', 'index'], 'readwrite');
    const keysStore = tx.objectStore('keys');
    const indexStore = tx.objectStore('index');
    keysStore.put({ digest, ir, proverKey, verifierKey });
    indexStore.put({ digest, size: bytes, at: Date.now() });
    const entries = await done(indexStore.getAll());
    let total = entries.reduce((sum, e) => sum + (e.size || 0), 0);
    if (total > DAPP_KEYS_MAX_BYTES && entries.length > 1) {
      entries.sort((a, b) => (a.at || 0) - (b.at || 0));
      for (const entry of entries) {
        if (total <= DAPP_KEYS_MAX_BYTES) break;
        if (entry.digest === digest) continue;
        indexStore.delete(entry.digest);
        keysStore.delete(entry.digest);
        total -= entry.size || 0;
      }
    }
    await committed(tx);
  } catch {
    // quota exceeded or IDB closed: non-fatal, RAM cache still holds the key
  }
}
