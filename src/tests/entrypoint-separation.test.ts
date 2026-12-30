import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('API entrypoint creates queues but never starts workers or schedulers', async () => {
  const source = await readFile('src/index.ts', 'utf8');
  assert.match(source, /app\.listen\(/, 'API process must bind an HTTP listener');
  assert.doesNotMatch(source, /startDocumentIngestionWorker|startAlertsWorker|startDisputePacketWorker/);
  assert.doesNotMatch(source, /scheduleMorningLfdDigest/);
  assert.match(source, /createIngestionQueue/);
  assert.match(source, /createAlertsQueue/);
  assert.match(source, /createDisputeQueue/);
});

test('worker entrypoint starts background workers and scheduler without an HTTP server', async () => {
  const source = await readFile('src/worker.ts', 'utf8');
  assert.match(source, /startDocumentIngestionWorker/);
  assert.match(source, /startAlertsWorker/);
  assert.match(source, /startDisputePacketWorker/);
  assert.match(source, /scheduleMorningLfdDigest/);
  assert.doesNotMatch(source, /express\(/);
  assert.doesNotMatch(source, /app\.listen\(/);
});

test('package scripts expose independent API and worker processes', async () => {
  const packageJson = JSON.parse(await readFile('package.json', 'utf8')) as {
    scripts?: Record<string, string>;
  };
  assert.equal(packageJson.scripts?.start, 'node dist/index.js');
  assert.equal(packageJson.scripts?.['start:worker'], 'node dist/worker.js');
  assert.equal(packageJson.scripts?.dev, 'tsx watch src/index.ts');
  assert.equal(packageJson.scripts?.['dev:worker'], 'tsx watch src/worker.ts');
});

test('tenant transaction helper uses transaction-local fleet context', async () => {
  const helper = await readFile('src/db/tenantTransaction.ts', 'utf8');
  const dashboard = await readFile('src/services/dashboard.service.ts', 'utf8');
  assert.match(helper, /BEGIN/);
  assert.match(helper, /set_config\('app\.fleet_id', \$1, TRUE\)/);
  assert.match(helper, /COMMIT/);
  assert.match(helper, /ROLLBACK/);
  assert.match(dashboard, /withFleetTransaction/);
  assert.doesNotMatch(helper, /SET app\.fleet_id\s*=/i, 'session-level SET must not be used');
});
