// Snake façon Nokia 3310, sur l'écran LCD du compte à rebours.
const CELL = 8;
const INK = '#0f380f';
const BG = '#9bbc0f';

export function createSnake(canvas, { onExit } = {}) {
  const ctx = canvas.getContext('2d');
  const cols = canvas.width / CELL;
  const rows = canvas.height / CELL;
  let snake; let dir; let next; let food; let timer = null; let score = 0;

  function place() {
    do { food = { x: Math.floor(Math.random() * cols), y: Math.floor(Math.random() * rows) }; }
    while (snake.some((s) => s.x === food.x && s.y === food.y));
  }
  function reset() {
    snake = [{ x: 5, y: 6 }, { x: 4, y: 6 }, { x: 3, y: 6 }];
    dir = { x: 1, y: 0 }; next = dir; score = 0; place();
  }
  function draw(msg) {
    ctx.fillStyle = BG; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = INK;
    snake.forEach((s) => ctx.fillRect(s.x * CELL + 1, s.y * CELL + 1, CELL - 2, CELL - 2));
    ctx.fillRect(food.x * CELL + 2, food.y * CELL + 2, CELL - 4, CELL - 4);
    ctx.font = '10px monospace';
    ctx.fillText(String(score).padStart(4, '0'), 2, 9);
    if (msg) { ctx.font = '12px monospace'; ctx.fillText(msg, 30, canvas.height / 2 + 4); }
  }
  function tick() {
    dir = next;
    const head = { x: (snake[0].x + dir.x + cols) % cols, y: (snake[0].y + dir.y + rows) % rows };
    if (snake.some((s) => s.x === head.x && s.y === head.y)) {
      stop(); draw(`GAME OVER ${score}`);
      navigator.vibrate?.(200);
      setTimeout(() => onExit?.(score), 1600);
      return;
    }
    snake.unshift(head);
    if (head.x === food.x && head.y === food.y) { score += 9; place(); navigator.vibrate?.(20); } else snake.pop();
    draw();
  }
  function turn(name) {
    const d = { up: { x: 0, y: -1 }, down: { x: 0, y: 1 }, left: { x: -1, y: 0 }, right: { x: 1, y: 0 } }[name];
    if (d && (d.x !== -dir.x || d.y !== -dir.y)) next = d;
  }
  function start() { reset(); draw(); stop(); timer = setInterval(tick, 140); }
  function stop() { clearInterval(timer); timer = null; }

  // Swipe sur l'écran
  let t0 = null;
  canvas.addEventListener('touchstart', (e) => { t0 = e.touches[0]; }, { passive: true });
  canvas.addEventListener('touchend', (e) => {
    if (!t0) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - t0.clientX; const dy = t.clientY - t0.clientY;
    if (Math.max(Math.abs(dx), Math.abs(dy)) > 20) turn(Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up'));
    t0 = null;
  });
  window.addEventListener('keydown', (e) => {
    if (!timer) return;
    const k = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' }[e.key];
    if (k) { e.preventDefault(); turn(k); }
  });

  return { start, stop, turn, get running() { return Boolean(timer); } };
}
