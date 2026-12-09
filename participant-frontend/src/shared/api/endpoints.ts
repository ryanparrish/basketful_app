/**
 * API Endpoints - Typed functions for all API calls
 */
import { apiClient, setLoggingOut } from './secureClient';
import type {
  ThemeConfig,
  ProgramConfig,
  Category,
  Product,
  PaginatedResponse,
  ValidationRequest,
  ValidationResponse,
  RulesVersionResponse,
  OrderWindowStatus,
  ParticipantWindowStatus,
  Order,
  OrderListItem,
  CreateOrderRequest,
  CreateOrderResponse,
  ParticipantMeProfile,
  Balances,
} from '../types/api';

// Theme & Settings (public endpoints)
export const getThemeConfig = async (): Promise<ThemeConfig> => {
  const response = await apiClient.get('/settings/theme-config/');
  // Handle both array and single object response
  const data = Array.isArray(response.data) ? response.data[0] : response.data;
  return data || {
    primary_color: '#2F8A46',
    secondary_color: '#E8841A',
    logo: null,
    app_name: 'Basketful',
    favicon: null,
    updated_at: new Date().toISOString(),
  };
};

export const getProgramConfig = async (): Promise<ProgramConfig> => {
  const response = await apiClient.get('/settings/program-config/current/');
  return response.data;
};

// Rules Version
export const getRulesVersion = async (): Promise<RulesVersionResponse> => {
  const response = await apiClient.get('/rules/version/');
  return response.data;
};

// Order Window
export const getOrderWindow = async (): Promise<OrderWindowStatus> => {
  const response = await apiClient.get('/settings/order-window-status/');
  return response.data;
};

// Per-participant program window status (uses new per-program engine)
export const getMyWindowStatus = async (): Promise<ParticipantWindowStatus> => {
  const response = await apiClient.get('/settings/my-window/');
  return response.data;
};

// Categories
export const getCategories = async (): Promise<Category[]> => {
  const response = await apiClient.get<PaginatedResponse<Category>>('/categories/');
  return response.data.results || response.data;
};

// Products
export const getProducts = async (params?: {
  category?: number;
  search?: string;
  active?: boolean;
}): Promise<Product[]> => {
  const results: Product[] = [];
  let url: string | null = '/products/';
  // Only the first request needs explicit params — DRF's `next` link already
  // carries them, and re-sending params alongside an absolute `next` URL
  // would duplicate query keys.
  let requestParams: typeof params & { active: boolean; page_size: number } | undefined = {
    ...params,
    active: true,
    page_size: 500,
  };

  while (url) {
    // Typed explicitly: `url` is both this call's input and set from its
    // result, which TypeScript can't infer through (TS7022)
    const page: PaginatedResponse<Product> = (
      await apiClient.get<PaginatedResponse<Product>>(url, { params: requestParams })
    ).data;
    results.push(...page.results);
    url = page.next;
    requestParams = undefined;
  }

  return results;
};

export const getProduct = async (id: number): Promise<Product> => {
  const response = await apiClient.get(`/products/${id}/`);
  return response.data;
};

// Validation
export const validateCart = async (data: ValidationRequest): Promise<ValidationResponse> => {
  const response = await apiClient.post('/orders/validate-cart/', data);
  return response.data;
};

// Orders
export const getOrders = async (): Promise<OrderListItem[]> => {
  const response = await apiClient.get<PaginatedResponse<OrderListItem>>('/orders/', {
    params: { page_size: 50, me: 'true' },
  });
  return response.data.results || response.data;
};

export const getOrder = async (id: number): Promise<Order> => {
  const response = await apiClient.get(`/orders/${id}/`);
  return response.data;
};

export const createOrder = async (data: CreateOrderRequest): Promise<CreateOrderResponse> => {
  const response = await apiClient.post('/orders/', data);
  return response.data;
};

export const confirmOrder = async (orderId: number): Promise<Order> => {
  const response = await apiClient.post(`/orders/${orderId}/confirm/`);
  return response.data;
};

// Participant language preference — persists across sessions and drives
// the language of emails and API responses
export const updateMyPreferredLanguage = async (
  preferredLanguage: string
): Promise<ParticipantMeProfile> => {
  const response = await apiClient.patch('/participants/me/profile/', {
    preferred_language: preferredLanguage,
  });
  return response.data;
};

// Change the signed-in participant's password. A wrong current password or
// a weak new one comes back as 400 with field-keyed messages
export const changePassword = async (data: {
  current_password: string;
  new_password: string;
}): Promise<void> => {
  await apiClient.post('/auth/change-password/', data);
};

// Password reset (#137) — anonymous; errors are 400s with a `code`
export interface PasswordResetLink {
  uid: string;
  token: string;
}

export interface PasswordResetResult {
  app: 'participant' | 'staff';
  /** What the account signs in with: customer number, or username for staff. */
  sign_in_as: string;
}

export const requestPasswordReset = async (data: {
  identifier: string;
  recaptcha_token: string;
}): Promise<void> => {
  await apiClient.post('/auth/password-reset/', data);
};

export const validatePasswordResetLink = async (
  link: PasswordResetLink
): Promise<{ valid: boolean }> => {
  const response = await apiClient.post<{ valid: boolean }>('/auth/password-reset/validate/', link);
  return response.data;
};

export const confirmPasswordReset = async (
  data: PasswordResetLink & { new_password: string }
): Promise<PasswordResetResult> => {
  const response = await apiClient.post<PasswordResetResult>('/auth/password-reset/confirm/', data);
  return response.data;
};

// Balances
export const getAccountBalance = async (): Promise<{
  available_balance: number;
  hygiene_balance: number;
  go_fresh_balance: number;
}> => {
  const response = await apiClient.get('/account-balances/me/');
  return response.data;
};

// Authentication - Cookie-based with httpOnly cookies
export const login = async (credentials: { customer_number: string; password: string; recaptcha_token?: string }) => {
  // Use the new cookie-based auth endpoint
  const response = await apiClient.post('/auth/login/', {
    username: credentials.customer_number,
    password: credentials.password,
    recaptcha_token: credentials.recaptcha_token
  });
  // A new session starts here: expiry handling is armed again (#164)
  setLoggingOut(false);
  return response.data;
};

export const logout = async (_refreshToken: string) => {
  // Use the new cookie-based logout endpoint that blacklists tokens.
  // Set the interceptor's logout guard before the POST: the blacklist
  // lands as part of this call, and any request that 401s afterwards is
  // the logout itself landing, not a session expiry (#164)
  setLoggingOut(true);
  try {
    await apiClient.post('/auth/logout/');
  } catch {
    // Ignore errors - cookies will be cleared on the server
  }
  return { success: true };
};

export const refreshTokenRequest = async (_refreshToken: string) => {
  // Use the new cookie-based refresh endpoint - token is read from cookie
  const response = await apiClient.post('/auth/refresh/');
  return response.data;
};

// Verify auth status
export const checkAuth = async (): Promise<{ is_authenticated: boolean; user?: { id: number; username: string; email: string } }> => {
  const response = await apiClient.get('/auth/me/');
  return response.data;
};

// Balances (updated)
export const getProfile = async (): Promise<ParticipantMeProfile> => {
  const response = await apiClient.get('/participants/me/profile/');
  return response.data;
};

export const getBalances = async (): Promise<Balances> => {
  const response = await apiClient.get('/participants/me/balances/');
  const data = response.data;
  
  // Ensure all balance values are numbers
  const availableBalance = Number(data.available_balance) || 0;
  const hygieneBalance = Number(data.hygiene_balance) || 0;
  const goFreshBalance = Number(data.go_fresh_balance) || 0;
  const fullBalance = Number(data.full_balance) || 0;
  
  return {
    available_balance: availableBalance,
    hygiene_balance: hygieneBalance,
    go_fresh_balance: goFreshBalance,
    full_balance: fullBalance,
  };
};
