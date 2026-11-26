process.umask(0o077);
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';
const bundledCodex = fileURLToPath(new URL('../../node_modules/.bin/codex', import.meta.url));
function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env ${name}`);
  return v;
}

function loadHonchoClientEnv(): { url?: string; token?: string } {
  if (process.env.NODE_ENV === 'test') return {};
  try {
    const file = process.env.HONCHO_CLIENT_ENV || '/opt/honcho/client.env';
    if (!existsSync(file)) return {};
    const out: { url?: string; token?: string } = {};
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      const val = m[2].replace(/^['"]|['"]$/g, '').trim();
      if (m[1] === 'HONCHO_URL' && val) out.url = val;
      if (m[1] === 'HONCHO_TOKEN' && val) out.token = val;
    }
    return out;
  } catch {
    return {};
  }
}

const honchoDefaults = loadHonchoClientEnv();

export const env = {
  port: Number(process.env.PORT ?? 8787),
  appUrl: process.env.APP_URL ?? 'http://localhost:5173',
  /** Public URL of this server, used for OAuth callbacks. */
  serverUrl: process.env.SERVER_URL ?? `http://localhost:${process.env.PORT ?? 8787}`,
  host: process.env.HOST ?? '127.0.0.1',
  modelProvider: process.env.MODEL_PROVIDER ?? 'codex',
  computerProvider: process.env.COMPUTER_PROVIDER ?? 'disabled',
  paidEnabled: process.env.ENABLE_PAID_PROVIDERS === '1',
  voiceEnabled: process.env.ENABLE_VOICE === '1' && process.env.ENABLE_PAID_PROVIDERS === '1',
  ownerPassword: process.env.OWNER_PASSWORD ?? '',
  ownerEmail: process.env.OWNER_EMAIL ?? 'owner@assistant.local',
  codexBin: process.env.ASSISTANT_CODEX_BIN && process.env.ASSISTANT_CODEX_BIN !== 'codex' ? process.env.ASSISTANT_CODEX_BIN : existsSync(bundledCodex) ? bundledCodex : 'codex',
  codexHome: process.env.ASSISTANT_CODEX_HOME || fileURLToPath(new URL('../../data/codex', import.meta.url)),
  codexModel: process.env.CODEX_MODEL || undefined,
  agyBin: process.env.ASSISTANT_AGY_BIN || '',
  agyHome: process.env.ASSISTANT_AGY_HOME || fileURLToPath(new URL('../../data/agy', import.meta.url)),
  agyModel: process.env.AGY_MODEL || undefined,
  desktopUrl: process.env.DESKTOP_URL ?? 'http://127.0.0.1:8090',
  macCompanionUrl: process.env.MAC_COMPANION_URL ?? 'http://127.0.0.1:8790',
  honchoUrl: process.env.HONCHO_URL ?? honchoDefaults.url ?? 'http://127.0.0.1:8000',
  honchoToken: process.env.HONCHO_TOKEN ?? honchoDefaults.token ?? '',
  desktopToken: process.env.DESKTOP_TOKEN ?? '',
  desktopWs: process.env.DESKTOP_WS ?? 'ws://127.0.0.1:6080',
  vapidPublicKey: process.env.VAPID_PUBLIC_KEY || undefined,
  vapidPrivateKey: process.env.VAPID_PRIVATE_KEY || undefined,
  filesPath: process.env.FILES_PATH || fileURLToPath(new URL('../../data/files', import.meta.url)),
  jobTimeoutMs: Number(process.env.JOB_TIMEOUT_MS ?? 600000),
  xaiKey: process.env.XAI_API_KEY ?? 'disabled',
  xaiModel: process.env.XAI_MODEL ?? 'grok-4.7',
  composioKey: process.env.ENABLE_PAID_PROVIDERS === '1' ? process.env.COMPOSIO_API_KEY ?? '' : '',
  orgoKey: process.env.ENABLE_PAID_PROVIDERS === '1' ? process.env.ORGO_API_KEY ?? '' : '',
  /** Orgo workspace that holds every user's box. */
  orgoWorkspaceId: process.env.ORGO_WORKSPACE_ID ?? '',
  /** Orgo box size for new users. */
  orgoRamGb: Number(process.env.ORGO_RAM_GB ?? 8),
  orgoCpu: Number(process.env.ORGO_CPU ?? 2),
  orgoResolution: process.env.ORGO_RESOLUTION ?? '1280x800x24',
  sessionSecret: req('SESSION_SECRET'),
  devLogin: process.env.DEV_LOGIN === '1',
  dbPath: process.env.DB_PATH || fileURLToPath(new URL('../../data/grokbot.db', import.meta.url)),
  tavilyApiKey: (process.env.TAVILY_API_KEY ?? '').trim(),
  serperApiKey: (process.env.SERPER_API_KEY ?? '').trim(),
  braveSearchApiKey: (process.env.BRAVE_SEARCH_API_KEY ?? '').trim(),
  searxngUrl: (process.env.SEARXNG_URL ?? '').trim().replace(/\/+$/, ''),
};

if (env.devLogin && env.host !== '127.0.0.1') throw new Error('DEV_LOGIN is only allowed on 127.0.0.1');
if (env.host !== '127.0.0.1' && (env.ownerPassword.length < 16 || !env.appUrl.startsWith('https:'))) throw new Error('Remote hosting requires HTTPS and an owner password of at least 16 characters');
