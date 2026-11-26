import { Hono } from 'hono';
import type { AuthVars } from './lib/auth.js';
import { requireUser } from './lib/auth.js';
import {
  getAllTaskRanks, isModelTaskId, liveContext, rankingsPayload, resetTaskRanks, resolveForTask, setTaskRanks, taskMeta,
  type RankEntry,
} from './providers/model-rankings.js';

export const rankingsApi = new Hono<AuthVars>();
rankingsApi.use('/*', requireUser);

rankingsApi.get('/', async (c) => {
  const userId = c.get('user').id;
  const { accounts, usage } = await liveContext(userId);
  return c.json(rankingsPayload(userId, accounts, usage));
});

rankingsApi.put('/:task', async (c) => {
  const task = c.req.param('task');
  if (!isModelTaskId(task)) return c.json({ error: 'Unknown task.' }, 400);
  const body = await c.req.json().catch(() => ({})) as { ranks?: RankEntry[] };
  try {
    setTaskRanks(c.get('user').id, task, Array.isArray(body.ranks) ? body.ranks : []);
  } catch (error) {
    return c.json({ error: (error as Error).message }, 400);
  }
  const userId = c.get('user').id;
  const { accounts, usage } = await liveContext(userId);
  return c.json(rankingsPayload(userId, accounts, usage));
});

rankingsApi.post('/reset', async (c) => {
  const body = await c.req.json().catch(() => ({})) as { task?: string };
  const task = body.task && isModelTaskId(body.task) ? body.task : undefined;
  resetTaskRanks(c.get('user').id, task);
  const userId = c.get('user').id;
  const { accounts, usage } = await liveContext(userId);
  return c.json(rankingsPayload(userId, accounts, usage));
});

rankingsApi.get('/resolve/:task', async (c) => {
  const task = c.req.param('task');
  if (!isModelTaskId(task)) return c.json({ error: 'Unknown task.' }, 400);
  const userId = c.get('user').id;
  const { accounts, usage } = await liveContext(userId);
  const pick = resolveForTask(userId, task, { accounts, usage });
  return c.json({ task, meta: taskMeta(task), pick, ranks: getAllTaskRanks(userId)[task] });
});
