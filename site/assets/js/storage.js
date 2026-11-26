// Mémoire du votant, en triple exemplaire : cookie + localStorage + IndexedDB.
// C'est du confort : la vraie garantie « 1 vote par personne » est la clé primaire
// votes.voter_id côté serveur. Vider le navigateur ne permet pas de revoter.
const KEY = 'dougs_deguisement_2026';
const DB_NAME = 'dougs-deguisement';
const STORE = 'kv';

function readCookie() {
  const m = document.cookie.match(new RegExp(`(?:^|; )${KEY}=([^;]*)`));
  if (!m) return null;
  try { return JSON.parse(decodeURIComponent(m[1])); } catch { return null; }
}
function writeCookie(v) {
  // Pas d'avatar dans le cookie (4 Ko max) : uniquement l'identité minimale.
  const slim = { voter_id: v.voter_id, start_date: v.start_date, email: v.email, device_token: v.device_token, has_voted: v.has_voted };
  const secure = location.protocol === 'https:' ? '; Secure' : '';
  document.cookie = `${KEY}=${encodeURIComponent(JSON.stringify(slim))}; Max-Age=${60 * 60 * 24 * 90}; Path=/; SameSite=Strict${secure}`;
}
function readLocal() {
  try { return JSON.parse(localStorage.getItem(KEY)); } catch { return null; }
}
function writeLocal(v) {
  try { localStorage.setItem(KEY, JSON.stringify(v)); } catch { /* mode privé */ }
}
function idb() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) return reject(new Error('no idb'));
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function readIdb() {
  try {
    const db = await idb();
    return await new Promise((resolve) => {
      const r = db.transaction(STORE).objectStore(STORE).get(KEY);
      r.onsuccess = () => resolve(r.result || null);
      r.onerror = () => resolve(null);
    });
  } catch { return null; }
}
async function writeIdb(v) {
  try {
    const db = await idb();
    db.transaction(STORE, 'readwrite').objectStore(STORE).put(v, KEY);
  } catch { /* ignore */ }
}

function newToken() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}

// Fusionne les trois sources : on garde l'état le plus « avancé ».
function merge(sources) {
  const valid = sources.filter((s) => s && typeof s === 'object');
  const token = valid.find((s) => s.device_token)?.device_token || newToken();
  const withVoter = valid.filter((s) => Number.isInteger(s.voter_id) && s.start_date && s.email);
  const best = withVoter.find((s) => s.has_voted) || withVoter.find((s) => s.voter) || withVoter[0] || {};
  const voter = withVoter.find((s) => s.voter && s.voter_id === best.voter_id)?.voter;
  return { ...best, ...(voter ? { voter } : {}), has_voted: withVoter.some((s) => s.has_voted && s.voter_id === best.voter_id), device_token: token };
}

export async function loadIdentity() {
  const state = merge([readLocal(), await readIdb(), readCookie()]);
  await saveIdentity(state); // resynchronise les trois copies
  return state;
}

export async function saveIdentity(state) {
  writeLocal(state);
  writeCookie(state);
  await writeIdb(state);
}
