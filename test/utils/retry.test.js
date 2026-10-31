import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { retryUntil } from '../../src/utils/retry.js';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

describe('retryUntil', () => {
  it('keeps trying through throws and null results until it gets a value', async () => {
    let calls = 0;
    const result = await retryUntil(async () => {
      calls++;
      if (calls === 1) throw new Error('Groq API 503');
      if (calls === 2) return null; // e.g. the reply was not valid JSON
      return 'historia';
    }, { baseDelayMs: 1, maxWaitMs: 1000 });
    assert.equal(result, 'historia');
    assert.equal(calls, 3);
  });

  it('gives up with null once the next wait would pass maxWaitMs', async () => {
    // Waits double from 20 ms: 20 (t~20), 40 (t~60), then 80 would land at
    // ~140 > 100, so the third attempt is the last one.
    let calls = 0;
    const result = await retryUntil(async () => { calls++; return null; },
      { baseDelayMs: 20, maxDelayMs: 1000, maxWaitMs: 100 });
    assert.equal(result, null);
    assert.equal(calls, 3);
  });

  it('caps the wait between attempts at maxDelayMs', async () => {
    // Uncapped doubling from 10 ms fits only ~4 attempts in 150 ms.
    let calls = 0;
    await retryUntil(async () => { calls++; return null; },
      { baseDelayMs: 10, maxDelayMs: 10, maxWaitMs: 150 });
    assert.ok(calls >= 8, `expected at least 8 attempts, got ${calls}`);
  });

  it('calls onSlow exactly once when the result takes longer than slowAfterMs', async () => {
    let slowCalls = 0;
    let calls = 0;
    const result = await retryUntil(async () => {
      calls++;
      await sleep(15);
      return calls >= 4 ? 'ok' : null;
    }, { baseDelayMs: 1, maxDelayMs: 1, slowAfterMs: 20, onSlow: () => { slowCalls++; } });
    assert.equal(result, 'ok');
    assert.equal(slowCalls, 1);
  });

  it('does not call onSlow when the result arrives in time', async () => {
    let slowCalls = 0;
    await retryUntil(async () => 'ok', { slowAfterMs: 20, onSlow: () => { slowCalls++; } });
    await sleep(40);
    assert.equal(slowCalls, 0);
  });

  it('stops and discards an in-flight result once cancelled', async () => {
    let cancelled = false;
    let calls = 0;
    const result = await retryUntil(async () => {
      calls++;
      cancelled = true; // cancelled while this attempt was running
      return 'llegó tarde';
    }, { baseDelayMs: 1, isCancelled: () => cancelled });
    assert.equal(result, null);
    assert.equal(calls, 1);
  });

  it('does not call onSlow after being cancelled', async () => {
    let cancelled = false;
    let slowCalls = 0;
    const pending = retryUntil(async () => { await sleep(5); return null; },
      { baseDelayMs: 5, maxDelayMs: 5, slowAfterMs: 30, isCancelled: () => cancelled, onSlow: () => { slowCalls++; } });
    cancelled = true;
    assert.equal(await pending, null);
    await sleep(50);
    assert.equal(slowCalls, 0);
  });
});
