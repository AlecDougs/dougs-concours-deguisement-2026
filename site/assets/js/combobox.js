// Combobox accessible (pattern ARIA 1.2 « combobox + listbox », autocomplete=list).
// Clavier : ↑ ↓ Début Fin pour naviguer, Entrée pour choisir, Échap pour fermer.
// Tactile : un tap sur une option la choisit. Recherche serveur avec debounce 150 ms.
import { avatarEl, esc } from './ui.js';

export function createCombobox({ input, listbox, status, search, exclude = () => null, onSelect, onTyping }) {
  let items = [];
  let active = -1;
  let timer = null;
  let seq = 0;
  let controller = null;

  const open = () => { listbox.hidden = false; input.setAttribute('aria-expanded', 'true'); };
  const close = () => {
    listbox.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    active = -1;
  };

  function setActive(i) {
    const opts = listbox.querySelectorAll('[role="option"]');
    opts.forEach((o) => { o.classList.remove('active'); o.setAttribute('aria-selected', 'false'); });
    active = i;
    if (i < 0 || !opts[i]) { input.removeAttribute('aria-activedescendant'); return; }
    opts[i].classList.add('active');
    opts[i].setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', opts[i].id);
    opts[i].scrollIntoView({ block: 'nearest' });
  }

  function render(q) {
    listbox.innerHTML = '';
    if (!items.length) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.setAttribute('role', 'presentation');
      li.textContent = `Aucun résultat pour « ${q} ». Vérifie l'orthographe.`;
      listbox.append(li);
      status.textContent = 'Aucun résultat.';
      open();
      return;
    }
    items.forEach((it, i) => {
      const li = document.createElement('li');
      li.id = `${listbox.id}-opt-${it.id}`;
      li.setAttribute('role', 'option');
      li.setAttribute('aria-selected', 'false');
      li.append(avatarEl(it, 40));
      const span = document.createElement('span');
      span.innerHTML = `<span class="opt-name">${esc(it.first_name)} ${esc(it.last_name)}</span>`
        + (it.department ? `<span class="opt-dept">${esc(it.department)}</span>` : '');
      li.append(span);
      // pointerdown + preventDefault : le champ ne perd pas le focus avant le choix
      li.addEventListener('pointerdown', (e) => e.preventDefault());
      li.addEventListener('click', () => choose(i));
      listbox.append(li);
    });
    status.textContent = `${items.length} résultat${items.length > 1 ? 's' : ''}. Flèches pour parcourir, Entrée pour choisir.`;
    open();
  }

  function choose(i) {
    const it = items[i];
    if (!it) return;
    close();
    input.value = `${it.first_name} ${it.last_name}`;
    status.textContent = `${it.first_name} ${it.last_name} sélectionné·e.`;
    onSelect(it);
  }

  async function run(q) {
    const my = ++seq;
    controller?.abort();
    controller = new AbortController();
    try {
      const res = await search(q, controller.signal);
      if (my !== seq) return; // une frappe plus récente a pris le relais
      const ex = exclude();
      items = (res || []).filter((it) => it.id !== ex);
      render(q);
      onTyping?.(false);
    } catch (e) {
      if (e.name === 'AbortError') return;
      if (my !== seq) return;
      items = [];
      listbox.innerHTML = '<li class="empty" role="presentation">Connexion perdue… le modem a raccroché. Réessaie.</li>';
      open();
      onTyping?.(false);
    }
  }

  input.addEventListener('input', () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (q.length < 2) {
      seq++;
      controller?.abort();
      items = [];
      close();
      status.textContent = q.length ? 'Tape au moins 2 lettres.' : '';
      onTyping?.(false);
      return;
    }
    onTyping?.(true);
    timer = setTimeout(() => run(q), 150);
  });

  input.addEventListener('keydown', (e) => {
    const n = items.length;
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        if (listbox.hidden && n) open();
        if (n) setActive((active + 1) % n);
        break;
      case 'ArrowUp':
        e.preventDefault();
        if (n) setActive(active <= 0 ? n - 1 : active - 1);
        break;
      case 'Home':
        if (!listbox.hidden && n) { e.preventDefault(); setActive(0); }
        break;
      case 'End':
        if (!listbox.hidden && n) { e.preventDefault(); setActive(n - 1); }
        break;
      case 'Enter':
        if (!listbox.hidden && n) {
          e.preventDefault();
          choose(active >= 0 ? active : 0);
        }
        break;
      case 'Escape':
        if (!listbox.hidden) { e.preventDefault(); close(); }
        else { input.value = ''; }
        break;
      default:
    }
  });

  input.addEventListener('blur', () => setTimeout(close, 120));
  input.addEventListener('focus', () => { if (items.length && input.value.trim().length >= 2) open(); });

  return {
    reset() { input.value = ''; items = []; close(); status.textContent = ''; },
    focus() { input.focus(); },
  };
}
