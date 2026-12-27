export function createAsteroid(x, y, radius = 18) {
  return { x, y, radius, vx: -40 };
}

export function hits(asteroid, ship, shipRadius = 10) {
  return Math.hypot(asteroid.x - ship.x, asteroid.y - ship.y) < asteroid.radius + shipRadius;
}
