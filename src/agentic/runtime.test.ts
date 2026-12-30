import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createIdempotencyKey,
  evaluateLoadCandidate,
  isValidIso6346,
  runBoundedExtractionLoop,
  withinBudget,
} from './runtime';

test('validates ISO 6346 check digit', () => {
  assert.equal(isValidIso6346('CSQU3054383'), true);
  assert.equal(isValidIso6346('CSQU3054384'), false);
  assert.equal(isValidIso6346('INVALID'), false);
});

test('bounded loop repairs only up to three attempts', async () => {
  let calls = 0;
  const result = await runBoundedExtractionLoop(
    'raw',
    async () => ({ value: ++calls }),
    (value) => value.value < 3 ? ['value too low'] : [],
    async (input) => input + ':repair',
  );
  assert.equal(result.exit, 'SUCCEEDED');
  assert.equal(result.attempts, 3);
});

test('gate sends ungrounded high-stakes fields to human review', () => {
  const result = evaluateLoadCandidate({
    docType: 'ARRIVAL_NOTICE',
    confidence: 0.99,
    containerNumber: { value: 'CSQU3054383', evidence: { sourceType: 'email_header', sourceId: 'mail-1', rawText: 'CSQU3054383' } },
    lastFreeDay: { value: '2026-12-31', evidence: { sourceType: 'email_header', sourceId: 'mail-1', rawText: '12/31/2026' } },
  });
  assert.equal(result.action, 'HUMAN_REVIEW');
  assert.ok(result.reasons.some((reason) => reason.includes('line reference')));
});

test('idempotency key is stable and budget is bounded', () => {
  assert.equal(createIdempotencyKey(['fleet', 'container', 'alert']), createIdempotencyKey(['fleet', 'container', 'alert']));
  assert.notEqual(createIdempotencyKey(['fleet', 'container', 'alert']), createIdempotencyKey(['other', 'container', 'alert']));
  assert.equal(withinBudget(100, 1000, 1099), true);
  assert.equal(withinBudget(100, 1000, 1101), false);
});
