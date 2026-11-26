#!/usr/bin/env node
// Charge employees.json (export Lucca) dans la table public.employees.
//
//   DATABASE_CONNECTION_STRING='postgresql://…' node scripts/import-employees.mjs ./employees.json [--prune] [--dry-run]
//
// - Upsert par id (relançable autant de fois que nécessaire).
// - Date d'arrivée : firstStartDate ou seniorityDate (première arrivée) en priorité,
//   sinon start / startDate / dtContractStart (contrat en cours).
// - --prune supprime les personnes absentes du fichier (sauf si elles ont voté
//   ou reçu un vote : on ne casse jamais un vote existant).
// - employees.json contient des données RH : il est dans .gitignore, ne le
//   commitez pas et ne le copiez pas dans site/.
import { readFile } from 'node:fs/promises';
import pg from 'pg';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
const prune = args.includes('--prune');
const dryRun = args.includes('--dry-run');
const conn = process.env.DATABASE_CONNECTION_STRING || process.env.DATABASE_URL;

if (!file) {
  console.error('Usage : node scripts/import-employees.mjs <employees.json> [--prune] [--dry-run]');
  process.exit(1);
}
if (!conn && !dryRun) {
  console.error('DATABASE_CONNECTION_STRING manquant.');
  process.exit(1);
}

const DATA_URL = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
const raw = JSON.parse(await readFile(file, 'utf8'));
if (!Array.isArray(raw)) throw new Error('employees.json doit être un tableau');

const rows = [];
const skipped = [];
for (const e of raw) {
  // Première date d'arrivée en priorité (ancienneté), pas la date du contrat en cours :
  // un changement d'entité juridique crée un nouveau contrat sans changer l'arrivée.
  const start = String(e.firstStartDate ?? e.seniorityDate ?? e.start ?? e.startDate ?? e.dtContractStart ?? '').slice(0, 10);
  const id = Number(e.id);
  if (!Number.isInteger(id) || !e.firstName || !e.lastName || !/^\d{4}-\d{2}-\d{2}$/.test(start)) {
    skipped.push(`${e.id} ${e.firstName ?? ''} ${e.lastName ?? ''} (id/nom/date manquant)`);
    continue;
  }
  const avatar = typeof e.avatar === 'string' && DATA_URL.test(e.avatar) && e.avatar.length < 60_000 ? e.avatar : null;
  rows.push({
    id,
    first_name: String(e.firstName).trim(),
    last_name: String(e.lastName).trim(),
    department: e.department?.name ?? e.department ?? null,
    avatar,
    start_date: start,
    email: typeof e.email === 'string' && /@dougs\.fr$/i.test(e.email.trim()) ? e.email.trim().toLowerCase() : null,
  });
}

console.log(`${rows.length} personnes valides, ${skipped.length} ignorées, ${rows.filter((r) => r.avatar).length} avec photo, ${rows.filter((r) => r.email).length} avec email.`);
const noEmail = rows.filter((r) => !r.email);
if (noEmail.length) console.log(`⚠️  ${noEmail.length} personne(s) sans email @dougs.fr : elles ne pourront pas voter (ids ${noEmail.map((r) => r.id).join(', ')})`);
skipped.forEach((s) => console.log(`  ignoré : ${s}`));
const odd = rows.filter((r) => r.start_date < '1990-01-01');
if (odd.length) console.log(`⚠️  ${odd.length} date(s) d'arrivée suspecte(s) (< 1990) : ids ${odd.map((r) => r.id).join(', ')}`);
if (dryRun) process.exit(0);

const local = /localhost|127\.0\.0\.1|\/tmp\//.test(conn);
const client = new pg.Client({ connectionString: conn, ssl: local ? false : { rejectUnauthorized: false } });
await client.connect();
try {
  await client.query('begin');
  const BATCH = 100;
  for (let i = 0; i < rows.length; i += BATCH) {
    const chunk = rows.slice(i, i + BATCH);
    await client.query(
      `insert into public.employees (id, first_name, last_name, department, avatar, start_date, email)
       select * from jsonb_to_recordset($1::jsonb)
         as t(id int, first_name text, last_name text, department text, avatar text, start_date date, email text)
       on conflict (id) do update set
         first_name = excluded.first_name,
         last_name  = excluded.last_name,
         department = excluded.department,
         avatar     = excluded.avatar,
         start_date = excluded.start_date,
         email      = excluded.email`,
      [JSON.stringify(chunk)],
    );
  }
  if (prune) {
    const { rowCount } = await client.query(
      `delete from public.employees e
       where not (e.id = any($1::int[]))
         and not e.is_test
         and not exists (select 1 from public.votes v where v.voter_id = e.id or v.candidate_id = e.id)`,
      [rows.map((r) => r.id)],
    );
    console.log(`${rowCount} personne(s) supprimée(s) (--prune).`);
  }
  await client.query('commit');
  const { rows: [{ n }] } = await client.query('select count(*)::int as n from public.employees where not is_test');
  console.log(`✅ Import terminé : ${n} personnes en base.`);
} catch (err) {
  await client.query('rollback');
  throw err;
} finally {
  await client.end();
}
