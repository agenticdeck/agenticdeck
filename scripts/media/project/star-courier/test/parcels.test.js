import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createParcel, deliver } from '../src/parcels.js';

test('pays once, at the right station', () => {
  const parcel = createParcel('Luna', 'Ceres');
  assert.equal(deliver(parcel, 'Luna').reward, 0);
  const done = deliver(parcel, 'Ceres');
  assert.equal(done.reward, 50);
  assert.equal(deliver(done.parcel, 'Ceres').reward, 0);
});
