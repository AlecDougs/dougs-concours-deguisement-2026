#!/usr/bin/env node
// Écrit la config publique du front (URL Supabase + clé anon/publishable).
// - SUPABASE_URL : sinon déduite de la chaîne de connexion (DB), formats
//   db.<ref>.supabase.co ou postgres.<ref>@…pooler.supabase.com
// - SUPABASE_ANON_KEY : obligatoire. Refuse toute clé secrète (service_role / sb_secret_).
import { writeFile } from 'node:fs/promises';

const out = process.argv[2] || 'site/assets/js/config.js';
let url = process.env.SUPABASE_URL || '';
const key = (process.env.SUPABASE_ANON_KEY || '').trim();

if (!url && process.env.DB) {
  try {
    const u = new URL(process.env.DB);
    const m = u.hostname.match(/^db\.([a-z0-9]+)\.supabase\.co$/) || decodeURIComponent(u.username).match(/^postgres\.([a-z0-9]+)$/);
    if (m) url = `https://${m[1]}.supabase.co`;
  } catch { /* chaîne non parsable */ }
}

const fail = (msg) => { console.error(`::error::${msg}`); process.exit(1); };
if (!/^https:\/\/[^\s/]+\/?$/.test(url)) {
  fail('SUPABASE_URL introuvable : ajoute la variable SUPABASE_URL (https://<ref>.supabase.co) à l\'environnement PROD.');
}
if (!key) fail('SUPABASE_ANON_KEY manquante : ajoute la clé anon (ou publishable) en variable de l\'environnement PROD.');
if (key.startsWith('sb_secret_')) fail('SUPABASE_ANON_KEY est une clé SECRÈTE : utilise la clé publishable/anon.');
if (key.startsWith('eyJ')) {
  try {
    const payload = JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString());
    if (payload.role !== 'anon') fail(`SUPABASE_ANON_KEY a le rôle « ${payload.role} » : seule la clé anon est autorisée.`);
  } catch (e) {
    fail('SUPABASE_ANON_KEY : JWT illisible.');
  }
}

await writeFile(out, `window.APP_CONFIG = ${JSON.stringify({ supabaseUrl: url.replace(/\/$/, ''), supabaseAnonKey: key }, null, 2)};\n`);
console.log(`config.js écrit (${url}).`);
