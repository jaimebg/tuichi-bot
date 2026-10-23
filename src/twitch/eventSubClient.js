import WebSocket from 'ws';
import { log } from '../logger.js';

export class EventSubClient {
  constructor({ twitchApi, channelLogin, reconnectBaseMs, maxReconnectMs, keepaliveGraceMs, onConnectionChange }) {
    this.twitchApi = twitchApi;
    this.channelLogin = channelLogin;
    this.reconnectBaseMs = Number.isFinite(reconnectBaseMs) ? Number(reconnectBaseMs) : 5000;
    this.maxReconnectMs = Number.isFinite(maxReconnectMs) ? Number(maxReconnectMs) : 60000;
    this.keepaliveGraceMs = Number.isFinite(keepaliveGraceMs) ? Number(keepaliveGraceMs) : 15000;
    this.onConnectionChange = typeof onConnectionChange === 'function' ? onConnectionChange : null;
    this._connected = false;

    this._subscriptions = new Map();
    this.socketUrl = 'wss://eventsub.wss.twitch.tv/ws';
    this.ws = null;
    // Previous socket kept alive during a session_reconnect migration until
    // the new socket receives session_welcome (Twitch then closes it itself).
    this._retiringWs = null;
    this.started = false;
    this.broadcasterId = null;
    this.sessionId = null;
    this.keepaliveTimeoutMs = 0;
    this.keepaliveTimer = null;
    this.reconnectTimer = null;
    this.reconnectUrl = null;
    this.currentReconnectDelay = this.reconnectBaseMs;
    this._subscriptionsCreated = false;
    this._pendingSubscriptions = false;
  }

  registerSubscription(type, version, condition, callback) {
    this._subscriptions.set(type, { version, condition, callback });
  }

  isConnected() { return this.started && this.ws?.readyState === WebSocket.OPEN; }

  /** Notify a listener when EventSub starts/stops delivering events (deduped). */
  _setConnected(connected) {
    if (this._connected === connected) return;
    this._connected = connected;
    if (this.onConnectionChange) {
      try { this.onConnectionChange(connected); }
      catch (err) { log('warn', `EventSub onConnectionChange handler failed: ${err.message}`); }
    }
  }

  async start() {
    if (this.started) return;
    if (!this.twitchApi) { log('warn', 'EventSubClient requires a TwitchApi instance.'); return; }
    this.started = true;
    this.currentReconnectDelay = this.reconnectBaseMs;
    try {
      await this._ensureBroadcasterId();
      if (!this.broadcasterId) { log('warn', 'Unable to resolve broadcaster ID.'); this.started = false; return; }
      this._connect();
    } catch (err) {
      this.started = false;
      log('warn', `Failed to start EventSubClient: ${err.message}`);
    }
  }

  async stop() {
    this.started = false;
    this._setConnected(false);
    this.sessionId = null;
    this._subscriptionsCreated = false;
    this._pendingSubscriptions = false;
    this.reconnectUrl = null;
    this.currentReconnectDelay = this.reconnectBaseMs;
    this._clearKeepaliveTimer();
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    this._terminateSockets();
  }

  _terminateSockets() {
    for (const key of ['ws', '_retiringWs']) {
      const sock = this[key];
      if (sock) { try { sock.terminate(); } catch { /* ignore */ } this[key] = null; }
    }
  }

  async _ensureBroadcasterId() {
    if (this.broadcasterId) return;
    const user = await this.twitchApi.getUserByName(this.channelLogin);
    if (!user) throw new Error(`Could not resolve broadcaster for ${this.channelLogin}`);
    this.broadcasterId = user.id;
  }

  /**
   * Pick the endpoint to dial. A `session_reconnect` URL is single-use: once
   * handed out it is cleared, so a failed reconnect falls back to the base
   * endpoint instead of re-dialing a dead URL (which Twitch rejects with 4007).
   */
  _takeTargetUrl() {
    const url = this.reconnectUrl || this.socketUrl;
    this.reconnectUrl = null;
    return url;
  }

  /**
   * @param {string|null} url
   * @param {{ migrate?: boolean }} [opts] migrate: keep the current socket open
   *   (session_reconnect) instead of terminating it before dialing.
   */
  _connect(url = null, { migrate = false } = {}) {
    if (!this.started || !this.broadcasterId) return;
    if (migrate && this.ws) {
      if (this._retiringWs) { try { this._retiringWs.terminate(); } catch { /* ignore */ } }
      this._retiringWs = this.ws;
      this.ws = null;
    } else {
      this._terminateSockets();
    }
    const targetUrl = url || this._takeTargetUrl();
    log('info', `Connecting to Twitch EventSub at ${targetUrl}`);
    const ws = this._createSocket(targetUrl);
    this.ws = ws;

    ws.on('open', () => this._handleSocketOpen());
    ws.on('message', (data) => this._handleMessage(data, ws));
    ws.on('close', (code) => this._handleSocketClose(code, ws));
    ws.on('error', (err) => {
      log('warn', `EventSub WebSocket error: ${err.message}`);
      if (err.code === 'ECONNREFUSED') log('warn', 'Connection refused - server may be temporarily unavailable');
      else if (err.code === 'ENOTFOUND') log('warn', 'DNS resolution failed - check network connectivity');
    });
  }

  /** Seam for tests: everything that dials Twitch goes through here. */
  _createSocket(url) { return new WebSocket(url); }

  _handleSocketOpen() {
    // The reconnect backoff is reset only once subscriptions succeed: a socket
    // that opens but then fails to subscribe must not re-dial every 5s.
    log('info', 'Connected to Twitch EventSub WebSocket.');
  }

  _handleSocketClose(code, ws = this.ws) {
    if (ws !== this.ws) {
      // A socket we already replaced (session_reconnect migration) or a stale
      // one closing late. Tearing down state here used to orphan the live
      // socket and force a full re-subscribe on every Twitch-initiated reconnect.
      if (ws === this._retiringWs) this._retiringWs = null;
      log('debug', `EventSub superseded socket closed (code ${code ?? 0}); ignoring.`);
      return;
    }
    this._clearKeepaliveTimer();
    this.ws = null;
    this._setConnected(false);
    if (!this.started) return;

    // Rate-limited close codes
    // 4007 (invalid reconnect) is deliberately absent: it means the reconnect
    // URL was stale, which retrying the base endpoint fixes immediately.
    const rateLimitCodes = new Set([4002, 4019, 4020]);
    const is429 = rateLimitCodes.has(code);
    log('warn', `EventSub WebSocket closed (code ${code ?? 0}). Scheduling reconnect.`);
    this._scheduleReconnect(is429);
  }

  _handleMessage(message, ws = this.ws) {
    if (ws !== this.ws && ws !== this._retiringWs) return;
    const text = typeof message === 'string' ? message : message.toString('utf8');
    let parsed;
    try { parsed = JSON.parse(text); } catch { return; }

    switch (parsed.metadata?.message_type) {
      case 'session_welcome':
        if (ws !== this.ws) return;
        this._handleSessionWelcome(parsed.payload?.session);
        break;
      case 'session_keepalive':
        this._resetKeepaliveTimer();
        break;
      case 'session_reconnect':
        this._handleSessionReconnect(parsed.payload?.session?.reconnect_url);
        break;
      case 'notification':
        this._resetKeepaliveTimer();
        this._handleNotification(parsed);
        break;
      case 'revocation':
        this._handleRevocation(parsed);
        break;
    }
  }

  _handleSessionWelcome(session) {
    if (!session) return;
    this.sessionId = session.id;
    this.reconnectUrl = null;
    this.keepaliveTimeoutMs = Number.isFinite(session.keepalive_timeout_seconds)
      ? session.keepalive_timeout_seconds * 1000 : 0;
    this._resetKeepaliveTimer();

    const migrated = this._retiringWs !== null;
    if (migrated) {
      try { this._retiringWs.terminate(); } catch { /* ignore */ }
      this._retiringWs = null;
    }
    if (migrated && this._subscriptionsCreated) {
      // Twitch carries the subscriptions over to the new session.
      log('info', `EventSub session migrated (${session.id}); subscriptions carried over.`);
      this.currentReconnectDelay = this.reconnectBaseMs;
      this._setConnected(true);
      return;
    }
    this._subscriptionsCreated = false;
    this._pendingSubscriptions = false;
    this._ensureSubscriptions();
  }

  _handleSessionReconnect(reconnectUrl) {
    if (!reconnectUrl) { this._scheduleReconnect(); return; }
    log('info', `EventSub session requested reconnect to ${reconnectUrl}`);
    this.reconnectUrl = reconnectUrl;
    // Keep the current socket: it delivers events until the new one is welcomed.
    this.currentReconnectDelay = this.reconnectBaseMs;
    this._connect(null, { migrate: true });
  }

  _handleNotification(message) {
    const subType = message.payload?.subscription?.type;
    const event = message.payload?.event;
    if (!subType || !event) return;

    const sub = this._subscriptions.get(subType);
    if (!sub) return;

    try { sub.callback(event); }
    catch (err) { log('warn', `Error processing EventSub notification (${subType}): ${err.message}`); }
  }

  _handleRevocation(message) {
    const type = message.payload?.subscription?.type;
    const reason = message.payload?.subscription?.status;
    log('warn', `EventSub subscription revoked (${type || 'unknown'}): ${reason || 'no reason'}`);
    this._subscriptionsCreated = false;
    this._ensureSubscriptions();
  }

  _resetKeepaliveTimer() {
    this._clearKeepaliveTimer();
    if (!this.keepaliveTimeoutMs) return;
    this.keepaliveTimer = setTimeout(() => {
      log('warn', 'EventSub keepalive missed; reconnecting.');
      this._reconnect();
    }, this.keepaliveTimeoutMs + this.keepaliveGraceMs);
  }

  _clearKeepaliveTimer() {
    if (this.keepaliveTimer) { clearTimeout(this.keepaliveTimer); this.keepaliveTimer = null; }
  }

  _scheduleReconnect(is429 = false) {
    if (!this.started || this.reconnectTimer) return;
    let delay = Math.min(this.currentReconnectDelay, this.maxReconnectMs);
    if (is429) {
      delay = Math.max(delay, 30000);
      log('warn', `EventSub rate limited. Waiting ${Math.round(delay / 1000)}s before reconnecting.`);
    } else {
      log('info', `Reconnecting to EventSub in ${Math.round(delay / 1000)}s`);
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._connect();
    }, delay);
    this.currentReconnectDelay = Math.min(this.currentReconnectDelay * 1.5, this.maxReconnectMs);
  }

  _reconnect(immediate = false) {
    this._clearKeepaliveTimer();
    this._terminateSockets();
    if (!this.started) return;
    this._subscriptionsCreated = false;
    this._pendingSubscriptions = false;
    if (immediate) {
      this.currentReconnectDelay = this.reconnectBaseMs;
      this._connect();
    } else {
      this._scheduleReconnect();
    }
  }

  async _ensureSubscriptions() {
    if (!this.started || this._subscriptionsCreated || this._pendingSubscriptions) return;
    if (!this.sessionId || !this.broadcasterId) return;
    this._pendingSubscriptions = true;

    let token = await this._getSubscriptionToken();
    if (!token) { log('warn', 'EventSubClient: no access token available.'); this._pendingSubscriptions = false; return; }

    let allOk = true;
    let retriedAuth = false;
    for (const [type, { version, condition }] of this._subscriptions) {
      try {
        const resolvedCondition = { ...condition };
        // Auto-fill broadcaster_user_id if condition uses it
        if ('broadcaster_user_id' in resolvedCondition && !resolvedCondition.broadcaster_user_id) {
          resolvedCondition.broadcaster_user_id = this.broadcasterId;
        }

        let response = await this._createSubscription(token, type, version, resolvedCondition);
        // A 401 means the token itself was rejected: reconnecting with the same
        // token can never succeed, so force a refresh and retry once.
        if (response.status === 401 && !retriedAuth) {
          retriedAuth = true;
          log('warn', `Subscription auth failed for ${type}. Refreshing token and retrying.`);
          const refreshed = await this._getSubscriptionToken({ forceRefresh: true });
          if (refreshed) {
            token = refreshed;
            response = await this._createSubscription(token, type, version, resolvedCondition);
          }
        }

        if (response.status === 409) {
          log('info', `EventSub subscription already exists: ${type}`);
          continue;
        }
        if (response.status === 429) {
          log('warn', `Subscription rate limited for ${type}. Will retry.`);
          allOk = false;
          this._scheduleReconnect(true);
          break;
        }
        if (response.status === 401) {
          log('warn', `Subscription auth failed for ${type}. Reconnecting.`);
          allOk = false;
          this._reconnect();
          break;
        }
        if (!response.ok) {
          const errText = await response.text();
          log('warn', `Subscription failed for ${type} (${response.status}): ${errText}`);
          allOk = false;
          continue;
        }
        const payload = await response.json();
        const subId = payload?.data?.[0]?.id;
        log('info', `EventSub subscription ready: ${type} (${subId || 'ok'})`);
      } catch (err) {
        log('warn', `Failed to create subscription ${type}: ${err.message}`);
        allOk = false;
      }
    }
    this._subscriptionsCreated = allOk;
    this._pendingSubscriptions = false;
    if (allOk) {
      this.currentReconnectDelay = this.reconnectBaseMs;
      this._setConnected(true);
    }
  }

  /**
   * Token used to create subscriptions. Channel points require the
   * broadcaster's token; fall back to the bot's when none is configured.
   */
  async _getSubscriptionToken({ forceRefresh = false } = {}) {
    const api = this.twitchApi;
    if (forceRefresh && api.refreshBroadcasterAccessToken) {
      return api.refreshBroadcasterAccessToken();
    }
    return (await api.getBroadcasterAccessToken?.()) || api.getAccessToken();
  }

  _createSubscription(token, type, version, condition) {
    return fetch('https://api.twitch.tv/helix/eventsub/subscriptions', {
      method: 'POST',
      headers: {
        'Client-Id': this.twitchApi.authProvider.clientId,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        type, version, condition,
        transport: { method: 'websocket', session_id: this.sessionId }
      })
    });
  }
}
