#!/usr/bin/env node
// Serveur de dev SANS Supabase : sert site/ et imite PostgREST pour les RPC
// (POST /rest/v1/rpc/<fn>) en appelant les vraies fonctions SQL sur un
// Postgres local où la migration est appliquée. Sert aux tests Playwright.
//
//   DATABASE_CONNECTION_STRING=postgresql://postgres@localhost:5432/concours PORT=4173 node scripts/dev-server.mjs
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const root = fileURLToPath(new URL('../site/', import.meta.url));
const port = Number(process.env.PORT || 4173);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_CONNECTION_STRING });

const RPC = {
  get_status: { args: [], set: false },
  search_employees: { args: [['q', 'text']], set: true },
  identify: { args: [['p_voter_id', 'int'], ['p_start_date', 'date'], ['p_email', 'text']], set: false },
  cast_vote: { args: [['p_voter_id', 'int'], ['p_start_date', 'date'], ['p_email', 'text'], ['p_candidate_id', 'int'], ['p_device_token', 'text']], set: false },
  get_results: { args: [['p_voter_id', 'int'], ['p_start_date', 'date']], set: false },
};
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };

async function rpc(name, body, ip) {
  const def = RPC[name];
  const params = def.args.map(([k]) => body[k] ?? null);
  const call = `public.${name}(${def.args.map(([k, t], i) => `${k} => $${i + 1}::${t}`).join(', ')})`;
  const client = await pool.connect();
  try {
    await client.query('begin');
    // Comme PostgREST : en-têtes de la requête + rôle anon, le temps de la transaction.
    await client.query("select set_config('request.headers', $1, true)", [JSON.stringify({ 'x-forwarded-for': ip })]);
    await client.query('set local role anon');
    const { rows } = await client.query(def.set ? `select * from ${call}` : `select ${call} as r`, params);
    await client.query('commit');
    return def.set ? rows : rows[0].r;
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const m = url.pathname.match(/^\/rest\/v1\/rpc\/(\w+)$/);
    if (m && req.method === 'POST') {
      if (!RPC[m[1]]) { res.writeHead(404).end(); return; }
      let body = '';
      for await (const chunk of req) body += chunk;
      const ip = req.headers['x-test-ip'] || req.socket.remoteAddress?.replace('::ffff:', '') || '127.0.0.1';
      const out = await rpc(m[1], body ? JSON.parse(body) : {}, ip);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(out));
      return;
    }
    if (url.pathname === '/assets/js/config.js') {
      res.writeHead(200, { 'Content-Type': TYPES['.js'] })
        .end(`window.APP_CONFIG = { supabaseUrl: ${JSON.stringify(`http://${req.headers.host}`)}, supabaseAnonKey: 'dev-anon-key' };`);
      return;
    }
    const path = normalize(join(root, url.pathname === '/' ? 'index.html' : url.pathname));
    if (!path.startsWith(root)) { res.writeHead(403).end(); return; }
    const data = await readFile(path);
    res.writeHead(200, { 'Content-Type': TYPES[extname(path)] || 'application/octet-stream' }).end(data);
  } catch (e) {
    const code = e.code === 'ENOENT' ? 404 : 500;
    if (code === 500) console.error(e);
    res.writeHead(code, { 'Content-Type': 'text/plain' }).end(code === 404 ? 'Not found' : 'Error');
  }
}).listen(port, () => console.log(`Dev server : http://localhost:${port}`));
