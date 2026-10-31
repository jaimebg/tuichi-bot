import { log } from '../logger.js';

/**
 * Run `attempt` until it produces a usable value, waiting between tries with
 * exponential backoff. An attempt fails when it throws or returns null/undefined
 * (e.g. the AI answered but the JSON was unusable), so validation lives in the
 * attempt itself.
 *
 * Returns the value, or null when the next wait would pass `maxWaitMs` or once
 * `isCancelled()` is true (a result that lands after cancellation is discarded).
 * `onSlow` fires at most once, `slowAfterMs` after the start, if nothing usable
 * has arrived yet -- the hook for a "still thinking" chat message.
 */
export async function retryUntil(attempt, {
  maxWaitMs = 600_000,
  baseDelayMs = 2_000,
  maxDelayMs = 30_000,
  slowAfterMs = 15_000,
  onSlow = null,
  isCancelled = () => false,
  label = 'operation'
} = {}) {
  const start = Date.now();
  let settled = false;
  const slowTimer = onSlow ? setTimeout(() => {
    if (settled || isCancelled()) return;
    try { onSlow(); } catch (err) { log('warn', `${label}: onSlow failed: ${err.message}`); }
  }, slowAfterMs) : null;

  try {
    for (let n = 0; ; n++) {
      if (isCancelled()) return null;
      let reason;
      try {
        const value = await attempt(n);
        if (isCancelled()) return null;
        if (value !== null && value !== undefined) {
          if (n > 0) log('info', `${label} succeeded after ${n + 1} attempts`);
          return value;
        }
        reason = 'unusable response';
      } catch (err) {
        if (isCancelled()) return null;
        reason = err.message;
      }

      const delay = Math.min(baseDelayMs * 2 ** n, maxDelayMs);
      if (Date.now() - start + delay > maxWaitMs) {
        log('warn', `${label} gave up after ${n + 1} attempts (${Math.round((Date.now() - start) / 1000)}s): ${reason}`);
        return null;
      }
      log('warn', `${label} attempt ${n + 1} failed: ${reason}. Retrying in ${Math.round(delay / 100) / 10}s`);
      await new Promise(r => setTimeout(r, delay));
    }
  } finally {
    settled = true;
    if (slowTimer) clearTimeout(slowTimer);
  }
}
