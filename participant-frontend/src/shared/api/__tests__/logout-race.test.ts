/**
 * Repro for the logout race behind basketful_app #164's auth noise.
 *
 * Sequence observed in production logs (Dec 8 and Dec 9, 2026):
 * a participant clicks Logout; the logout endpoint blacklists the refresh
 * token and clears cookies; the app tree is still mounted for a beat, so a
 * poll or in-flight request fires with no session, gets a 401, and the
 * secureClient interceptor tries to refresh with the just-blacklisted
 * token. The refresh returns 401 `token_expired`, and the interceptor
 * dispatches SESSION_EXPIRED — the app reports its own voluntary logout
 * as a session expiry.
 *
 * These tests use the real secureClient interceptor and the real
 * endpoints.login/logout. Only the network transport is stubbed, via a
 * custom axios adapter that models the server: after logout the session
 * is dead, data requests 401, and refresh answers `token_expired`.
 *
 * Expected behavior:
 *  - After logout begins, a 401 must NOT trigger a refresh attempt and
 *    must NOT dispatch SESSION_EXPIRED.
 *  - A genuinely expired session (no logout) must still refresh and, when
 *    the refresh token is dead, still dispatch SESSION_EXPIRED.
 *  - After a fresh login, expiry handling must work again (the logout
 *    guard must not suppress refreshes for the next session).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AxiosError, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios';

// ---------------------------------------------------------------------------
// Server model
// ---------------------------------------------------------------------------

interface ServerState {
  sessionAlive: boolean;
  refreshAttempts: number;
}

function httpError(status: number, url: string, data: unknown = {}): AxiosError {
  const config = { url, headers: {} } as InternalAxiosRequestConfig;
  const response = { status, statusText: '', data, headers: {}, config } as AxiosResponse;
  return new AxiosError(`HTTP ${status}`, 'ERR_BAD_REQUEST', config, {}, response);
}

function makeAdapter(state: ServerState) {
  return async (config: InternalAxiosRequestConfig) => {
    const url = config.url ?? '';
    if (url.includes('/auth/logout')) {
      // Server: blacklist the refresh token, clear cookies
      state.sessionAlive = false;
      return { data: {}, status: 200, statusText: 'OK', headers: {}, config };
    }
    if (url.includes('/auth/refresh')) {
      state.refreshAttempts += 1;
      if (!state.sessionAlive) {
        throw httpError(401, url, { code: 'token_expired' });
      }
      return { data: {}, status: 200, statusText: 'OK', headers: {}, config };
    }
    if (url.includes('/auth/login')) {
      state.sessionAlive = true;
      return {
        data: { user: { id: 1, username: 'p1' } },
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
      };
    }
    // Data endpoints
    if (!state.sessionAlive) {
      throw httpError(401, url);
    }
    return { data: {}, status: 200, statusText: 'OK', headers: {}, config };
  };
}

// ---------------------------------------------------------------------------
// Harness: fresh module registry per test so secureClient's module-level
// state (isRefreshing, subscribers, and any logout guard) starts clean.
// ---------------------------------------------------------------------------

interface Harness {
  state: ServerState;
  expiredEvents: number;
  apiClient: typeof import('../secureClient').apiClient;
  endpoints: typeof import('../endpoints');
  SESSION_EXPIRED_EVENT: string;
  cleanup: () => void;
}

async function buildHarness(): Promise<Harness> {
  vi.resetModules();
  const axios = (await import('axios')).default;
  const secureClient = await import('../secureClient');
  const endpoints = await import('../endpoints');

  const state: ServerState = { sessionAlive: true, refreshAttempts: 0 };
  const adapter = makeAdapter(state);
  secureClient.apiClient.defaults.adapter = adapter;
  // The interceptor's refresh call goes through plain axios.post
  axios.defaults.adapter = adapter;

  const harness: Harness = {
    state,
    expiredEvents: 0,
    apiClient: secureClient.apiClient,
    endpoints,
    SESSION_EXPIRED_EVENT: secureClient.SESSION_EXPIRED_EVENT,
    cleanup: () => {},
  };
  const onExpired = () => {
    harness.expiredEvents += 1;
  };
  window.addEventListener(secureClient.SESSION_EXPIRED_EVENT, onExpired);
  harness.cleanup = () => {
    window.removeEventListener(secureClient.SESSION_EXPIRED_EVENT, onExpired);
    delete secureClient.apiClient.defaults.adapter;
    delete axios.defaults.adapter;
  };
  return harness;
}

describe('logout race: requests that 401 after logout begins', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await buildHarness();
  });
  afterEach(() => {
    h.cleanup();
  });

  it('a poll that fires after logout must not attempt a refresh or report session-expired', async () => {
    // Participant clicks Logout; the server blacklists the refresh token.
    await h.endpoints.logout('');
    expect(h.state.sessionAlive).toBe(false);

    // The still-mounted app fires a request (poll tick / late validation).
    await expect(h.apiClient.get('/participants/me/balances/')).rejects.toBeTruthy();

    // Correct behavior: no refresh against the blacklisted token, and the
    // voluntary logout is not reported as a session expiry.
    expect(h.state.refreshAttempts).toBe(0);
    expect(h.expiredEvents).toBe(0);
  });

  it('control: a genuinely expired session (no logout) still refreshes and reports', async () => {
    // Session dies without a logout (refresh token aged out / revoked).
    h.state.sessionAlive = false;

    await expect(h.apiClient.get('/participants/me/balances/')).rejects.toBeTruthy();

    expect(h.state.refreshAttempts).toBeGreaterThanOrEqual(1);
    expect(h.expiredEvents).toBeGreaterThanOrEqual(1);
  });

  it('after a fresh login, expiry handling works again', async () => {
    await h.endpoints.logout('');
    await h.endpoints.login({ customer_number: '12345', password: 'pw' });
    expect(h.state.sessionAlive).toBe(true);

    // The new session later dies without a logout.
    h.state.sessionAlive = false;
    h.state.refreshAttempts = 0;

    await expect(h.apiClient.get('/participants/me/balances/')).rejects.toBeTruthy();

    expect(h.state.refreshAttempts).toBeGreaterThanOrEqual(1);
    expect(h.expiredEvents).toBeGreaterThanOrEqual(1);
  });
});
