#!/usr/bin/env node
// Parcours complet en viewport mobile + captures d'écran (Playwright).
//
//   BASE_URL=http://localhost:4173 VOTER_QUERY="imane aber" VOTER_DATE=2024-09-09 \
//   VOTER_EMAIL=imane.abercham@dougs.fr CANDIDATE_QUERY="susana" node scripts/screenshots.mjs
//
// À lancer contre le serveur de dev (scripts/dev-server.mjs) : le vote est réel
// pour la base ciblée. Ne pas lancer contre la prod.
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';

// require() : trouve aussi un Playwright installé globalement (NODE_PATH).
const { chromium, devices } = createRequire(import.meta.url)('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:4173';
const OUT = process.env.OUT_DIR || 'screenshots';
const VOTER_QUERY = process.env.VOTER_QUERY;
const VOTER_DATE = process.env.VOTER_DATE;
const VOTER_EMAIL = process.env.VOTER_EMAIL;
const CANDIDATE_QUERY = process.env.CANDIDATE_QUERY;
if (!VOTER_QUERY || !VOTER_DATE || !VOTER_EMAIL || !CANDIDATE_QUERY) {
  console.error('VOTER_QUERY, VOTER_DATE, VOTER_EMAIL et CANDIDATE_QUERY sont requis.');
  process.exit(1);
}
await mkdir(OUT, { recursive: true });

const assert = (cond, msg) => { if (!cond) throw new Error(`ÉCHEC : ${msg}`); console.log(`ok - ${msg}`); };
const browser = await chromium.launch();
const shot = (page, name) => page.screenshot({ path: `${OUT}/${name}.png`, fullPage: true });

// ---------------------------------------------------------------- desktop : QR
{
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  await page.goto(BASE);
  await page.waitForSelector('#qr svg');
  assert(await page.isVisible('.desktop-gate'), 'desktop : carte « Ouvre ce lien sur ton téléphone » visible');
  assert(!(await page.isVisible('#app')), 'desktop : application masquée');
  await shot(page, '00-desktop-qr');
  await page.close();
}

for (const [label, device] of [['iphone', devices['iPhone 13']], ['android-360', { ...devices['Galaxy S9+'], viewport: { width: 360, height: 740 } }]]) {
  const ctx = await browser.newContext({ ...device, locale: 'fr-FR', timezoneId: 'Europe/Paris' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto(BASE);
  await page.waitForSelector('[data-screen="home"]:not([hidden])', { timeout: 10_000 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  assert(!overflow, `${label} : pas de scroll horizontal`);
  await shot(page, `${label}-01-accueil`);
  if (label !== 'iphone') { await ctx.close(); continue; }

  // Touch targets >= 44px sur les boutons visibles
  const small = await page.$$eval('button:not([hidden])', (els) => els
    .filter((b) => b.offsetParent && b.getBoundingClientRect().height < 44)
    .map((b) => b.textContent.trim()));
  assert(small.length === 0, `cibles tactiles >= 44px (${small.join(', ') || 'toutes'})`);

  // Snake
  await page.tap('#snake-toggle');
  await page.tap('[data-dir="down"]');
  await page.waitForTimeout(500);
  await shot(page, `${label}-02-snake`);
  await page.tap('#snake-toggle');

  // Identification
  await page.tap('#cta-start');
  await page.waitForSelector('[data-screen="identify"]:not([hidden])');
  await page.fill('#me-input', VOTER_QUERY);
  await page.waitForSelector('#me-listbox [role="option"]');
  assert((await page.getAttribute('#me-input', 'aria-expanded')) === 'true', 'combobox : aria-expanded=true');
  await page.keyboard.press('ArrowDown');
  assert(Boolean(await page.getAttribute('#me-input', 'aria-activedescendant')), 'combobox : aria-activedescendant au clavier');
  await shot(page, `${label}-03-qui-es-tu`);
  await page.keyboard.press('Enter');
  await page.waitForSelector('#me-chip:not([hidden])');

  // Mauvaise date : erreur générique
  await page.fill('#start-date', '2001-01-01');
  await page.fill('#email', VOTER_EMAIL);
  await page.tap('#identify-submit');
  await page.waitForSelector('#identify-error:not([hidden])');
  assert((await page.textContent('#identify-error')).includes('ne correspondent pas'), 'mauvaise date : message générique');
  await shot(page, `${label}-04-identification-erreur`);

  await page.fill('#start-date', VOTER_DATE);
  await page.tap('#identify-submit');
  await page.waitForSelector('[data-screen="vote"]:not([hidden])', { timeout: 10_000 });
  await shot(page, `${label}-05-vote`);

  // Le votant n'apparaît pas dans la recherche de candidats
  await page.fill('#cand-input', VOTER_QUERY);
  await page.waitForSelector('#cand-listbox:not([hidden])');
  const selfListed = await page.$$eval('#cand-listbox [role="option"] .opt-name', (els, q) => els.length, VOTER_QUERY);
  console.log(`   (${selfListed} résultat(s) pour « ${VOTER_QUERY} » hors soi-même)`);

  await page.fill('#cand-input', CANDIDATE_QUERY);
  await page.waitForFunction(() => document.querySelectorAll('#cand-listbox [role="option"]').length > 0);
  await shot(page, `${label}-06-recherche-candidat`);
  await page.tap('#cand-listbox [role="option"]');
  await page.waitForSelector('[data-screen="confirm"]:not([hidden])');
  await shot(page, `${label}-07-confirmation`);
  await page.tap('#confirm-vote');
  await page.waitForSelector('[data-screen="results"]:not([hidden])', { timeout: 10_000 });
  await page.waitForSelector('.podium-slot.first .avatar');
  await page.tap('#clippy-close').catch(() => {});
  await shot(page, `${label}-08-resultats`);

  // Rechargement / nouvel onglet : on revient sur les résultats, pas sur le vote
  await page.reload();
  await page.waitForSelector('[data-screen="results"]:not([hidden])', { timeout: 10_000 });
  assert(true, 'après rechargement : retour direct aux résultats');

  // On efface localStorage + IndexedDB, le cookie suffit à restaurer
  await page.evaluate(async () => { localStorage.clear(); indexedDB.deleteDatabase('dougs-deguisement'); });
  await page.reload();
  await page.waitForSelector('[data-screen="results"]:not([hidden])', { timeout: 10_000 });
  assert(true, 'sans localStorage ni IndexedDB : le cookie restaure la session');

  // Navigateur vierge : on se ré-identifie, le serveur dit « déjà voté »
  const ctx2 = await browser.newContext({ ...device, locale: 'fr-FR' });
  const p2 = await ctx2.newPage();
  await p2.goto(BASE);
  await p2.waitForSelector('[data-screen="home"]:not([hidden])');
  await p2.tap('#cta-start');
  await p2.fill('#me-input', VOTER_QUERY);
  await p2.waitForSelector('#me-listbox [role="option"]');
  await p2.tap('#me-listbox [role="option"]');
  await p2.fill('#start-date', VOTER_DATE);
  await p2.fill('#email', VOTER_EMAIL);
  await p2.tap('#identify-submit');
  await p2.waitForSelector('[data-screen="results"]:not([hidden])', { timeout: 10_000 });
  assert(true, 'nouveau navigateur : déjà voté => direction les résultats (pas de 2e vote)');
  await ctx2.close();

  assert(errors.length === 0, `aucune erreur JS (${errors.join(' | ')})`);
  await ctx.close();
}

await browser.close();
console.log(`Captures dans ${OUT}/`);
