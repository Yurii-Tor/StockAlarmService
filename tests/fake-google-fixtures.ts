export const FAKE_GOOGLE_CLIENT_ID = 'stockalarm-test-google-client';
export const FAKE_GOOGLE_CLIENT_SECRET = 'stockalarm-test-google-secret';
export const TEST_AUTH_BASE_URL = 'http://localhost:4321';

export const FAKE_GOOGLE_CODES = {
  newUser: 'f001-new-google-user',
  linkVerifiedUser: 'f001-link-verified-user',
  linkUnverifiedUser: 'f001-link-unverified-user',
} as const;

export const FAKE_GOOGLE_PROFILES = {
  [FAKE_GOOGLE_CODES.newUser]: {
    sub: 'f001-google-new-user',
    email: 'google-new@example.test',
    emailVerified: true,
    name: 'New Google User',
  },
  [FAKE_GOOGLE_CODES.linkVerifiedUser]: {
    sub: 'f001-google-linked-user',
    email: 'verified-link@example.test',
    emailVerified: true,
    name: 'Verified Link User',
  },
  [FAKE_GOOGLE_CODES.linkUnverifiedUser]: {
    sub: 'f001-google-unverified-user',
    email: 'unverified-link@example.test',
    emailVerified: false,
    name: 'Unverified Link User',
  },
} as const;
