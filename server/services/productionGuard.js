// Guard for scripts that insert or delete test/demo data (sim seed/reset, e2e seed).
// They must never run on a deployed app.
//
// Production is NODE_ENV=production, which the deployed Dokku apps run with (sandbox and
// production alike), so these scripts only run from a local checkout. Note this cannot see
// which database DATABASE_URL points at: a local .env aimed at the production DB is not caught.

import 'dotenv/config';

/** Pure: is this environment production? */
export function isProductionEnv(env = process.env) {
  return String(env.NODE_ENV ?? '').trim().toLowerCase() === 'production';
}

/** Throw if this is production. Call before the first DB write. */
export function assertNotProduction(scriptName, env = process.env) {
  if (!isProductionEnv(env)) return;
  throw new Error(
    `Refusing to run ${scriptName} on production (NODE_ENV=production). ` +
    'This script writes test data and only runs from a local checkout.',
  );
}
