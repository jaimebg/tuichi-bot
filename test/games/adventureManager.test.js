import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { AdventureManager } from '../../src/games/adventureManager.js';

const FAST_RETRY = { baseDelayMs: 1, maxDelayMs: 1, maxWaitMs: 50, slowAfterMs: 10_000 };
const SCENE = { story: 'Te despiertas en un bosque oscuro y algo cruje entre los árboles.', options: ['Explorar', 'Gritar', 'Dormir'] };
const NEXT = { story: 'La aventura continúa con un nuevo giro.', options: ['Seguir', 'Volver', 'Esconderse'] };
const ENDING = { ending: 'Y así terminó la gesta, con más dudas que gloria.' };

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

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

describe('AdventureManager', () => {
  let am;
  beforeEach(() => { am = new AdventureManager({ apiKey: 'x' }, 'lore de prueba', { retry: FAST_RETRY }); });

  it('is inactive at construction', () => {
    assert.equal(am.isActive(), false);
    assert.equal(am.isBusy(), false);
    assert.equal(am.getStatus(), null);
  });

  it('starts an adventure from a valid AI JSON response', async () => {
    const result = await am.startAdventure('bosque encantado', replies(SCENE));
    assert.equal(result.round, 1);
    assert.deepEqual(result.options, ['Explorar', 'Gritar', 'Dormir']);
    assert.equal(result.story, SCENE.story);
    assert.equal(am.isActive(), true);
  });

  it('parses a reply longer than 600 characters instead of cutting the JSON first', async () => {
    const story = 'a'.repeat(400);
    const options = ['b'.repeat(80), 'c'.repeat(80), 'd'.repeat(80)];
    const ai = replies({ story, options });
    const result = await am.startAdventure('tema', ai);
    assert.equal(result.story, story);
    assert.deepEqual(result.options, options);
    assert.equal(ai.calls.length, 1);
  });

  it('clamps a very long story so the chat message fits', async () => {
    const result = await am.startAdventure('tema', replies({ story: 'x'.repeat(900), options: ['Uno', 'Dos'] }));
    assert.ok(result.story.length <= 450, `story is ${result.story.length} chars`);
  });

  it('retries a non-JSON reply instead of showing it with generic options', async () => {
    const ai = replies('Había una vez un texto suelto sin JSON', SCENE);
    const result = await am.startAdventure('tema', ai);
    assert.equal(ai.calls.length, 2);
    assert.deepEqual(result.options, ['Explorar', 'Gritar', 'Dormir']);
  });

  it('retries after the AI call throws', async () => {
    const ai = replies(new Error('All Groq models failed'), SCENE);
    const result = await am.startAdventure('tema', ai);
    assert.equal(result.story, SCENE.story);
  });

  it('returns null and stays inactive when the AI never gives at least 2 options', async () => {
    const result = await am.startAdventure('tema', replies({ story: 'Historia', options: ['solo una'] }));
    assert.equal(result, null);
    assert.equal(am.isActive(), false);
    assert.equal(am.isBusy(), false);
  });

  it('returns null and stays inactive when the AI never gives a story', async () => {
    const result = await am.startAdventure('tema', replies({ story: '', options: ['a', 'b'] }));
    assert.equal(result, null);
    assert.equal(am.isActive(), false);
  });

  it('calls onSlow while the narrator takes longer than slowAfterMs', async () => {
    am = new AdventureManager({}, '', { retry: { ...FAST_RETRY, slowAfterMs: 5 } });
    let slow = 0;
    const result = await am.startAdventure('tema', async () => { await sleep(30); return JSON.stringify(SCENE); }, { onSlow: () => { slow++; } });
    assert.ok(result);
    assert.equal(slow, 1);
  });

  it('refuses to start a second adventure while one is active', async () => {
    await am.startAdventure('tema1', replies(SCENE));
    const second = await am.startAdventure('tema2', replies({ ...SCENE, story: 'otra historia' }));
    assert.equal(second, null);
    assert.equal(am.getStatus().theme, 'tema1');
  });

  it('refuses a second start while the first one is still generating', async () => {
    const gate = deferred();
    const first = am.startAdventure('tema1', async () => { await gate.promise; return JSON.stringify(SCENE); });
    assert.equal(am.isBusy(), true);
    assert.equal(await am.startAdventure('tema2', replies(SCENE)), null);
    gate.resolve();
    assert.equal((await first).story, SCENE.story);
    assert.equal(am.getStatus().theme, 'tema1');
  });

  it('cancelling during generation discards the late reply', async () => {
    const gate = deferred();
    const pending = am.startAdventure('tema', async () => { await gate.promise; return JSON.stringify(SCENE); });
    am.cancelAdventure();
    gate.resolve();
    assert.equal(await pending, null);
    assert.equal(am.isActive(), false);
    assert.equal(am.isBusy(), false);
  });

  it('records a valid vote for an option', async () => {
    await am.startAdventure('tema', replies(SCENE));
    assert.equal(am.recordVote('alice', 1), true);
    assert.equal(am.getStatus().voters, 1);
  });

  it('rejects a vote with an out-of-range option index', async () => {
    await am.startAdventure('tema', replies(SCENE));
    assert.equal(am.recordVote('alice', 0), false);
    assert.equal(am.recordVote('alice', 4), false);
    assert.equal(am.getStatus().voters, 0);
  });

  it('rejects a duplicate vote from the same user', async () => {
    await am.startAdventure('tema', replies(SCENE));
    am.recordVote('alice', 1);
    assert.equal(am.recordVote('alice', 2), false);
    assert.equal(am.getStatus().voters, 1);
  });

  it('rejects a vote when there is no active adventure', () => {
    assert.equal(am.recordVote('alice', 1), false);
  });

  it('getWinningOption reports the option with the most votes', async () => {
    await am.startAdventure('tema', replies(SCENE));
    am.recordVote('alice', 2);
    am.recordVote('bob', 2);
    am.recordVote('carol', 1);
    const winner = am.getWinningOption();
    assert.equal(winner.option, 2);
    assert.equal(winner.votes, 2);
    assert.equal(winner.text, 'Gritar');
  });

  it('continueAdventure advances the round and resets votes', async () => {
    await am.startAdventure('tema', replies(SCENE));
    am.recordVote('alice', 1);
    const result = await am.continueAdventure('Explorar', replies(NEXT));
    assert.equal(result.round, 2);
    assert.deepEqual(result.options, ['Seguir', 'Volver', 'Esconderse']);
    assert.equal(am.getStatus().voters, 0);
    // The voter set was reset, so alice can vote again this round.
    assert.equal(am.recordVote('alice', 1), true);
  });

  it('retries a failed continuation and still narrates the winning choice', async () => {
    await am.startAdventure('tema', replies(SCENE));
    const ai = replies(new Error('Groq API 503'), 'no es json', NEXT);
    const result = await am.continueAdventure('Explorar', ai);
    assert.equal(ai.calls.length, 3);
    assert.equal(result.story, NEXT.story);
    assert.ok(ai.calls[2].at(-1).content.includes('Acción actual de la comunidad: Explorar'));
  });

  it('records the winning choice once no matter how many retries it took', async () => {
    await am.startAdventure('tema', replies(SCENE));
    await am.continueAdventure('Explorar', replies(new Error('x'), new Error('y'), NEXT));
    const ai = replies(NEXT);
    await am.continueAdventure('Seguir', ai);
    assert.ok(ai.calls[0].at(-1).content.includes('Elecciones acumuladas: 1. Explorar | 2. Seguir'));
  });

  it('a continuation that never succeeds leaves the round unchanged', async () => {
    await am.startAdventure('tema', replies(SCENE));
    const result = await am.continueAdventure('Explorar', replies(new Error('down')));
    assert.equal(result, null);
    assert.equal(am.isActive(), true);
    assert.equal(am.getStatus().round, 1);
    assert.deepEqual(am.getStatus().options, ['Explorar', 'Gritar', 'Dormir']);
  });

  it('ignores votes while the next scene is being generated', async () => {
    await am.startAdventure('tema', replies(SCENE));
    const gate = deferred();
    const pending = am.continueAdventure('Explorar', async () => { await gate.promise; return JSON.stringify(NEXT); });
    assert.equal(am.recordVote('bob', 1), false);
    gate.resolve();
    await pending;
    assert.equal(am.recordVote('bob', 1), true);
  });

  it('ends the adventure after the configured number of rounds', async () => {
    am = new AdventureManager({}, '', { retry: FAST_RETRY, maxRounds: 2 });
    await am.startAdventure('tema', replies(SCENE));
    const second = await am.continueAdventure('Explorar', replies(NEXT));
    assert.equal(second.round, 2);
    const last = await am.continueAdventure('Seguir', replies(ENDING));
    assert.equal(last.reason, 'end');
    assert.equal(last.ending, ENDING.ending);
    assert.equal(am.isActive(), false);
  });

  it('defaults to 4 rounds', async () => {
    await am.startAdventure('tema', replies(SCENE));
    let result;
    for (let i = 0; i < 3; i++) result = await am.continueAdventure(`accion ${i}`, replies(NEXT));
    assert.equal(result.round, 4);
    result = await am.continueAdventure('accion final', replies(ENDING));
    assert.equal(result.reason, 'end');
    assert.equal(am.getStatus(), null);
  });

  it('endAdventure clears state and returns the given reason', async () => {
    await am.startAdventure('tema', replies(SCENE));
    const result = await am.endAdventure('accion final', 'manual', replies(ENDING));
    assert.equal(result.reason, 'manual');
    assert.equal(result.ending, ENDING.ending);
    assert.equal(am.isActive(), false);
  });

  it('endAdventure retries and accepts a plain-prose epilogue', async () => {
    await am.startAdventure('tema', replies(SCENE));
    const result = await am.endAdventure('accion', 'end', replies(new Error('down'), 'Y colorín colorado, este cuento se ha acabado.'));
    assert.equal(result.ending, 'Y colorín colorado, este cuento se ha acabado.');
  });

  it('endAdventure falls back to a canned epilogue when the narrator never answers', async () => {
    await am.startAdventure('tema', replies(SCENE));
    const result = await am.endAdventure('accion', 'end', replies(new Error('down')));
    assert.ok(result.ending.length > 0);
    assert.equal(am.isActive(), false);
  });

  it('cancel() returns the adventure to inactive', async () => {
    await am.startAdventure('tema', replies(SCENE));
    am.recordVote('alice', 1);
    am.cancelAdventure();
    assert.equal(am.isActive(), false);
    assert.equal(am.getStatus(), null);
  });

  it('fires a scheduled voting end', async () => {
    await am.startAdventure('tema', replies(SCENE));
    let fired = 0;
    am.scheduleVotingEnd(10, () => { fired++; });
    await sleep(30);
    assert.equal(fired, 1);
  });

  it('cancel() clears a scheduled voting end so it cannot close a later adventure', async () => {
    await am.startAdventure('tema', replies(SCENE));
    let fired = 0;
    am.scheduleVotingEnd(20, () => { fired++; });
    am.cancelAdventure();
    await sleep(40);
    assert.equal(fired, 0);
  });
});
