import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ChatHandler } from '../../src/bot/chatHandler.js';

// A minimal AuthProvider: ChatClient only inspects it when connecting.
const authProvider = {
  clientId: 'x', getAccessTokenForUser: async () => null, getCurrentScopesForUser: () => [],
  getAccessTokenForIntent: async () => null
};

function make() {
  return new ChatHandler({ authProvider, channel: 'TestChannel', botUsername: 'Bot' });
}

describe('ChatHandler.isHealthy', () => {
  it('is unhealthy until the IRC connection is established', () => {
    const chat = make();
    assert.equal(chat.isHealthy(), false);
    chat._onConnected();
    assert.equal(chat.isHealthy(), true);
  });

  it('becomes unhealthy when IRC disconnects', () => {
    const chat = make();
    chat._onConnected();
    chat._onDisconnected('Error: [1006]');
    assert.equal(chat.isHealthy(), false);
  });

  it('stays healthy through a long chat silence while connected', () => {
    // A quiet channel is not a broken connection. Reporting it as unhealthy
    // used to spam a warning every minute and make /health return 503.
    const chat = make();
    chat._onConnected();
    chat._lastActivityAt = Date.now() - 3 * 60 * 60 * 1000;
    assert.equal(chat.isHealthy(), true);
  });
});
