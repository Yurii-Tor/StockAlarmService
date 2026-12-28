import { generateKeyPairSync, sign } from 'node:crypto';
import {
  FAKE_GOOGLE_CLIENT_ID,
  FAKE_GOOGLE_PROFILES,
  TEST_AUTH_BASE_URL,
} from './fake-google-fixtures';

const KEY_ID = 'stockalarm-f001-test-key';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = {
  ...publicKey.export({ format: 'jwk' }),
  alg: 'RS256',
  kid: KEY_ID,
  use: 'sig',
};

function signedIdToken(profile: (typeof FAKE_GOOGLE_PROFILES)[keyof typeof FAKE_GOOGLE_PROFILES]) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: KEY_ID })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      iss: 'https://accounts.google.com',
      aud: FAKE_GOOGLE_CLIENT_ID,
      sub: profile.sub,
      email: profile.email,
      email_verified: profile.emailVerified,
      name: profile.name,
      iat: now,
      exp: now + 3600,
    }),
  ).toString('base64url');
  const unsigned = `${header}.${payload}`;
  const signature = sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url');
  return `${unsigned}.${signature}`;
}

const idTokens = Object.fromEntries(
  Object.entries(FAKE_GOOGLE_PROFILES).map(([code, profile]) => [code, signedIdToken(profile)]),
);

// The key is synthetic and is created only by the DispatcherDO test operation.
// Keep in-memory per-fixture counts so quota and issuer-drift cases can be
// replayed through the real adapter without a network request or secret.
const alphaRequestCounts = new Map<string, Map<string, number>>();

export function syntheticAlphaRequestCounts(fixtureId: string): Record<string, number> {
  for (const [apiKey, counts] of alphaRequestCounts) {
    if (!apiKey.endsWith(`-${fixtureId}`)) continue;
    return Object.fromEntries(counts);
  }
  return {};
}

function alphaRequestCount(apiKey: string, functionName: string): number {
  const functions = alphaRequestCounts.get(apiKey) ?? new Map<string, number>();
  const previous = functions.get(functionName) ?? 0;
  functions.set(functionName, previous + 1);
  alphaRequestCounts.set(apiKey, functions);
  return previous;
}

function alphaPayload(apiKey: string, functionName: string, symbol: string): Response {
  const scenarios = ['quota', 'entitlement', 'issuer-mismatch', 'cik-drift', 'empty-bars', 'nonhit', 'hit'] as const;
  const scenario = scenarios.find((candidate) => apiKey.startsWith(`synthetic-alpha-${candidate}-`));
  if (!scenario) return Response.json({ error: 'invalid_synthetic_alpha_fixture' }, { status: 403 });
  const priorCalls = alphaRequestCount(apiKey, functionName);
  const fixtureId = apiKey.slice(`synthetic-alpha-${scenario}-`.length);
  if (fixtureId.startsWith('f007')) {
    // This test-only host-side log records one line per actual fake outbound
    // request without exposing the synthetic key, URL, or response payload.
    console.log(JSON.stringify({
      event: 'f007_fake_alpha_request',
      fixtureId,
      functionName,
      requestNumber: priorCalls + 1,
    }));
  }

  if (scenario === 'quota' && functionName === 'SPLITS') {
    if (fixtureId === 'f0070000-0000-0000-0000-000000000200') {
      // Mirror the production failure class with the HTTP 200 error-message
      // shape reported by Workers Logs. This remains a synthetic fixture.
      return Response.json({ Note: 'The API rate limit is 25 requests per day.' }, { status: 200 });
    }
    // Deliberately omit Retry-After to exercise the documented 24 hour fallback.
    return Response.json({ Note: 'The API rate limit is 25 requests per day.' }, { status: 429 });
  }
  if (scenario === 'entitlement' && functionName === 'SPLITS') {
    return Response.json({ Information: 'This endpoint is available under a premium subscription.' }, { status: 403 });
  }
  if (functionName === 'SPLITS') return Response.json({ symbol, data: [] });
  if (functionName === 'OVERVIEW') {
    const issuerName = scenario === 'issuer-mismatch' ? 'Different Issuer Inc.' :
      symbol.toUpperCase() === 'AAPL' ? 'Apple Inc.' : 'Test Security';
    const cik = scenario === 'cik-drift' && priorCalls > 0 ? '2' : '1';
    return Response.json({
      Symbol: symbol,
      Exchange: 'NASDAQ',
      Currency: 'USD',
      AssetType: 'Common Stock',
      Name: issuerName,
      CIK: cik,
    });
  }
  if (functionName === 'TIME_SERIES_DAILY') {
    const dates = [
      '2026-09-21', '2026-09-22', '2026-09-23', '2026-09-24', '2026-09-25',
      '2026-09-28', '2026-09-29', '2026-09-30', '2026-10-01', '2026-10-02', '2026-10-05',
    ];
    const series = scenario === 'empty-bars' || scenario === 'cik-drift' ? {} : Object.fromEntries(
      dates.map((date) => [date, {
        '1. open': '100',
        '2. high': scenario === 'hit' && date === '2026-10-02' ? '112' : '102',
        '3. low': '98',
        '4. close': scenario === 'hit' && date === '2026-10-02' ? '111' : '100',
      }]),
    );
    return Response.json({
      'Meta Data': { '2. Symbol': symbol, '5. Time Zone': 'US/Eastern' },
      'Time Series (Daily)': series,
    });
  }
  return Response.json({ error: 'unsupported_synthetic_alpha_function' }, { status: 400 });
}

/** Local-only OAuth endpoints for the Vitest Miniflare Worker. */
export async function fakeGoogleOutboundService(request: Request): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === 'GET' && url.hostname === 'data.alpaca.markets' && url.pathname === '/v1/corporate-actions'
    && request.headers.get('APCA-API-KEY-ID') === 'fixture-native-fetch') {
    return Response.json({ corporate_actions: {}, next_page_token: null });
  }

  if (url.hostname === 'www.alphavantage.co' && url.pathname === '/query' && request.method === 'GET') {
    const apiKey = url.searchParams.get('apikey') ?? '';
    const functionName = url.searchParams.get('function') ?? '';
    const symbol = url.searchParams.get('symbol') ?? '';
    if (!symbol || !['OVERVIEW', 'SPLITS', 'TIME_SERIES_DAILY'].includes(functionName)) {
      return Response.json({ error: 'invalid_synthetic_alpha_request' }, { status: 400 });
    }
    return alphaPayload(apiKey, functionName, symbol);
  }

  if (url.hostname === 'oauth2.googleapis.com' && url.pathname === '/token' && request.method === 'POST') {
    const form = await request.formData();
    const code = form.get('code');
    const codeVerifier = form.get('code_verifier');
    const redirectUri = form.get('redirect_uri');

    if (
      typeof code !== 'string' ||
      typeof codeVerifier !== 'string' ||
      !codeVerifier ||
      redirectUri !== `${TEST_AUTH_BASE_URL}/api/v1/auth/callback/google`
    ) {
      return Response.json({ error: 'invalid_test_oauth_request' }, { status: 400 });
    }

    const idToken = idTokens[code as keyof typeof idTokens];
    if (!idToken) return Response.json({ error: 'invalid_grant' }, { status: 400 });

    return Response.json({
      access_token: 'f001-fake-access-token',
      token_type: 'Bearer',
      expires_in: 3600,
      scope: 'openid email profile',
      id_token: idToken,
    });
  }

  if (url.hostname === 'www.googleapis.com' && url.pathname === '/oauth2/v3/certs' && request.method === 'GET') {
    return Response.json({ keys: [jwk] }, { headers: { 'cache-control': 'public, max-age=3600' } });
  }

  return Response.json({ error: 'unexpected_test_outbound_request' }, { status: 502 });
}
