import { createAsteroid, hits } from './asteroids.js';
import { createShip, move, thrust } from './ship.js';

const canvas = document.getElementById('game');
const ctx = canvas.getContext('2d');
const keys = new Set();
addEventListener('keydown', (e) => keys.add(e.key));
addEventListener('keyup', (e) => keys.delete(e.key));

let ship = createShip();
let asteroids = [createAsteroid(520, 120), createAsteroid(610, 260, 26)];
let last = performance.now();

function frame(now) {
  const dt = Math.min(0.05, (now - last) / 1000);
  last = now;
  const dx = Number(keys.has('ArrowRight')) - Number(keys.has('ArrowLeft'));
  const dy = Number(keys.has('ArrowDown')) - Number(keys.has('ArrowUp'));
  if (dx || dy) ship = thrust(ship, dx, dy, dt);
  ship = move(ship, dt);
  asteroids = asteroids.map((a) => ({ ...a, x: a.x < -40 ? 680 : a.x + a.vx * dt }));
  if (asteroids.some((a) => hits(a, ship))) ship = createShip();

  ctx.fillStyle = '#0b1020';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#7dd3fc';
  ctx.fillRect(ship.x - 8, ship.y - 5, 16, 10);
  ctx.fillStyle = '#94a3b8';
  for (const a of asteroids) {
    ctx.beginPath();
    ctx.arc(a.x, a.y, a.radius, 0, Math.PI * 2);
    ctx.fill();
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
