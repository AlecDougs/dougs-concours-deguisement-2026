import { api, isConfigured } from './api.js';
import { loadIdentity, saveIdentity } from './storage.js';
import { createCombobox } from './combobox.js';
import { createSnake } from './snake.js';
import { avatarEl, esc, fullName } from './ui.js';

const $ = (sel) => document.querySelector(sel);
const DEFAULT_DEADLINE = Date.parse('2026-11-27T00:00:00+01:00');
const POLL_MS = 10_000;
const EMAIL_RE = /^[a-z0-9._%+-]+@dougs\.fr$/i;

const state = {
  identity: null,    // { voter_id, start_date, email, device_token, has_voted, voter }
  offset: 0,         // heure serveur - heure locale (ms)
  deadline: DEFAULT_DEADLINE,
  closed: false,
  me: null,          // personne choisie à l'étape « Qui es-tu ? »
  candidate: null,
  screen: null,
  pollTimer: null,
};

const ERRORS = {
  invalid: "Ces informations ne correspondent pas. Vérifie ton nom, ta date d'arrivée et ton email @dougs.fr.",
  rate_limited: 'Trop de tentatives. Le Père Fouras te demande de patienter 15 minutes.',
  closed: 'Le vote est clos depuis minuit.',
  self_vote: "Tu ne peux pas voter pour toi-même. Bien essayé, Sangoku.",
  invalid_candidate: "Cette personne n'est pas dans la liste.",
  network: 'Connexion perdue… le modem a raccroché. Réessaie.',
};

const CLIPPY = {
  home: "On dirait que tu essaies de voter pour un déguisement. Besoin d'aide ? Appuie sur « Je vote ».",
  identify: "Ta date d'arrivée est celle de ton contrat dans Lucca. Je ne la répète à personne, promis.",
  vote: 'Tu ne peux pas voter pour toi-même. J’ai essayé, ça ne marche pas.',
  confirm: 'Attention : un vote, c’est comme un tatouage. Définitif.',
  results: 'Le classement se met à jour tout seul toutes les 10 secondes. Pas besoin de F5.',
};

const serverNow = () => Date.now() + state.offset;
const isClosed = () => state.closed || serverNow() >= state.deadline;

// ------------------------------------------------------------------ écrans
function show(name) {
  if ((name === 'vote' || name === 'confirm') && state.identity?.has_voted) name = 'results';
  if ((name === 'vote' || name === 'confirm') && isClosed()) name = 'closed';
  state.screen = name;
  document.querySelectorAll('[data-screen]').forEach((s) => { s.hidden = s.dataset.screen !== name; });
  if (name !== 'results') stopPolling();
  if (name !== 'home') snake?.stop();
  window.scrollTo({ top: 0 });
  const heading = document.querySelector(`[data-screen="${name}"] h1, [data-screen="${name}"] h2`);
  if (heading) { heading.setAttribute('tabindex', '-1'); heading.focus({ preventScroll: true }); }
  clippy(name);
}

function clippy(name) {
  const box = $('#clippy');
  const text = CLIPPY[name];
  let dismissed = {};
  try { dismissed = JSON.parse(sessionStorage.getItem('clippy') || '{}'); } catch { /* ignore */ }
  if (!text || dismissed[name]) { box.hidden = true; return; }
  $('#clippy-text').textContent = `📎 ${text}`;
  box.hidden = false;
  box.dataset.screen = name;
}
$('#clippy-close').addEventListener('click', () => {
  const box = $('#clippy');
  box.hidden = true;
  try {
    const d = JSON.parse(sessionStorage.getItem('clippy') || '{}');
    d[box.dataset.screen] = true;
    sessionStorage.setItem('clippy', JSON.stringify(d));
  } catch { /* ignore */ }
});

async function withModem(promise, text = 'Numérotation… krrrr-pshhhh-tuuuut') {
  const modem = $('#modem');
  $('#modem-text').textContent = text;
  modem.hidden = false;
  try {
    const [res] = await Promise.all([promise, new Promise((r) => setTimeout(r, 700))]);
    return res;
  } finally {
    modem.hidden = true;
  }
}

function setMsn(text) { $('#msn-status-text').textContent = text; }
function setCounter(n) { $('#visit-counter').textContent = String(Math.max(0, n | 0)).padStart(6, '0'); }

// ------------------------------------------------------------------ horloge & compte à rebours
const parisClock = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit' });
function tick() {
  const now = serverNow();
  $('#clock').textContent = parisClock.format(now);
  const left = Math.max(0, state.deadline - now);
  const h = Math.floor(left / 3_600_000);
  const m = Math.floor((left % 3_600_000) / 60_000);
  const s = Math.floor((left % 60_000) / 1000);
  const pad = (n) => String(n).padStart(2, '0');
  $('#countdown').textContent = `${pad(h)}:${pad(m)}:${pad(s)}`;
  if (left <= 0) {
    $('#lcd-label').textContent = 'VOTE CLOS';
    $('#countdown-sub').textContent = 'La herse est tombée';
    $('#boyard').textContent = '🗝️ La herse est tombée : le vote est clos. Les résultats sont définitifs.';
    $('#cta-start').textContent = 'Voir les résultats ➜';
    if (!state.closed) {
      state.closed = true;
      if (state.screen === 'vote' || state.screen === 'confirm') show('closed');
      if (state.screen === 'results') refreshResults();
    }
  } else {
    $('#countdown-sub').textContent = h >= 24 ? `${Math.floor(h / 24)} j et des poussières` : 'avant minuit';
    $('#boyard').textContent = h >= 1
      ? `🗝️ Le Père Fouras a parlé : plus que ${h} h ${pad(m)} avant que la herse ne tombe.`
      : `⏳ Plus que ${m} min ${pad(s)} s ! La herse descend…`;
  }
}

// ------------------------------------------------------------------ QR code (desktop)
function renderQr() {
  const url = `${location.origin}${location.pathname}`;
  $('#gate-url').textContent = url;
  if (typeof window.qrcode !== 'function') return;
  const qr = window.qrcode(0, 'M');
  qr.addData(url);
  qr.make();
  $('#qr').innerHTML = qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
}

// ------------------------------------------------------------------ Snake
let snake = null;
function setupSnake() {
  const canvas = $('#snake');
  const lcd = $('#lcd');
  const pad = $('#snake-pad');
  const btn = $('#snake-toggle');
  const stop = () => { canvas.hidden = true; lcd.hidden = false; pad.hidden = true; btn.textContent = '🐍 Snake'; };
  snake = createSnake(canvas, { onExit: () => { snake.stop(); stop(); } });
  const origStop = snake.stop;
  snake.stop = () => { origStop(); stop(); };
  btn.addEventListener('click', () => {
    if (snake.running) { snake.stop(); return; }
    canvas.hidden = false; lcd.hidden = true; pad.hidden = false; btn.textContent = '⏹ Quitter';
    snake.start();
  });
  pad.querySelectorAll('[data-dir]').forEach((b) => b.addEventListener('click', () => snake.turn(b.dataset.dir)));
}

// ------------------------------------------------------------------ Wizz (MSN)
$('#wizz').addEventListener('click', () => {
  const win = document.querySelector('[data-screen]:not([hidden]) .win98');
  if (win) { win.classList.remove('shake'); void win.offsetWidth; win.classList.add('shake'); }
  navigator.vibrate?.([80, 40, 80]);
  const prev = $('#msn-status-text').textContent;
  setMsn('Tu as envoyé un Wizz !');
  setTimeout(() => setMsn(prev), 1500);
});

// ------------------------------------------------------------------ Identification
const meCombo = createCombobox({
  input: $('#me-input'),
  listbox: $('#me-listbox'),
  status: $('#me-status'),
  search: (q, signal) => api.search(q, signal),
  onSelect: (p) => {
    state.me = p;
    const chip = $('#me-chip');
    chip.innerHTML = '';
    chip.append(avatarEl(p, 40));
    const info = document.createElement('span');
    info.className = 'grow';
    info.innerHTML = `<span class="bold">${esc(fullName(p))}</span><br><span class="tiny color-gray-350">${esc(p.department || '')}</span>`;
    const change = document.createElement('button');
    change.type = 'button';
    change.className = 'dougs-button ghost';
    change.textContent = 'Changer';
    change.addEventListener('click', () => {
      state.me = null; chip.hidden = true; $('#me-input').closest('.combobox-wrap').hidden = false; meCombo.reset(); meCombo.focus();
    });
    chip.append(info, change);
    chip.hidden = false;
    $('#me-input').closest('.combobox-wrap').hidden = true;
    $('#start-date').focus();
  },
});

$('#email').addEventListener('blur', () => {
  const v = $('#email').value.trim();
  $('#email-error').hidden = !v || EMAIL_RE.test(v);
});

function identifyError(code) {
  const box = $('#identify-error');
  box.className = 'panel-info error';
  box.textContent = ERRORS[code] || ERRORS.invalid;
  box.hidden = false;
  box.focus?.();
}

$('#identify-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#identify-error').hidden = true;
  const date = $('#start-date').value;
  const email = $('#email').value.trim().toLowerCase();
  if (!state.me) { identifyError('invalid'); $('#identify-error').textContent = 'Choisis ton nom dans la liste.'; meCombo.focus(); return; }
  if (!date) { identifyError('invalid'); $('#identify-error').textContent = "Indique ta date d'arrivée."; $('#start-date').focus(); return; }
  if (!EMAIL_RE.test(email)) { $('#email-error').hidden = false; $('#email').focus(); return; }

  const btn = $('#identify-submit');
  btn.disabled = true;
  try {
    const res = await withModem(api.identify(state.me.id, date, email));
    if (!res.ok) { identifyError(res.error); return; }
    state.identity = { ...state.identity, voter_id: state.me.id, start_date: date, email, voter: res.voter, has_voted: res.has_voted };
    await saveIdentity(state.identity);
    afterIdentified();
  } catch {
    identifyError('network');
  } finally {
    btn.disabled = false;
  }
});

function afterIdentified() {
  const v = state.identity.voter;
  setMsn(`${v?.first_name ?? 'Toi'} · En ligne`);
  if (state.identity.has_voted) { show('results'); refreshResults(); return; }
  if (isClosed()) { show('closed'); return; }
  renderMeCard();
  show('vote');
}

// ------------------------------------------------------------------ Vote
function renderMeCard() {
  const v = state.identity.voter || { id: state.identity.voter_id, first_name: '?', last_name: '' };
  const card = $('#me-card');
  card.innerHTML = '';
  card.append(avatarEl(v, 40));
  const t = document.createElement('span');
  t.innerHTML = `Connecté·e en tant que <span class="bold">${esc(fullName(v))}</span>`;
  const dot = document.createElement('span');
  dot.className = 'presence';
  dot.setAttribute('aria-hidden', 'true');
  card.append(t, dot);
}

const candCombo = createCombobox({
  input: $('#cand-input'),
  listbox: $('#cand-listbox'),
  status: $('#cand-status'),
  search: (q, signal) => api.search(q, signal),
  exclude: () => state.identity?.voter_id,
  onTyping: (busy) => {
    const me = state.identity?.voter?.first_name || 'Toi';
    setMsn(busy ? `${me} est en train d'écrire…` : `${me} · En ligne`);
  },
  onSelect: (p) => {
    state.candidate = p;
    const card = $('#confirm-card');
    card.innerHTML = '';
    card.append(avatarEl(p, 128));
    const n = document.createElement('p'); n.className = 'name'; n.textContent = fullName(p);
    const d = document.createElement('p'); d.className = 'dept'; d.textContent = p.department || '';
    card.append(n, d);
    $('#vote-error').hidden = true;
    show('confirm');
  },
});

$('#cancel-vote').addEventListener('click', () => {
  state.candidate = null;
  candCombo.reset();
  show('vote');
  candCombo.focus();
});

$('#confirm-vote').addEventListener('click', async () => {
  const id = state.identity;
  const btn = $('#confirm-vote');
  btn.disabled = true;
  $('#vote-error').hidden = true;
  try {
    const res = await withModem(
      api.castVote(id.voter_id, id.start_date, id.email, state.candidate.id, id.device_token),
      'Envoi du bulletin… krrrr-pshhhh 📨',
    );
    if (res.ok || res.error === 'already_voted') {
      state.identity.has_voted = true;
      await saveIdentity(state.identity);
      show('results');
      refreshResults();
      return;
    }
    if (res.error === 'closed') { state.closed = true; show('closed'); return; }
    if (res.error === 'invalid') { state.identity.voter_id = null; await saveIdentity(state.identity); }
    $('#vote-error').textContent = ERRORS[res.error] || ERRORS.invalid;
    $('#vote-error').hidden = false;
  } catch {
    $('#vote-error').textContent = ERRORS.network;
    $('#vote-error').hidden = false;
  } finally {
    btn.disabled = false;
  }
});

// ------------------------------------------------------------------ Résultats
function stopPolling() { clearTimeout(state.pollTimer); state.pollTimer = null; }

function schedulePoll() {
  stopPolling();
  if (state.screen !== 'results' || isClosed()) return;
  state.pollTimer = setTimeout(refreshResults, POLL_MS);
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.screen === 'results') refreshResults();
});

const timeFmt = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit', second: '2-digit' });

async function refreshResults() {
  if (document.hidden) { schedulePoll(); return; }
  const id = state.identity;
  const egg = document.querySelector('.tamago');
  egg.classList.add('busy');
  try {
    const res = await api.results(id.voter_id, id.start_date);
    if (!res.ok) {
      if (res.error === 'not_voted') { state.identity.has_voted = false; await saveIdentity(state.identity); afterIdentified(); return; }
      $('#refresh-text').textContent = ERRORS[res.error] || ERRORS.invalid;
    } else {
      if (res.closed) state.closed = true;
      renderResults(res);
      $('#refresh-text').textContent = res.closed
        ? 'Résultats définitifs. Le Tamagotchi peut dormir.'
        : `Mise à jour auto toutes les 10 s · dernière à ${timeFmt.format(Date.now() + state.offset)}`;
    }
  } catch {
    $('#refresh-text').textContent = 'Le modem a raccroché, nouvelle tentative dans 10 s…';
  } finally {
    setTimeout(() => egg.classList.remove('busy'), 800);
    schedulePoll();
  }
}

function renderResults(res) {
  setCounter(res.total_votes);
  const banner = $('#results-banner');
  const mine = [...res.podium, ...res.others].find((p) => p.id === res.my_candidate_id);
  banner.className = `panel-info ${res.closed ? 'warning' : 'success'}`;
  banner.innerHTML = res.closed
    ? `🏁 <span class="bold">Résultats finaux.</span> Le vote est clos, ${res.total_votes} votes au compteur.`
    : `✅ <span class="bold">A voté&nbsp;!</span> ${mine ? `Ton vote pour ${esc(fullName(mine))} est enregistré.` : 'Ton vote est enregistré.'} Classement provisoire.`;

  const podium = $('#podium');
  podium.innerHTML = '';
  const cls = ['first', 'second', 'third'];
  const order = [1, 0, 2]; // visuel : 2e, 1er, 3e
  order.forEach((i) => {
    const p = res.podium[i];
    const slot = document.createElement('div');
    slot.className = `podium-slot ${cls[i]}`;
    if (p) {
      if (i === 0) {
        const crown = document.createElement('span');
        crown.className = 'crown'; crown.textContent = '👑'; crown.setAttribute('aria-hidden', 'true');
        slot.append(crown);
      }
      slot.append(avatarEl(p, i === 0 ? 84 : 64));
      const who = document.createElement('p');
      who.className = 'who';
      who.innerHTML = `${esc(p.first_name)}<br>${esc(p.last_name)}`;
      const pill = document.createElement('span');
      pill.className = 'votes-pill';
      pill.textContent = `${p.votes} vote${p.votes > 1 ? 's' : ''}`;
      slot.append(who, pill);
      if (i === 0) {
        const q = document.createElement('p');
        q.className = 'titanic-quote'; q.textContent = '« Je suis le roi du monde ! »';
        slot.append(q);
      }
      slot.setAttribute('aria-label', `${p.rank}e : ${fullName(p)}, ${p.votes} vote${p.votes > 1 ? 's' : ''}`);
    }
    const step = document.createElement('div');
    step.className = 'step';
    step.textContent = p ? p.rank : i + 1;
    step.setAttribute('aria-hidden', 'true');
    slot.append(step);
    podium.append(slot);
  });

  const list = $('#others');
  list.innerHTML = '';
  $('#others-title').hidden = res.others.length === 0;
  const max = Math.max(1, ...res.podium.map((p) => p.votes));
  res.others.forEach((p) => {
    const li = document.createElement('li');
    if (p.id === res.my_candidate_id) li.classList.add('mine');
    li.innerHTML = `<span class="rank">${p.rank}</span>`
      + `<span><span class="bold">${esc(fullName(p))}</span>${p.id === res.my_candidate_id ? ' <span class="tiny">· ton vote</span>' : ''}<br><span class="tiny color-gray-350">${esc(p.department || '')}</span></span>`
      + `<span class="votes-pill">${p.votes}</span>`
      + `<span class="power" aria-hidden="true" title="Niveau de puissance"><span style="width:${Math.round((p.votes / max) * 100)}%"></span></span>`;
    list.append(li);
  });
}

// ------------------------------------------------------------------ Accueil
$('#cta-start').addEventListener('click', () => {
  if (state.identity?.voter_id && state.identity.voter) { afterIdentified(); return; }
  show('identify');
  if (isClosed()) {
    const box = $('#identify-error');
    box.className = 'panel-info warning';
    box.textContent = 'Le vote est clos. Identifie-toi pour voir les résultats, si tu as voté.';
    box.hidden = false;
  }
});

// ------------------------------------------------------------------ Démarrage
async function boot() {
  renderQr();
  setupSnake();
  if (!isConfigured()) {
    $('#fatal-text').textContent = 'Configuration Supabase absente (assets/js/config.js).';
    show('error');
    return;
  }
  const minSplash = new Promise((r) => setTimeout(r, window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 1400));
  const [identity, status] = await Promise.all([
    loadIdentity(),
    api.status().catch(() => null),
    minSplash,
  ]);
  state.identity = identity;
  if (status) {
    state.offset = Date.parse(status.server_now) - Date.now();
    state.deadline = Date.parse(status.deadline) || DEFAULT_DEADLINE;
    state.closed = Boolean(status.closed);
    setCounter(status.votes);
  }
  tick();
  setInterval(tick, 1000);

  if (identity.voter_id && identity.start_date && identity.email) {
    try {
      const res = await api.identify(identity.voter_id, identity.start_date, identity.email);
      if (res.ok) {
        state.identity = { ...identity, voter: res.voter, has_voted: res.has_voted || identity.has_voted };
        await saveIdentity(state.identity);
        afterIdentified();
        return;
      }
      if (res.error === 'invalid') {
        state.identity = { device_token: identity.device_token };
        await saveIdentity(state.identity);
      }
    } catch {
      if (identity.has_voted) { afterIdentified(); return; }
    }
  }
  if (!status) {
    $('#fatal-text').textContent = 'Impossible de joindre le serveur de vote. Vérifie ta connexion.';
    show('error');
    return;
  }
  show('home');
}

boot();
