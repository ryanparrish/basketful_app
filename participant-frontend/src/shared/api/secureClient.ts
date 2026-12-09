/**
 * Secure API Client with httpOnly Cookie-based JWT Authentication
 * 
 * Security features:
 * - Tokens stored in httpOnly cookies (XSS protection)
 * - CSRF protection via X-CSRFToken header
 * - Automatic token refresh on 401
 * - Session expiry handling
 */
import axios, { type AxiosError, type InternalAxiosRequestConfig } from 'axios';
import i18n from '../../i18n';

const API_URL = import.meta.env.VITE_API_URL || '/api/v1';

// Session expiry event for UI handling
export const SESSION_EXPIRED_EVENT = 'session-expired';

// Dispatch session expired event for UI components to handle
const dispatchSessionExpired = () => {
  window.dispatchEvent(new CustomEvent(SESSION_EXPIRED_EVENT));
};

// Create axios instance - cookies sent automatically with credentials: 'include'
export const apiClient = axios.create({
  baseURL: API_URL,
  headers: {
    'Content-Type': 'application/json',
  },
  withCredentials: true, // Always send cookies
});

// Get CSRF token from cookie
const getCsrfToken = (): string | null => {
  const csrfToken = document.cookie
    .split('; ')
    .find((row) => row.startsWith('csrftoken='))
    ?.split('=')[1];
  return csrfToken || null;
};

// Logout guard (#164): the logout endpoint blacklists the refresh token
// server-side, but the app tree stays mounted until navigation completes,
// so a poll or in-flight request can still fire, receive a 401, and send
// the interceptor into a refresh attempt against the just-blacklisted
// token — which then reports the voluntary logout as a session expiry.
// While a logout is in progress, 401s are expected: never refresh and
// never dispatch SESSION_EXPIRED. Cleared on the next successful login.
let isLoggingOut = false;

export const setLoggingOut = (value: boolean) => {
  isLoggingOut = value;
};

// Track if we're currently refreshing to avoid infinite loops
let isRefreshing = false;
let refreshSubscribers: ((success: boolean) => void)[] = [];

const onRefreshComplete = (success: boolean) => {
  refreshSubscribers.forEach((callback) => callback(success));
  refreshSubscribers = [];
};

const addRefreshSubscriber = (callback: (success: boolean) => void) => {
  refreshSubscribers.push(callback);
};

// Request interceptor - add CSRF token for mutations
apiClient.interceptors.request.use(
  async (config: InternalAxiosRequestConfig) => {
    // Check if online
    if (!navigator.onLine) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      if (!navigator.onLine) {
        throw new Error('OFFLINE');
      }
    }

    // Add CSRF token for mutation requests
    if (config.method && ['post', 'put', 'patch', 'delete'].includes(config.method.toLowerCase())) {
      const csrfToken = getCsrfToken();
      if (csrfToken) {
        config.headers['X-CSRFToken'] = csrfToken;
      }
    }

    // Tell the backend which language to respond in (anonymous fallback;
    // authenticated requests are served in the participant's saved language)
    if (i18n.language) {
      config.headers['Accept-Language'] = i18n.language;
    }

    return config;
  },
  (error) => {
    return Promise.reject(error);
  }
);

// Response interceptor - handle 401 and token refresh
apiClient.interceptors.response.use(
  (response) => response,
  async (error: AxiosError) => {
    const originalRequest = error.config as InternalAxiosRequestConfig & { _retry?: boolean };

    // Handle 401 - try to refresh token
    if (error.response?.status === 401 && !originalRequest._retry) {
      // A 401 while logging out is the logout itself landing (the server
      // has already blacklisted the refresh token and cleared cookies):
      // reject quietly, with no refresh attempt and no expiry report (#164)
      if (isLoggingOut) {
        return Promise.reject(error);
      }

      // A rejected refresh token is the one 401 that really means the
      // session has expired
      if (originalRequest.url?.includes('/auth/refresh')) {
        dispatchSessionExpired();
        return Promise.reject(error);
      }

      // Sign-in and password reset don't depend on a session, so a 401 there
      // is a rejected request, never an expired session: hand it back to the
      // page to show its own error (#135)
      if (
        originalRequest.url?.includes('/auth/login') ||
        originalRequest.url?.includes('/auth/password-reset')
      ) {
        return Promise.reject(error);
      }

      if (isRefreshing) {
        // Wait for the refresh to complete
        return new Promise((resolve, reject) => {
          addRefreshSubscriber((success) => {
            if (success) {
              resolve(apiClient(originalRequest));
            } else {
              reject(error);
            }
          });
        });
      }

      originalRequest._retry = true;
      isRefreshing = true;

      try {
        // Try to refresh the token
        await axios.post(`${API_URL}/auth/refresh/`, {}, { withCredentials: true });
        isRefreshing = false;
        onRefreshComplete(true);
        
        // Retry the original request
        return apiClient(originalRequest);
      } catch (refreshError) {
        isRefreshing = false;
        onRefreshComplete(false);
        
        // Check if session expired. A refresh that was already in flight
        // when logout began can fail here too; that failure is still the
        // logout landing, not an expiry (#164)
        const refreshAxiosError = refreshError as AxiosError<{ code?: string }>;
        if (!isLoggingOut && refreshAxiosError.response?.data?.code === 'token_expired') {
          dispatchSessionExpired();
        }
        
        return Promise.reject(error);
      }
    }

    return Promise.reject(error);
  }
);

// Auth helper functions (simplified for cookie-based auth)
export const auth = {
  login: async (username: string, password: string, recaptchaToken: string) => {
    const response = await apiClient.post('/auth/login/', {
      username,
      password,
      recaptcha_token: recaptchaToken,
    });
    // A new session starts here: expiry handling is armed again (#164)
    isLoggingOut = false;
    return response.data;
  },

  logout: async () => {
    // Set the guard before the POST: the server blacklists the refresh
    // token as part of this call (#164)
    isLoggingOut = true;
    try {
      await apiClient.post('/auth/logout/');
    } catch {
      // Ignore errors on logout - cookies will be cleared anyway
    }
    window.location.href = `${import.meta.env.BASE_URL}login`;
  },

  // Check authentication status by calling /auth/me/
  checkAuth: async () => {
    try {
      const response = await apiClient.get('/auth/me/');
      return response.data;
    } catch {
      return null;
    }
  },

  getUser: async () => {
    const response = await apiClient.get('/auth/me/');
    return response.data;
  },
};

// Legacy exports for backwards compatibility during migration
// These are no longer used with cookie-based auth but kept for smooth transition
const getAccessToken = (): string | null => null;
const getRefreshToken = (): string | null => null;
const setTokens = (_access: string, _refresh: string): void => {};
const clearTokens = (): void => {};

export { setTokens, clearTokens, getAccessToken, getRefreshToken };
