import { Hono } from 'hono';
import { createApp, requireBearerAuth, startServer } from '@rajbos/ai-engineering-fluency-sharing-server';

const routes = new Hono();
routes.get('/private', requireBearerAuth, (c) => c.text('private'));

const app = createApp({ extend: (server) => { server.route('/vendor', routes); } });
const downstreamApp: Hono = app;
const start: typeof startServer = startServer;
void downstreamApp;
void start;
