import type {
  CreateItemBody,
  DraftResponse,
  FieldError,
  ItemDetail,
  ItemSummary,
  AuthMethods,
  EmailPreference,
  Me,
  Quote,
  ReviewEvent,
  ReviewPlanInput,
  ReviewReminder,
  SearchResponse,
  PriceRule,
  PriceRuleInput,
  PriceRulesResponse,
  PriceEvent,
  AppNotification,
  NotificationCursor,
} from './types';

/**
 * API client.
 *
 * Same-origin with `credentials: 'include'`, because the session is an
 * HttpOnly cookie the page cannot read (ADR-0004, NFR-08). There is no token
 * to attach and none to leak.
 */

export class ApiError extends Error {
  readonly code: string | null;

  constructor(
    readonly status: number,
    readonly title: string,
    detail?: string,
    /** Present on 422: per-field validation failures. */
    readonly errors: FieldError[] = [],
    code?: string,
  ) {
    super(detail ?? title);
    this.name = 'ApiError';
    this.code = code ?? null;
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`/api/v1${path}`, {
    ...init,
    credentials: 'include',
    headers: { accept: 'application/json', ...(init.headers ?? {}) },
  });

  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as
      | { title?: string; detail?: string; errors?: FieldError[]; code?: string }
      | null;
    throw new ApiError(
      response.status,
      body?.title ?? response.statusText,
      body?.detail,
      body?.errors ?? [],
      typeof body?.code === 'string' ? body.code : undefined,
    );
  }

  if (response.status === 204) return null as T;
  return (await response.json()) as T;
}

export const api = {
  me: () => request<Me>('/me'),

  authMethods: () => request<AuthMethods>('/auth/methods'),

  signInWithMagicLink: (email: string, callbackURL: string) =>
    request<{ status: boolean }>('/auth/sign-in/magic-link', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, callbackURL, errorCallbackURL: '/login' }),
    }),

  requestEmailSignIn: (email: string, callbackURL: string) =>
    request<
      | { status: 'sent'; expiresAt: number; resendAfterSeconds: number }
      | { status: 'throttled'; retryAfterSeconds: number }
    >(
      '/auth/email-sign-in/request',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, callbackURL }),
      },
    ),

  verifyEmailSignInCode: (email: string, code: string) =>
    request<{ status: 'signed-in'; redirectTo: string }>('/auth/email-sign-in/verify-code', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, code }),
    }),

  signInWithGoogle: (callbackURL: string) =>
    request<{ url: string }>('/auth/sign-in/social', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'google',
        callbackURL,
        errorCallbackURL: '/login',
        disableRedirect: true,
      }),
    }),

  signOut: () => request<unknown>('/auth/sign-out', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
    signal: AbortSignal.timeout(10_000),
  }),

  pushConfig: () => request<{
    available: boolean;
    appId: string | null;
    sessionGeneration: number | null;
  }>('/push/config', { signal: AbortSignal.timeout(8_000) }),

  pushSubscriptions: () => request<{ subscriptions: Array<{
    subscriptionId: string;
    platform: string | null;
    label: string | null;
    lastSeenAt: number | null;
    currentSession: boolean;
  }> }>('/push/subscriptions', { signal: AbortSignal.timeout(8_000) }),

  registerPushSubscription: (subscriptionId: string, platform: string | null, sessionGeneration: number) =>
    request<{ registered: boolean }>('/push/subscriptions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subscriptionId, platform, sessionGeneration }),
      signal: AbortSignal.timeout(8_000),
    }),

  detachPushSubscription: (subscriptionId: string) =>
    request<{ detached: boolean; sessionGeneration: number }>(`/push/subscriptions/${encodeURIComponent(subscriptionId)}`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(6_000),
    }),

  detachCurrentPushSubscriptions: () => request<{ detached: boolean; sessionGeneration: number }>(
    '/push/subscriptions/current',
    { method: 'DELETE', signal: AbortSignal.timeout(6_000) },
  ),

  notifications: (cursor?: NotificationCursor) => request<{
    items: AppNotification[];
    unreadCount: number;
    nextCursor: NotificationCursor | null;
  }>(`/push/notifications${cursor ? `?beforeCreatedAt=${cursor.createdAt}&beforeId=${encodeURIComponent(cursor.id)}` : ''}`),

  markNotificationRead: (id: string) =>
    request<{ read: boolean }>(`/push/notifications/${encodeURIComponent(id)}/read`, { method: 'POST' }),

  searchInstruments: (query: string, signal?: AbortSignal) =>
    request<SearchResponse>(`/instruments/search?q=${encodeURIComponent(query)}`, { signal }),

  quote: (instrumentRef: string, refresh = false) =>
    request<Quote>(
      `/instruments/${encodeURIComponent(instrumentRef)}/quote${refresh ? '?refresh=true' : ''}`,
    ),

  draftFromInstrument: (body: {
    instrumentRef: string;
    intent: 'watching' | 'open';
    useLatestQuoteAsEntryPrice?: boolean;
    timezone?: string;
  }) =>
    request<DraftResponse>('/investment-items/draft-from-instrument', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),

  createItem: (body: CreateItemBody) =>
    request<ItemDetail>('/investment-items', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),

  listItems: () => request<{ items: ItemSummary[] }>('/investment-items'),

  getItem: (id: string) => request<ItemDetail>(`/investment-items/${id}`),

  deleteItem: (id: string) =>
    request<null>(`/investment-items/${id}`, { method: 'DELETE' }),

  thesisVersions: (id: string) =>
    request<{
      versions: Array<{
        id: string;
        versionNo: number;
        body: string;
        changeSummary: string | null;
        createdAt: number;
      }>;
    }>(`/investment-items/${id}/thesis/versions`),

  saveThesis: (id: string, body: string, changeSummary?: string) =>
    request<{ versionId: string; versionNo: number }>(`/investment-items/${id}/thesis`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ body, changeSummary: changeSummary ?? null }),
    }),

  reviewPlans: (itemId: string) =>
    request<{ reminders: ReviewReminder[]; events: ReviewEvent[] }>(
      `/investment-items/${encodeURIComponent(itemId)}/review-plans`,
    ),

  createReviewPlan: (itemId: string, body: ReviewPlanInput, requestId: string) =>
    request<{ id: string; revision: number; scheduledAt: number }>(
      `/investment-items/${encodeURIComponent(itemId)}/review-plans`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'Idempotency-Key': requestId },
        body: JSON.stringify(body),
      },
    ),

  updateReviewPlan: (id: string, body: ReviewPlanInput & { revision: number }) =>
    request<{ id: string; revision: number; scheduledAt: number; resolvedLocalDateTime: string }>(
      `/review-plans/${encodeURIComponent(id)}`,
      { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
    ),

  cancelReviewPlan: (id: string) =>
    request<{ cancelled: boolean }>(`/review-plans/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  reviewEvent: (id: string) =>
    request<ReviewEvent>(`/review-events/${encodeURIComponent(id)}`),

  completeReview: (
    id: string,
    body: { note: string | null; nextReminder?: ReviewPlanInput | null },
  ) => request<{ occurrenceId: string; reviewedAt: number; reminderId: string | null; alreadyReviewed: boolean }>(
    `/review-events/${encodeURIComponent(id)}/review`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
  ),

  retryReviewEmail: (id: string) =>
    request<{ deliveryId: string; warning: string }>(`/review-events/${encodeURIComponent(id)}/email-retry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmDuplicateRisk: true }),
    }),

  emailPreference: () => request<EmailPreference>('/email-preferences'),

  setEmailPreference: (enabled: boolean) =>
    request<{ enabled: boolean; inFlight: number }>('/email-preferences', {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled }),
    }),

  priceRules: (itemId: string) =>
    request<PriceRulesResponse>(`/investment-items/${encodeURIComponent(itemId)}/price-rules`),

  createPriceRule: (itemId: string, body: PriceRuleInput, requestId: string) =>
    request<PriceRule>(`/investment-items/${encodeURIComponent(itemId)}/price-rules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'Idempotency-Key': requestId },
      body: JSON.stringify(body),
    }),

  updatePriceRule: (id: string, body: PriceRuleInput & { revision: number }) =>
    request<PriceRule>(`/price-rules/${encodeURIComponent(id)}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }),

  disablePriceRule: (id: string, revision: number) =>
    request<{ disabled: boolean; revision: number }>(`/price-rules/${encodeURIComponent(id)}/disable`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ revision }),
    }),

  rearmPriceRule: (id: string, body: PriceRuleInput & { revision: number }) =>
    request<PriceRule>(`/price-rules/${encodeURIComponent(id)}/rearm`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }),

  retryBlockedPriceRule: (id: string, revision: number, requestId: string) =>
    request<{ recovered: boolean; ruleId: string; revision: number; affectedRuleCount: number; nextCheckAt: number }>(
      `/price-rules/${encodeURIComponent(id)}/recover`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'Idempotency-Key': requestId },
        body: JSON.stringify({ revision, acknowledgeUnknownReadiness: true }),
      },
    ),

  priceEvent: (id: string) => request<PriceEvent>(`/price-events/${encodeURIComponent(id)}`),

  retryPriceEventEmail: (id: string) =>
    request<{ deliveryId: string }>(`/price-events/${encodeURIComponent(id)}/email-retry`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirmDuplicateRisk: true }),
    }),
};

/** Callback paths stay on this origin and preserve the page the user opened. */
export function currentCallbackPath(): string {
  const path = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) return '/';
  try {
    return new URL(path, window.location.origin).origin === window.location.origin ? path : '/';
  } catch {
    return '/';
  }
}

const AUTH_RETURN_STORAGE_KEY = 'stockalarm.auth-return.v1';
const AUTH_RETURN_TTL_MS = 20 * 60 * 1000;
const PRIVATE_AUTH_QUERY_KEYS = new Set([
  'access_token',
  'client_secret',
  'code',
  'code_verifier',
  'credential',
  'email',
  'error',
  'error_description',
  'error_uri',
  'id_token',
  'iss',
  'login_hint',
  'nonce',
  'oauth_token',
  'oauth_verifier',
  'refresh_token',
  'session_state',
  'state',
  'token',
]);

function hasPrivateAuthParameter(params: URLSearchParams): boolean {
  return [...params.keys()].some((key) => PRIVATE_AUTH_QUERY_KEYS.has(key.toLowerCase()));
}

function removePrivateAuthParameters(params: URLSearchParams): void {
  for (const key of [...params.keys()]) {
    if (PRIVATE_AUTH_QUERY_KEYS.has(key.toLowerCase())) params.delete(key);
  }
}

interface StoredAuthReturn {
  path: string;
  expiresAt: number;
}

/**
 * Auth callbacks may return to one of the app's routes, but never to an
 * arbitrary same-origin endpoint. This record contains routing state only;
 * credentials and OAuth values stay in HttpOnly cookies and the callback URL.
 */
export function safeAuthReturnPath(candidate: string): string {
  if (!candidate.startsWith('/') || candidate.startsWith('//') || candidate.includes('\\')) return '/';

  try {
    const target = new URL(candidate, window.location.origin);
    if (target.origin !== window.location.origin || /%(?:2f|5c)/i.test(target.pathname)) return '/';

    const knownRoute = target.pathname === '/' ||
      target.pathname === '/add' ||
      target.pathname === '/settings/email' ||
      /^\/(?:items|reviews|price-events)\/[^/]+$/.test(target.pathname);
    if (!knownRoute) return '/';

    removePrivateAuthParameters(target.searchParams);
    const hash = target.hash.slice(1);
    const safeHash = hash.includes('=') && hasPrivateAuthParameter(new URLSearchParams(hash))
      ? ''
      : target.hash;

    return `${target.pathname}${target.search}${safeHash}`;
  } catch {
    return '/';
  }
}

/** Save only a short-lived, allow-listed app route for recovery after redirect. */
export function rememberAuthReturnPath(candidate: string): void {
  const record: StoredAuthReturn = {
    path: safeAuthReturnPath(candidate),
    expiresAt: Date.now() + AUTH_RETURN_TTL_MS,
  };
  try {
    window.sessionStorage.setItem(AUTH_RETURN_STORAGE_KEY, JSON.stringify(record));
  } catch {
    // Some privacy modes disable storage. Sign-in can still retry at home.
  }
}

/** Return the saved safe route, or null when no recent sign-in attempt exists. */
export function pendingAuthReturnPath(): string | null {
  try {
    const raw = window.sessionStorage.getItem(AUTH_RETURN_STORAGE_KEY);
    if (!raw) return null;
    const record = JSON.parse(raw) as Partial<StoredAuthReturn>;
    if (typeof record.path !== 'string' || typeof record.expiresAt !== 'number' || record.expiresAt <= Date.now()) {
      window.sessionStorage.removeItem(AUTH_RETURN_STORAGE_KEY);
      return null;
    }
    return safeAuthReturnPath(record.path);
  } catch {
    try {
      window.sessionStorage.removeItem(AUTH_RETURN_STORAGE_KEY);
    } catch {
      // Storage is unavailable; the caller will use the current safe route.
    }
    return null;
  }
}

/**
 * Prefer the currently opened app route. An older stored route is useful only
 * after Better Auth has brought the user back to the login recovery screen.
 */
export function authReturnPathForCurrentLocation(): string {
  const currentPath = currentCallbackPath();
  try {
    const current = new URL(currentPath, window.location.origin);
    if (current.origin !== window.location.origin) return '/';
    if (current.pathname === '/login') return pendingAuthReturnPath() ?? '/';
    return safeAuthReturnPath(currentPath);
  } catch {
    return '/';
  }
}

export function clearAuthReturnPath(): void {
  try {
    window.sessionStorage.removeItem(AUTH_RETURN_STORAGE_KEY);
  } catch {
    // Storage is unavailable; there is nothing durable to clear.
  }
}

/** Read only the error code needed for copy, then remove provider text from the URL. */
export function consumeAuthErrorFromLocation(): 'state_mismatch' | 'other' | null {
  const url = new URL(window.location.href);
  if (!url.searchParams.has('error') && !url.searchParams.has('error_description')) return null;
  const reason = url.searchParams.get('error') === 'state_mismatch' ? 'state_mismatch' : 'other';
  window.history.replaceState(
    window.history.state,
    '',
    `${url.pathname}${url.hash}`,
  );
  return reason;
}
