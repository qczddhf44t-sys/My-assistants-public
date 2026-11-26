import * as webpush from 'web-push';
import type { PushSubscription } from 'web-push';
import { db, now } from './db.js';
import { env } from './env.js';
import { newId } from './lib/ids.js';

export interface PushPayload { title: string; body: string; url?: string; tag?: string }

db.exec(`CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_success_at INTEGER
)`);

const configured = Boolean(env.vapidPublicKey && env.vapidPrivateKey);
if (configured) webpush.setVapidDetails(`mailto:${env.ownerEmail}`, env.vapidPublicKey!, env.vapidPrivateKey!);

type Sender = (subscription: PushSubscription, payload: string) => Promise<unknown>;
let sender: Sender = (subscription, payload) => webpush.sendNotification(subscription, payload, { TTL: 3600, urgency: 'normal' });
export const setPushSenderForTest = (next?: Sender) => { sender = next ?? ((subscription, payload) => webpush.sendNotification(subscription, payload, { TTL: 3600, urgency: 'normal' })); };

export function pushConfig(userId: string) {
  const subscriptions = (db.prepare('SELECT COUNT(*) n FROM push_subscriptions WHERE user_id=?').get(userId) as { n: number }).n;
  return { configured, publicKey: configured ? env.vapidPublicKey : null, subscriptions };
}

export function savePushSubscription(userId: string, value: unknown) {
  const sub = value as Partial<PushSubscription> | null;
  const endpoint = sub?.endpoint;
  const p256dh = sub?.keys?.p256dh;
  const auth = sub?.keys?.auth;
  if (!configured) throw new Error('Push notifications aren’t set up on this server.');
  if (typeof endpoint !== 'string' || !endpoint.startsWith('https://') || endpoint.length > 4096 || typeof p256dh !== 'string' || typeof auth !== 'string' || p256dh.length > 512 || auth.length > 512) {
    throw new Error('Abonnement push invalide.');
  }
  db.prepare(`INSERT INTO push_subscriptions(id,user_id,endpoint,p256dh,auth,created_at)
    VALUES (?,?,?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id,p256dh=excluded.p256dh,auth=excluded.auth`)
    .run(newId('push'), userId, endpoint, p256dh, auth, now());
}

export function removePushSubscription(userId: string, endpoint: unknown) {
  if (typeof endpoint !== 'string') return;
  db.prepare('DELETE FROM push_subscriptions WHERE user_id=? AND endpoint=?').run(userId, endpoint);
}

export async function sendPush(userId: string, payload: PushPayload) {
  if (!configured) return 0;
  const subscriptions = db.prepare('SELECT id,endpoint,p256dh,auth FROM push_subscriptions WHERE user_id=?').all(userId) as { id: string; endpoint: string; p256dh: string; auth: string }[];
  let delivered = 0;
  await Promise.all(subscriptions.map(async (row) => {
    try {
      await sender({ endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } }, JSON.stringify(payload));
      db.prepare('UPDATE push_subscriptions SET last_success_at=? WHERE id=?').run(now(), row.id);
      delivered++;
    } catch (error) {
      const status = Number((error as { statusCode?: number }).statusCode ?? 0);
      if (status === 404 || status === 410) db.prepare('DELETE FROM push_subscriptions WHERE id=?').run(row.id);
      else console.warn('[push] delivery failed', status || 'network');
    }
  }));
  return delivered;
}
