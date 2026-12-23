import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateDormancy, DORMANT_AFTER_MONTHS } from '../src/staleness.js';

const NOW = new Date('2026-12-23T00:00:00Z');

test('recent push is not dormant', () => {
  const r = { pushed_at: '2026-11-01T00:00:00Z' };
  const { dormant, dormant_reason } = evaluateDormancy(r, NOW);
  assert.equal(dormant, false);
  assert.equal(dormant_reason, null);
});

test('push years ago is dormant, reason carries the date and span', () => {
  const r = { pushed_at: '2021-05-10T00:00:00Z' };
  const { dormant, dormant_reason } = evaluateDormancy(r, NOW);
  assert.equal(dormant, true);
  assert.match(dormant_reason, /no push since 2021-05-10/);
  assert.match(dormant_reason, /\(\d+(\.\d+)?y\)/);
});

test('null or invalid pushed_at never marks a repo dormant', () => {
  for (const pushed_at of [null, undefined, 'not-a-date']) {
    const { dormant } = evaluateDormancy({ pushed_at }, NOW);
    assert.equal(dormant, false, `pushed_at=${pushed_at}`);
  }
});

test('threshold sits at the documented boundary', () => {
  assert.equal(DORMANT_AFTER_MONTHS, 24);
  // Just under 24 months -> not dormant; well past -> dormant.
  const under = new Date(NOW - 22 * 30.44 * 864e5).toISOString();
  const over = new Date(NOW - 26 * 30.44 * 864e5).toISOString();
  assert.equal(evaluateDormancy({ pushed_at: under }, NOW).dormant, false);
  assert.equal(evaluateDormancy({ pushed_at: over }, NOW).dormant, true);
});
