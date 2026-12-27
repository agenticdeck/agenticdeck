export const MAX_FUEL = 100;

export function createShip() {
  return { x: 80, y: 200, vx: 0, vy: 0, fuel: MAX_FUEL, cargo: null };
}

export function thrust(ship, dx, dy, dt) {
  if (ship.fuel <= 0) return ship;
  return {
    ...ship,
    vx: ship.vx + dx * 90 * dt,
    vy: ship.vy + dy * 90 * dt,
    fuel: Math.max(0, ship.fuel - 6 * dt),
  };
}

export function move(ship, dt) {
  return { ...ship, x: ship.x + ship.vx * dt, y: ship.y + ship.vy * dt };
}
