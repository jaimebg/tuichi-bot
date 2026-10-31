import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { InactivityTracker } from '../../src/intelligence/inactivityTracker.js';

// Threshold 0 minutes: anyone tracked is immediately "inactive", so tests don't
// need to fake the clock.
function makeTracker() {
  const tracker = new InactivityTracker(0, 60000, new Set(['streamelements']));
  tracker.updateActivity('alice', 'Alice');
  return tracker;
}

describe('InactivityTracker', () => {
  it('está activado por defecto y propone candidato', () => {
    const tracker = makeTracker();
    assert.equal(tracker.isEnabled(), true);
    assert.equal(tracker.getShameCandidate()?.userKey, 'alice');
  });

  it('no propone candidato cuando está desactivado', () => {
    const tracker = makeTracker();
    tracker.setEnabled(false);
    assert.equal(tracker.isEnabled(), false);
    assert.equal(tracker.getShameCandidate(), null);
  });

  it('sigue registrando actividad mientras está desactivado y vuelve a proponer al reactivarse', () => {
    const tracker = new InactivityTracker(0, 60000, new Set());
    tracker.setEnabled(false);
    tracker.updateActivity('bob', 'Bob');
    tracker.setEnabled(true);
    assert.equal(tracker.getShameCandidate()?.userKey, 'bob');
  });

  it('no propone a usuarios excluidos', () => {
    const tracker = new InactivityTracker(0, 60000, new Set(['streamelements']));
    tracker.updateActivity('streamelements', 'StreamElements');
    assert.equal(tracker.getShameCandidate(), null);
  });
});
