'use strict';

process.env.NODE_ENV = 'test';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Hono } = require('hono');
const { createApp, requireBearerAuth } = require('@rajbos/ai-engineering-fluency-sharing-server');

test('CommonJS library composes Hono 5 routes and preserves auth and route precedence', async () => {
  const routes = new Hono();
  routes.get('/private', requireBearerAuth, (c) => c.text('private'));
  routes.get('/ping', (c) => c.text('pong'));
  const app = createApp({
    extend: (server) => {
      server.get('/health', (c) => c.text('overridden'));
      server.route('/vendor', routes);
    },
  });

  assert.ok(app instanceof Hono);
  assert.equal(await (await app.request('/health')).text(), 'overridden');
  assert.equal(await (await app.request('/vendor/ping')).text(), 'pong');
  assert.equal((await app.request('/vendor/private')).status, 401);
});
