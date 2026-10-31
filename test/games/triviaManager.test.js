import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { TriviaManager } from '../../src/games/triviaManager.js';

const FAST_RETRY = { baseDelayMs: 1, maxDelayMs: 1, maxWaitMs: 50, slowAfterMs: 10_000 };
const OPTIONS = { a: 'París', b: 'Londres', c: 'Roma', d: 'Berlín' };

function fakeAi({ question = '¿Capital de Francia?', options = OPTIONS, correct = 'a', explanation = 'Es la capital de Francia.' } = {}) {
  return () => Promise.resolve(JSON.stringify({ question, options, correct, explanation }));
}

/** AI stub answering each call with the next reply (objects are JSON-encoded, Errors thrown); the last reply repeats. */
function replies(...list) {
  const calls = [];
  const fn = async (messages) => {
    calls.push(messages);
    const r = list[Math.min(calls.length - 1, list.length - 1)];
    if (r instanceof Error) throw r;
    return typeof r === 'string' ? r : JSON.stringify(r);
  };
  fn.calls = calls;
  return fn;
}

const VALID = { question: '¿Capital de Francia?', options: OPTIONS, correct: 'a', explanation: 'Es París.' };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

describe('TriviaManager', () => {
  let tm;
  beforeEach(() => { tm = new TriviaManager({ apiKey: 'x' }, { retry: FAST_RETRY }); });

  it('is inactive at construction', () => {
    assert.equal(tm.isActive(), false);
    assert.equal(tm.isBusy(), false);
    assert.equal(tm.getTriviaStatus(), null);
  });

  it('retries a non-JSON reply and then starts', async () => {
    const ai = replies('esto no es json', new Error('Groq API 503'), VALID);
    const result = await tm.startTrivia('general', 30000, ai);
    assert.equal(ai.calls.length, 3);
    assert.equal(result.question, '¿Capital de Francia?');
  });

  it('parses a reply longer than 1000 characters and clamps each field', async () => {
    const long = { question: 'q'.repeat(350), options: { a: 'a'.repeat(200), b: 'b'.repeat(200), c: 'c'.repeat(200), d: 'd'.repeat(200) }, correct: 'c', explanation: 'e' };
    const ai = replies(long);
    const result = await tm.startTrivia('general', 30000, ai);
    assert.equal(ai.calls.length, 1);
    assert.ok(result.question.length <= 300, `question is ${result.question.length} chars`);
    for (const k of ['a', 'b', 'c', 'd']) assert.ok(result.options[k].length <= 100, `option ${k} is ${result.options[k].length} chars`);
  });

  it('accepts a correct letter written as "B)" and grades against it', async () => {
    await tm.startTrivia('general', 30000, replies({ ...VALID, correct: 'B)' }));
    assert.equal(tm.recordAnswer('alice', 'b').isCorrect, true);
  });

  it('never starts a trivia whose correct answer is not a-d', async () => {
    const result = await tm.startTrivia('general', 30000, replies({ ...VALID, correct: 'e' }));
    assert.equal(result, null);
    assert.equal(tm.isActive(), false);
  });

  it('never starts a trivia with an option missing', async () => {
    const result = await tm.startTrivia('general', 30000, replies({ ...VALID, options: { a: '1', b: '2', c: '3' } }));
    assert.equal(result, null);
  });

  it('refuses a second start while the first one is still generating', async () => {
    let release;
    const gate = new Promise(r => { release = r; });
    const first = tm.startTrivia('general', 30000, async () => { await gate; return JSON.stringify(VALID); });
    assert.equal(tm.isBusy(), true);
    assert.equal(await tm.startTrivia('general', 30000, replies(VALID)), null);
    release();
    assert.ok(await first);
  });

  it('cancelling during generation discards the late question', async () => {
    let release;
    const gate = new Promise(r => { release = r; });
    const pending = tm.startTrivia('general', 30000, async () => { await gate; return JSON.stringify(VALID); });
    tm.cancelTrivia();
    release();
    assert.equal(await pending, null);
    assert.equal(tm.isActive(), false);
    assert.equal(tm.isBusy(), false);
  });

  it('calls onSlow when the question takes longer than slowAfterMs', async () => {
    tm = new TriviaManager({}, { retry: { ...FAST_RETRY, slowAfterMs: 5 } });
    let slow = 0;
    await tm.startTrivia('general', 30000, async () => { await sleep(30); return JSON.stringify(VALID); }, null, { onSlow: () => { slow++; } });
    assert.equal(slow, 1);
  });

  it('starts trivia from a valid AI JSON response', async () => {
    const result = await tm.startTrivia('general', 30000, fakeAi());
    assert.ok(result);
    assert.equal(result.question, '¿Capital de Francia?');
    assert.equal(result.category, 'general');
    assert.equal(result.durationSeconds, 30);
    assert.equal(tm.isActive(), true);
  });

  it('returns null and stays inactive when the AI reply is not parseable JSON', async () => {
    const result = await tm.startTrivia('general', 30000, () => Promise.resolve('esto no es json'));
    assert.equal(result, null);
    assert.equal(tm.isActive(), false);
  });

  it('returns null when the parsed JSON is missing required fields', async () => {
    const missingCorrect = () => Promise.resolve(JSON.stringify({ question: 'Q?', options: { a: '1', b: '2' } }));
    const result = await tm.startTrivia('general', 30000, missingCorrect);
    assert.equal(result, null);
    assert.equal(tm.isActive(), false);
  });

  it('refuses to start a second trivia while one is active', async () => {
    await tm.startTrivia('general', 30000, fakeAi());
    const second = await tm.startTrivia('general', 30000, fakeAi({ question: 'otra' }));
    assert.equal(second, null);
    assert.equal(tm.getTriviaStatus().question, '¿Capital de Francia?');
  });

  it('records a valid answer and reports correctness', async () => {
    await tm.startTrivia('general', 30000, fakeAi({ correct: 'b' }));
    const result = tm.recordAnswer('alice', 'b');
    assert.deepEqual(result, { isCorrect: true, wasNew: true });
    assert.equal(tm.getTriviaStatus().answered, 1);
  });

  it('reports isCorrect: false for a wrong answer', async () => {
    await tm.startTrivia('general', 30000, fakeAi({ correct: 'b' }));
    const result = tm.recordAnswer('alice', 'c');
    assert.deepEqual(result, { isCorrect: false, wasNew: true });
  });

  it('normalizes case and whitespace on answers', async () => {
    await tm.startTrivia('general', 30000, fakeAi({ correct: 'b' }));
    const result = tm.recordAnswer('alice', ' B ');
    assert.equal(result.isCorrect, true);
  });

  it('rejects an answer letter outside a-d', async () => {
    await tm.startTrivia('general', 30000, fakeAi());
    const result = tm.recordAnswer('alice', 'e');
    assert.equal(result, null);
    assert.equal(tm.getTriviaStatus().answered, 0);
  });

  it('rejects a duplicate answer from the same user', async () => {
    await tm.startTrivia('general', 30000, fakeAi());
    tm.recordAnswer('alice', 'a');
    const second = tm.recordAnswer('alice', 'b');
    assert.equal(second, null);
    assert.equal(tm.getTriviaStatus().answered, 1);
  });

  it('rejects an answer when there is no active trivia', () => {
    assert.equal(tm.recordAnswer('alice', 'a'), null);
  });

  it('endTrivia tallies correct/wrong answers and clears state', async () => {
    await tm.startTrivia('general', 30000, fakeAi({ correct: 'a' }));
    tm.recordAnswer('alice', 'a');
    tm.recordAnswer('bob', 'c');
    const results = tm.endTrivia();
    assert.equal(results.correctCount, 1);
    assert.equal(results.wrongCount, 1);
    assert.deepEqual(results.correctAnswers, ['alice']);
    assert.deepEqual(results.wrongAnswers, ['bob']);
    assert.equal(tm.isActive(), false);
    assert.equal(tm.getTriviaStatus(), null);
  });

  it('cancel() returns trivia to inactive', async () => {
    await tm.startTrivia('general', 30000, fakeAi());
    tm.recordAnswer('alice', 'a');
    tm.cancelTrivia();
    assert.equal(tm.isActive(), false);
    assert.equal(tm.getTriviaStatus(), null);
  });
});
