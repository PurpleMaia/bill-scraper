import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isProductionEnv, assertNotProduction } from '../services/productionGuard.js';

test('NODE_ENV=production (any case, padded) is production', () => {
  assert.equal(isProductionEnv({ NODE_ENV: 'production' }), true);
  assert.equal(isProductionEnv({ NODE_ENV: ' Production ' }), true);
});

test('nothing set, or a non-production NODE_ENV, is not production', () => {
  assert.equal(isProductionEnv({}), false);
  assert.equal(isProductionEnv({ NODE_ENV: '' }), false);
  assert.equal(isProductionEnv({ NODE_ENV: 'development' }), false);
  assert.equal(isProductionEnv({ NODE_ENV: 'test' }), false);
});

test('assertNotProduction throws on production and names the script', () => {
  assert.throws(
    () => assertNotProduction('scripts/sim/reset.js', { NODE_ENV: 'production' }),
    /Refusing to run scripts\/sim\/reset\.js on production/,
  );
});

test('assertNotProduction is a no-op outside production', () => {
  assert.doesNotThrow(() => assertNotProduction('scripts/sim/seed.js', { NODE_ENV: 'development' }));
});
