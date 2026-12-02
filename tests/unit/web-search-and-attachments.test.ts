import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-websearch-'));
Object.assign(process.env, {
  SESSION_SECRET: 'test-session-secret-websearch-1234',
  HOST: '127.0.0.1',
  DEV_LOGIN: '1',
  NODE_ENV: 'test',
  APP_URL: 'http://localhost:5173',
  DB_PATH: path.join(temp, 'test.db'),
  FILES_PATH: path.join(temp, 'files'),
});

const { db, now } = await import('../../server/src/db.js');
const { buildRawEmail } = await import('../../server/src/google.js');
const { saveConnector, connectorStatus, webSearchForUser, githubTokenForUser, removeConnector } = await import('../../server/src/connectors.js');
const { parseSubtitleText } = await import('../../server/src/social-media.js');

const userId = 'u-websearch';
db.prepare('INSERT INTO users(id, email, name, created_at) VALUES (?, ?, ?, ?)')
  .run(userId, 'owner@example.com', 'Owner', now());

test('buildRawEmail builds multipart/mixed MIME with PDF attachment', () => {
  const raw = buildRawEmail({
    from: 'owner@example.com',
    to: 'hr@example.com',
    subject: 'Candidature Stage',
    body: 'Bonjour, veuillez trouver mon CV en pièce jointe.',
    attachments: [
      { filename: 'Your_Name_CV_FR.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF-1.4 fake') },
    ],
  });
  const decoded = Buffer.from(raw, 'base64url').toString('utf8');
  assert.match(decoded, /Content-Type: multipart\/mixed; boundary="myassistant_[a-f0-9]+"/);
  assert.match(decoded, /Content-Type: application\/pdf; name="Your_Name_CV_FR\.pdf"/);
  assert.match(decoded, /Content-Disposition: attachment; filename="Your_Name_CV_FR\.pdf"/);
  assert.ok(decoded.includes(Buffer.from('%PDF-1.4 fake').toString('base64')));
});

test('web_search connector encrypts Tavily key and passes days/time_range recency filter', async () => {
  const saved = saveConnector(userId, 'web_search', { provider: 'tavily', apiKey: 'tvly-test-key-123456' }, true);
  assert.equal(saved.webSearch.configured, true);
  assert.equal(saved.webSearch.enabled, true);
  assert.equal(saved.webSearch.provider, 'tavily');
  assert.equal(saved.webSearch.source, 'ui');

  const origFetch = globalThis.fetch;
  let capturedBody: any = null;
  globalThis.fetch = (async (_url: any, init: any) => {
    capturedBody = JSON.parse(String(init?.body ?? '{}'));
    return new Response(JSON.stringify({
      results: [
        { title: 'Ergonomics Internship Paris', url: 'https://example.fr/stage-1', content: 'Offre publiée cette semaine.', published_date: '2026-11-18' },
      ],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  try {
    const res = await webSearchForUser(userId, 'ergonomics internship Paris', undefined, 7);
    assert.equal(res.provider, 'tavily');
    assert.equal(res.results.length, 1);
    assert.equal(res.results[0].title, 'Ergonomics Internship Paris');
    assert.equal(res.results[0].publishedDate, '2026-11-18');
    assert.equal(capturedBody.api_key, 'tvly-test-key-123456');
    assert.equal(capturedBody.days, 7);
    assert.equal(capturedBody.time_range, 'week');
  } finally {
    globalThis.fetch = origFetch;
  }

  removeConnector(userId, 'web_search');
  assert.equal(connectorStatus(userId).webSearch.configured, false);
});

test('github connector encrypts PAT and exposes login without leaking token', () => {
  const status = saveConnector(userId, 'github', { token: 'ghp_secretToken1234567890', login: 'octocat' }, true);
  assert.equal(status.github.configured, true);
  assert.equal(status.github.enabled, true);
  assert.equal(status.github.login, 'octocat');
  assert.equal(JSON.stringify(status).includes('ghp_secretToken'), false);
  assert.equal(githubTokenForUser(userId), 'ghp_secretToken1234567890');
  removeConnector(userId, 'github');
  assert.equal(connectorStatus(userId).github.configured, false);
});

test('parseSubtitleText cleans VTT and JSON3 video captions', () => {
  const vtt = `WEBVTT
Kind: captions
Language: en

00:00:01.000 --> 00:00:03.000
<c>First line</c>

00:00:03.000 --> 00:00:05.000
First line

00:00:05.000 --> 00:00:07.000
Second &amp; final line`;
  assert.equal(parseSubtitleText(vtt), 'First line Second & final line');

  const json3 = JSON.stringify({ events: [{ segs: [{ utf8: 'Hello ' }, { utf8: 'world' }] }] });
  assert.equal(parseSubtitleText(json3), 'Hello world');
});
