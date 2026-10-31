import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { GameController } from '../../src/bot/gameController.js';

const FAST_RETRY = { baseDelayMs: 1, maxDelayMs: 1, maxWaitMs: 50, slowAfterMs: 10_000 };
const SCENE = { story: 'Te despiertas en un bosque oscuro.', options: ['Explorar', 'Gritar', 'Dormir'] };
const NEXT = { story: 'El grito despierta a un troll con resaca.', options: ['Huir', 'Disculparse'] };
const TRIVIA = { question: '¿Capital de Francia?', options: { a: 'París', b: 'Londres', c: 'Roma', d: 'Berlín' }, correct: 'a', explanation: 'Es París.' };

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 2000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await sleep(5);
  }
}

/** AI stub answering each call with the next reply (objects are JSON-encoded, Errors thrown); the last reply repeats. */
function replies(...list) {
  const calls = [];
  const fn = async (messages) => {
    calls.push(messages);
    const r = list[Math.min(calls.length - 1, list.length - 1)];
    if (typeof r === 'function') return r();
    if (r instanceof Error) throw r;
    return typeof r === 'string' ? r : JSON.stringify(r);
  };
  fn.calls = calls;
  return fn;
}

describe('GameController', () => {
  let gc;
  let sent;

  function make(ai, { votingTimeMs = 20, retry = FAST_RETRY } = {}) {
    gc = new GameController({ generateGameContent: ai, groqConfig: {}, lore: '', adventureConfig: { votingTimeMs }, retry });
    sent = [];
    gc.on('send', (t) => sent.push(t));
    gc.on('sendLong', (t) => sent.push(t));
    return gc;
  }

  afterEach(() => gc?.cancelAll());

  it('keeps the winning vote through AI failures and narrates it', async () => {
    const ai = replies(SCENE, new Error('Groq API 503'), 'no es json', NEXT);
    make(ai);
    gc.handleCommand('alice', 'Alice', '!aventura bosque', []);
    await until(() => gc.adventureManager.isActive());
    gc.handleCommand('alice', 'Alice', '!2', []);
    gc.handleCommand('bob', 'Bob', '!2', []);
    await until(() => sent.some(m => m.includes(NEXT.story)));
    assert.ok(sent.some(m => m.includes('Opción 2 gana con 2 votos')));
    assert.ok(ai.calls.at(-1).at(-1).content.includes('Acción actual de la comunidad: Gritar'));
    assert.ok(!sent.some(m => m.startsWith('❌')), `unexpected error message: ${sent.join(' / ')}`);
  });

  it('tells chat the narrator is thinking when the continuation is slow', async () => {
    const ai = replies(SCENE, async () => { await sleep(40); return JSON.stringify(NEXT); });
    make(ai, { retry: { ...FAST_RETRY, slowAfterMs: 10 } });
    gc.handleCommand('alice', 'Alice', '!aventura', []);
    await until(() => gc.adventureManager.isActive());
    gc.handleCommand('alice', 'Alice', '!1', []);
    await until(() => sent.some(m => m.includes(NEXT.story)));
    const waiting = sent.filter(m => m.startsWith('⏳'));
    assert.equal(waiting.length, 1);
    assert.ok(sent.indexOf(waiting[0]) < sent.findIndex(m => m.includes(NEXT.story)));
  });

  it('says nothing about waiting when the narrator answers quickly', async () => {
    make(replies(SCENE, NEXT), { retry: { ...FAST_RETRY, slowAfterMs: 1000 } });
    gc.handleCommand('alice', 'Alice', '!aventura', []);
    await until(() => gc.adventureManager.isActive());
    gc.handleCommand('alice', 'Alice', '!1', []);
    await until(() => sent.some(m => m.includes(NEXT.story)));
    assert.equal(sent.filter(m => m.startsWith('⏳')).length, 0);
  });

  it('cancels with one apology when the narrator never answers', async () => {
    make(replies(SCENE, new Error('down')));
    gc.handleCommand('alice', 'Alice', '!aventura', []);
    await until(() => gc.adventureManager.isActive());
    gc.handleCommand('alice', 'Alice', '!1', []);
    await until(() => !gc.adventureManager.isActive());
    await sleep(20);
    assert.equal(sent.filter(m => m.startsWith('❌')).length, 1);
  });

  it('refuses a second !aventura while the first is still being generated', async () => {
    let release;
    const gate = new Promise(r => { release = r; });
    const ai = replies(async () => { await gate; return JSON.stringify(SCENE); });
    make(ai);
    gc.handleCommand('alice', 'Alice', '!aventura uno', []);
    gc.handleCommand('bob', 'Bob', '!aventura dos', []);
    release();
    await until(() => gc.adventureManager.isActive());
    assert.equal(ai.calls.length, 1);
    assert.ok(sent.some(m => m.startsWith('❌ Ya hay una aventura')));
  });

  it('announces and uses the configured voting time', async () => {
    make(replies(SCENE), { votingTimeMs: 80_000 });
    gc.handleCommand('alice', 'Alice', '!aventura', []);
    await until(() => gc.adventureManager.isActive());
    assert.ok(sent.some(m => m.includes('80 segundos')), sent.join(' / '));
  });

  it('passes the configured number of rounds to the adventure', async () => {
    gc = new GameController({
      generateGameContent: replies(SCENE, { ending: 'Fin rápido.' }), groqConfig: {}, lore: '',
      adventureConfig: { votingTimeMs: 20, maxRounds: 1 }, retry: FAST_RETRY
    });
    sent = [];
    gc.on('send', (t) => sent.push(t));
    gc.handleCommand('alice', 'Alice', '!aventura', []);
    await until(() => gc.adventureManager.isActive());
    gc.handleCommand('alice', 'Alice', '!1', []);
    await until(() => sent.includes('Fin rápido.'));
    assert.equal(gc.adventureManager.isActive(), false);
  });

  it('cancelAll stops a pending vote from closing later', async () => {
    make(replies(SCENE, NEXT));
    gc.handleCommand('alice', 'Alice', '!aventura', []);
    await until(() => gc.adventureManager.isActive());
    gc.cancelAll();
    await sleep(50);
    assert.ok(!sent.some(m => m.includes('gana con')));
  });

  it('a cancelled adventure\'s timer does not close the next adventure\'s vote early', async () => {
    // Wide margins: Windows timers have ~15 ms resolution. The first adventure's timer
    // would fire at ~200 ms, the check runs at >= ~220 ms, the second's fires at >= ~300 ms.
    make(replies(SCENE, SCENE, NEXT), { votingTimeMs: 200 });
    gc.handleCommand('alice', 'Alice', '!aventura uno', []);
    await until(() => gc.adventureManager.isActive());
    await sleep(100);
    gc.adventureManager.cancelAdventure();
    gc.handleCommand('alice', 'Alice', '!aventura dos', []);
    await until(() => gc.adventureManager.isActive());
    await sleep(120);
    assert.ok(!sent.some(m => m.includes('gana con')), 'vote closed early');
    await until(() => sent.some(m => m.includes('gana con')));
  });

  it('posts a waiting message for a slow trivia question and refuses a parallel !trivia', async () => {
    const ai = replies(async () => { await sleep(40); return JSON.stringify(TRIVIA); });
    make(ai, { retry: { ...FAST_RETRY, slowAfterMs: 10 } });
    gc.handleCommand('alice', 'Alice', '!trivia', []);
    gc.handleCommand('bob', 'Bob', '!trivia', []);
    await until(() => sent.some(m => m.includes('¿Capital de Francia?')));
    assert.equal(ai.calls.length, 1);
    assert.equal(sent.filter(m => m.startsWith('⏳')).length, 1);
    assert.ok(sent.some(m => m.startsWith('❌ Ya hay una trivia')));
  });
});
