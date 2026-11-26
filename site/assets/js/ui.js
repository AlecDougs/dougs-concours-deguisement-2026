export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Palette d'initiales : couleurs du design system Dougs.
const AVATAR_COLORS = ['--primary-500', '--purple-500', '--teal-500', '--raspberry-500', '--cornflower-500', '--orange-500', '--green-600', '--dahlia-500'];

export function avatarEl(person, size = 40) {
  if (person.avatar && /^data:image\/(jpeg|png|webp);base64,/.test(person.avatar)) {
    const img = document.createElement('img');
    img.className = 'avatar';
    img.src = person.avatar;
    img.alt = '';
    img.width = size;
    img.height = size;
    img.decoding = 'async';
    return img;
  }
  const span = document.createElement('span');
  span.className = 'avatar';
  span.setAttribute('aria-hidden', 'true');
  const initials = `${(person.first_name || '?')[0]}${(person.last_name || '')[0] || ''}`.toUpperCase();
  span.textContent = initials;
  const idx = Math.abs(Number(person.id) || 0) % AVATAR_COLORS.length;
  span.style.background = `var(${AVATAR_COLORS[idx]})`;
  return span;
}

export const fullName = (p) => `${p.first_name} ${p.last_name}`;
