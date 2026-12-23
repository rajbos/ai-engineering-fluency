// Preloaded into every test process (`node --require`): the dev SESSION_SECRET fallback is only
// allowed when NODE_ENV is explicitly "development" or "test".
process.env.NODE_ENV ??= 'test';
// Most suites authenticate with a stubbed GitHub /user endpoint, which is the legacy bearer
// path and is off by default in production. Opt in here; uploadTokens.test.ts deletes the
// flag to cover the default, and authzMatrix.test.ts uses server-issued upload tokens.
process.env.ALLOW_GITHUB_TOKEN_UPLOADS ??= 'true';
// Suites give each request its own rate-limit bucket through x-forwarded-for, which is trusted
// only behind a proxy. abuseLimits.test.ts covers the default.
process.env.TRUSTED_PROXY_HOPS ??= '1';
