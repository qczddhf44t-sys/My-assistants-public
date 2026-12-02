import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'connected-apps-'));
Object.assign(process.env, {
  NODE_ENV: 'test',
  SESSION_SECRET: 'connected-apps-test-secret',
  DB_PATH: path.join(temp, 'db.sqlite'),
  FILES_PATH: path.join(temp, 'files'),
  HOST: '127.0.0.1',
  DEV_LOGIN: '1',
  OWNER_EMAIL: 'owner@example.test',
  ENABLE_PAID_PROVIDERS: '0',
  COMPOSIO_API_KEY: '',
});

const { Hono } = await import('hono');
const { Sessions } = await import('@composio/core');
const { api } = await import('../../server/src/routes.js');
const { FEATURED_APPS } = await import('../../server/src/featured-apps.js');
const app = new Hono();
app.route('/api', api);

after(() => {
  fs.rmSync(temp, { recursive: true, force: true });
});

async function loginCookie(): Promise<string> {
  const res = await app.request('/api/auth/dev', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'owner@example.test', name: 'Owner' }),
  });
  assert.equal(res.status, 200);
  const setCookie = res.headers.get('set-cookie');
  assert.ok(setCookie);
  return setCookie.split(';')[0];
}

test('GET /api/apps requires auth and returns configured: false when Composio is disabled', async () => {
  const unauth = await app.request('/api/apps');
  assert.equal(unauth.status, 401);

  const cookie = await loginCookie();
  const res = await app.request('/api/apps', { headers: { cookie } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.configured, false);
  assert.deepEqual(body.apps, []);
  assert.deepEqual(body.connected, []);
  assert.deepEqual(body.connectedApps, []);
});

test('POST /api/apps/:slug/connect returns 503 when Composio is unconfigured', async () => {
  const cookie = await loginCookie();
  const res = await app.request('/api/apps/slack/connect', {
    method: 'POST',
    headers: { cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.match(body.error, /Composio/i);
});

test('GET /api/apps/callback handles failed and unverified callbacks safely', async () => {
  const failedRes = await app.request('/api/apps/callback?slug=slack&status=failed');
  assert.equal(failedRes.status, 200);
  const failedHtml = await failedRes.text();
  assert.match(failedHtml, /Connection failed/i);
  assert.doesNotMatch(failedHtml, /grokbot-connected/);

  const unverifiedRes = await app.request('/api/apps/callback?slug=slack');
  assert.equal(unverifiedRes.status, 200);
  const unverifiedHtml = await unverifiedRes.text();
  assert.match(unverifiedHtml, /Return to Connected apps/i);
  assert.doesNotMatch(unverifiedHtml, /grokbot-connected/);
});

test('featured apps use real catalog entries and Shopify uses its project OAuth config', async (t) => {
  const cookie = await loginCookie();
  const headers = { cookie, 'Content-Type': 'application/json' };
  const config = {
    id: 'ac_shopify', name: 'Shopify OAuth', no_of_connections: 0, status: 'ENABLED',
    auth_scheme: 'OAUTH2', toolkit: { slug: 'shopify', logo: '' },
    is_composio_managed: false, is_enabled_for_tool_router: true,
  };
  let shopifyConfigs: (typeof config)[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname.endsWith('/toolkits')) {
      if (!url.searchParams.has('cursor')) {
        return Response.json({ items: [{ slug: 'slack', name: 'Slack' }], next_cursor: 'featured-page' });
      }
      return Response.json({ items: FEATURED_APPS.map(({ slug, name }) => ({ slug, name })) });
    }
    if (url.pathname.endsWith('/connected_accounts')) return Response.json({ items: [], total_pages: 1 });
    if (url.pathname.endsWith('/auth_configs')) {
      assert.equal(url.searchParams.get('toolkit_slug'), 'shopify');
      return Response.json({ items: shopifyConfigs, total_pages: 1 });
    }
    if (url.pathname.endsWith('/auth_configs/ac_shopify')) return Response.json(config);
    if (url.pathname.endsWith('/auth_configs/ac_wrong')) {
      return Response.json({ ...config, id: 'ac_wrong', toolkit: { slug: 'slack', logo: '' } });
    }
    throw new Error(`Unexpected Composio request: ${url.pathname}`);
  });
  const session = {
    sessionId: 'session_test',
    config: { auth_configs: { github: 'ac_github' } as Record<string, string> },
    async update({ authConfigs }: { authConfigs: Record<string, string> }) {
      session.config.auth_configs = authConfigs;
    },
    async authorize(slug: string, { callbackUrl }: { callbackUrl: string }) {
      assert.equal(new URL(callbackUrl).searchParams.get('slug'), slug);
      if (slug === 'shopify') assert.equal(session.config.auth_configs.shopify, 'ac_shopify');
      return { redirectUrl: `https://connect.composio.dev/link/${slug}` };
    },
  };
  t.mock.method(Sessions.prototype, 'create', async () => session);

  const saved = await app.request('/api/apps/composio', {
    method: 'PUT', headers, body: JSON.stringify({ apiKey: 'mock-project-key' }),
  });
  assert.equal(saved.status, 200);
  const catalog = await app.request('/api/apps?limit=1', { headers });
  assert.equal(catalog.status, 200);
  const body = await catalog.json();
  assert.deepEqual(body.apps.map((entry: { slug: string }) => entry.slug), ['slack']);
  assert.deepEqual(body.featuredApps.map((entry: { slug: string }) => entry.slug), FEATURED_APPS.map(({ slug }) => slug));

  const start = (slug: string, authConfigId?: string) => app.request(`/api/apps/${slug}/connect`, {
    method: 'POST', headers, body: JSON.stringify({ authConfigId }),
  });
  for (const { slug } of FEATURED_APPS.filter(({ slug }) => slug !== 'shopify')) {
    const response = await start(slug);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { redirectUrl: `https://connect.composio.dev/link/${slug}` });
  }
  const missing = await start('shopify');
  assert.equal(missing.status, 409);
  assert.match((await missing.json()).error, /Create a Shopify OAuth config/);
  assert.equal((await start('shopify', 'ac_wrong')).status, 409);
  shopifyConfigs = [config];
  const shopify = await start('shopify');
  assert.equal(shopify.status, 200);
  assert.equal((await shopify.json()).redirectUrl, 'https://connect.composio.dev/link/shopify');
  assert.deepEqual(session.config.auth_configs, { github: 'ac_github', shopify: 'ac_shopify' });
});
