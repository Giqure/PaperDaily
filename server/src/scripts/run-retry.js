// Manually run the AI retry once and exit. Re-curates items whose AI call failed
// (stored by the keyword fallback) in the last REPORTER_RETRY_DAYS days, today
// included, regardless of REPORTER_ENABLED / REPORTER_RETRY_TIME. Does not push.
//
// Usage:
//   node src/scripts/run-retry.js
//   npm --workspace server run retry
//
// Honors the same env as the scheduled retry (OPENAI_*, REPORTER_*).
import '../env.js';
import { migrate } from '../db/migrate.js';
import { reporterConfig } from '../reporter/config.js';
import { runRetry } from '../reporter/reporter.js';

async function main() {
  migrate();
  const res = await runRetry(reporterConfig());
  console.log('\nDone.', JSON.stringify(res, null, 2));
}

main().catch((err) => {
  console.error('[reporter] 致命错误:', err?.stack || err?.message || err);
  process.exit(1);
});
