import { assertProjectProvider } from '../shared-memory.js';
import { withComputerContext } from '../providers/computer.js';
import { takeoverActive } from '../takeover.js';
import { db, now } from '../db.js';
import { env } from '../env.js';
import { newId } from '../lib/ids.js';
import { appendHistory, appendRow, emitBot, getBotRow, getRow, listRows, loadHistory, setLive, updateRow } from '../store.js';
import type { MediaAttachment, MessageBody, ToolCallBody } from '../types.js';
import { DEFAULT_THINKING_EFFORT, isThinkingEffort, THINKING_GUIDANCE, type ThinkingEffort } from '../thinking-effort.js';
import { composioTools, toolkitInfo } from '../composio.js';
import { systemPrompt } from './prompt.js';
import { repairHistory } from './history.js';
import { maybeCompact, noteUsage } from './memory.js';
import { activityFor, functionSchemas, policyFor, runComposioTool, toolMap, type ToolCtx, type ToolResult } from './tools.js';
import { CodexProvider, modelProvider, providerError, resolveModelProvider, type ResolvedModel } from '../providers/model.js';
import { accountFamily, candidateLabel, fallbackNotice, isFallbackableError, isModelTaskId, nextRankedModel } from '../providers/model-rankings.js';
import { accountRow, accountKeyProvider, accountClient } from '../providers/accounts.js';
import { activeJob, addInstruction, checkpoint, createJob, jobById, recoverJobs, setJobState, type Checkpoint, type Job } from '../jobs.js';
import { readArtifact } from '../artifacts.js';
import { saveMediaAttachment } from '../media-artifacts.js';
import { classifyTool, explicitlyRequested, gateOn, isConfirmation } from '../action-gate.js';
import { isIncognito, logToolAction, markGenerationIncognito, modelPrivacy } from '../privacy-settings.js';
import { filterModelInput } from '../redact.js';
import { effectiveMemoryBackend } from '../memory-backend.js';
import { syncConversationMessagesToHoncho } from './honcho.js';
import { redactSecretValues, resolveSecretRefs } from '../secrets.js';
import { routineEmailAttachment, routineEmailDecision } from '../routine-email.js';

export type Trigger =
  | { type: 'user'; text: string; images?: {name:string;mime:string}[] }
  | { type: 'routine'; routineId: string; name: string; prompt: string; scheduled?: boolean }
  | { type: 'bot'; fromBotId: string; fromName: string; text: string; depth: number }
  | { type: 'system'; text: string; userText?: string }
  | { type: 'resume' };
const MAX_STEPS = 40;
db.exec(`
  CREATE TABLE IF NOT EXISTS bot_model_fallbacks (
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    priority INTEGER NOT NULL,
    account_id TEXT NOT NULL REFERENCES ai_accounts(id) ON DELETE CASCADE,
    model TEXT NOT NULL,
    effort TEXT,
    PRIMARY KEY (bot_id, priority)
  )
`);
const WRAP_UP_STEPS = 8;
const KEEP_IMAGES = 3;
const aborts = new Map<string, AbortController>();
let pumping = false;
let stopping = false;
let timer: NodeJS.Timeout | undefined;
export function startWorker() { recoverJobs(); timer = setInterval(() => void pump(), 500); timer.unref(); void pump(); }
export function stopWorker() { stopping = true; clearInterval(timer); for (const a of aborts.values()) a.abort(); }
export function enqueue(botId: string, trigger: Trigger, parent?: Job): string | undefined {
  const bot = getBotRow(botId); if (!bot) return;
  const current = activeJob(botId);
  if (trigger.type === 'resume') {
    if (current && current.state === 'waiting_approval') setJobState(current.id, 'queued');
    void pump(); return current?.id;
  }
  if (current && trigger.type === 'user') {
    addInstruction(current.id, trigger.text, 'user');
    if (current.state === 'waiting_input' && current.error_code !== 'uncertain_action') setJobState(current.id, 'queued');
    // A new message while a "Blocked: …" gate card waits replaces that question (the card expires at the next safe point).
    else if (current.state === 'waiting_approval' && pendingGateApproval(botId)) setJobState(current.id, 'queued');
    void pump(); return current.id;
  }
  if (trigger.type === 'routine' && (db.prepare("SELECT 1 FROM jobs WHERE bot_id=? AND json_extract(trigger,'$.routineId')=? AND state NOT IN ('completed','failed','cancelled')").get(botId, trigger.routineId))) return;
  const job = createJob(botId, bot.user_id, trigger, parent);
  void pump(); return job.id;
}
export const isBotBusy = (botId: string) => !!activeJob(botId);
/** Hidden note to the Bot (no chat row): joins the active job, waking it if it waits on the user, or starts a new one. */
export function resumeWithNote(botId: string, text: string) {
  const current = activeJob(botId);
  if (current) {
    addInstruction(current.id, text, 'system');
    if (current.state === 'waiting_input' && current.error_code !== 'uncertain_action') setJobState(current.id, 'queued');
    void pump(); return current.id;
  }
  return enqueue(botId, { type: 'system', text });
}
export function interrupt(botId: string) { const j = activeJob(botId); if (j) controlJob(j.id, 'cancel'); }
export function controlJob(id: string, action: 'pause' | 'resume' | 'cancel') {
  const j = jobById(id); if (!j) throw new Error('Job not found');
  if (['completed','cancelled'].includes(j.state)) throw new Error('This job has ended');
  if (action === 'cancel') {
    setJobState(id, 'cancelled', 'Cancelled. External actions already completed cannot automatically be undone.');
    aborts.get(j.bot_id)?.abort();
    if (j.root_id === j.id) {
      const children=db.prepare("SELECT id,bot_id FROM jobs WHERE root_id=? AND id<>? AND state NOT IN ('completed','failed','cancelled')").all(j.id,j.id) as any[];
      for(const child of children){setJobState(child.id,'cancelled','Cancelled with the parent task.');aborts.get(child.bot_id)?.abort();}
    }
    const botIds=[j.bot_id,...(j.root_id===j.id?(db.prepare('SELECT bot_id FROM jobs WHERE root_id=?').all(j.id) as any[]).map(x=>x.bot_id):[])];
    for(const botId of new Set(botIds)){
      const approvals=db.prepare("SELECT * FROM approvals WHERE bot_id=? AND status='pending'").all(botId) as any[];
      for(const a of approvals){db.prepare("UPDATE approvals SET status='denied',resolved_at=? WHERE id=?").run(now(),a.id);const row=getRow(botId,a.row_seq);if(row?.body.type==='card'&&row.body.card==='approval')updateRow(botId,a.row_seq,{...row.body,status:'denied'});}
    }
    appendRow(j.bot_id, 'notice', { type: 'notice', text: 'Cancelled. External actions already completed cannot automatically be undone.' });
  } else if (action === 'pause') {
    db.prepare('UPDATE jobs SET pause_requested=1 WHERE id=?').run(id);
    if (j.state !== 'running') setJobState(id, 'paused');
  } else {
    if (!['paused','waiting_input','failed'].includes(j.state)) throw new Error('This job cannot be resumed now');
    if (j.error_code === 'uncertain_action') {
      // Skip unknown outcomes on explicit resume. Never execute the action again.
      const cp: Checkpoint = JSON.parse(j.checkpoint);
      const batch = cp.batch;
      while (batch?.calls.length && db.prepare("SELECT 1 FROM job_actions WHERE id=? AND status='started'").get(`${id}:${batch.calls[0].call_id}`)) {
        const c = batch.calls.shift()!;
        appendHistory(j.bot_id, [{ type: 'function_call_output', call_id: c.call_id, output: 'Outcome unknown after a restart. Do not repeat this action. Ask the user to verify externally.' }]);
        db.prepare("UPDATE job_actions SET status='uncertain' WHERE id=?").run(`${id}:${c.call_id}`);
      }
      checkpoint(id, cp);
    }
    db.prepare('UPDATE jobs SET pause_requested=0 WHERE id=?').run(id);
    const cp: Checkpoint = JSON.parse(jobById(id)!.checkpoint);
    if (j.state === 'paused' && j.error_code === 'step_limit') {
      // Old checkpoints paused before reporting progress. Discard their unstarted proposals at the next safe point.
      db.transaction(() => {
        addInstruction(id, 'The previous attempt reached its work limit. Report what you found, what was actually done, and what remains.', 'system');
        checkpoint(id, { ...cp, steps: MAX_STEPS - 1 });
      })();
    }
    const call = cp.batch?.calls[0];
    const pending = call && db.prepare("SELECT 1 FROM approvals WHERE bot_id=? AND call_id=? AND status='pending'").get(j.bot_id, call.call_id);
    setJobState(id, pending ? 'waiting_approval' : 'queued');
    void pump();
  }
}
export async function runInBotQueue<T>(botId: string, job: () => Promise<T>): Promise<T> {
  if (isBotBusy(botId)) throw new Error('Pause or finish this bot’s jobs before memory maintenance.');
  return job();
}
async function pump() {
  if (pumping || stopping) return;
  pumping = true;
  try {
    // One global worker: no competing desktop actions, bounded cost, FIFO across bots.
    const job = db.prepare("SELECT j.* FROM jobs j WHERE j.state='queued' AND NOT EXISTS (SELECT 1 FROM jobs x WHERE x.bot_id=j.bot_id AND x.id<>j.id AND x.created_at<j.created_at AND x.state NOT IN ('completed','failed','cancelled')) ORDER BY j.created_at,j.rowid LIMIT 1").get() as Job | undefined;
    if (job && !takeoverActive(job.user_id)) {
      try {await runTurn(job);} catch {setJobState(job.id,'failed','The saved job state could not be loaded. Review its actions and start a fresh task.','invalid_checkpoint');}
    }
  } finally { pumping = false; }
}
function pruneImages(items: any[]): any[] {
  let seen = 0;
  return [...items].reverse().map(it => {
    if (it.type !== 'function_call_output' || !Array.isArray(it.output) || !it.output.some((c: any) => c.type === 'input_image')) return it;
    if (++seen <= KEEP_IMAGES) return it;
    return { ...it, output: it.output.map((c: any) => c.type === 'input_image' ? { type: 'input_text', text: '[older screenshot omitted]' } : c) };
  }).reverse();
}
function triggerItem(t: Trigger, botId: string): any | null {
  if (t.type === 'resume') return null;
  if (t.type === 'routine') {
    const attachment = routineEmailAttachment(t.routineId, botId, t.prompt);
    const delivery = !attachment ? '' : t.scheduled
      ? `[Scheduled run. The owner authorized send_email for verified drafts created in this run with ${attachment} attached. The contact checks in the routine still apply.]`
      : '[Manual run. Prepare drafts for review without automatic sending.]';
    return { role: 'user', content: `[Routine ${t.name}] ${t.prompt}${delivery ? `\n\n${delivery}` : ''}` };
  }
  if (t.type === 'bot') return { role: 'user', content: `[Delegated by ${t.fromName}] ${t.text}` };
  if(t.type==='user'&&t.images?.length)return {role:'user',content:[{type:'input_text',text:t.text},...t.images.map(image=>({type:'input_image',image_url:`data:${image.mime};base64,${readArtifact(botId,image.name).toString('base64')}`}))]};
  return { role: 'user', content: t.text };
}
async function runTurn(job: Job) {
  const bot = getBotRow(job.bot_id); if (!bot) return;
  const botId = bot.id; const ctrl = new AbortController(); aborts.set(botId, ctrl);
  const timeout = setTimeout(() => ctrl.abort('timeout'), env.jobTimeoutMs);
  const cp: Checkpoint = JSON.parse(job.checkpoint);
  const trigger: Trigger = JSON.parse(job.trigger);
  const depth = trigger.type === 'bot' ? trigger.depth : 0;
  const scheduledEmail = trigger.type === 'routine' && !!trigger.scheduled && !!routineEmailAttachment(trigger.routineId, botId, trigger.prompt);
  const ctx: ToolCtx = { botId, userId: job.user_id, depth, jobId: job.id, signal: ctrl.signal, scheduledEmail, enqueueBotMessage: (from, to, text, d, attachments) => {
    const target = getBotRow(to);
    if (!target || target.user_id !== job.user_id) throw new Error('Bot is unavailable');
    appendRow(to, 'message', { type: 'message', role: 'user', text, attachments, from: { kind: 'bot', id: from, name: bot.name } });
    enqueue(to, { type: 'bot', fromBotId: from, fromName: bot.name, text, depth: d }, job);
  } };
  db.prepare('UPDATE jobs SET attempts=attempts+1 WHERE id=?').run(job.id);
  setJobState(job.id, 'running');
  setLive(botId, { isRunning: true, activity: { kind: 'thinking', since: now() }, awaiting: null, startedAt: now() });
  try {
    if (!cp.started) db.transaction(() => { const item = triggerItem(trigger,botId); if (item) appendHistory(botId, [item]); cp.started = true; checkpoint(job.id, cp); })();
    const tools = [...functionSchemas(botId), ...(await composioTools(job.user_id)), ...(env.modelProvider === 'grok' ? [{ type: 'web_search' }, { type: 'x_search' }] : [])];
    const turnModel: TurnModelState = { notices: new Set(), failed: new Set() };
    while (true) {
      if (!safePoint(job.id, cp, ctx)) return;
      if (cp.batch) {
        if (await processBatch(job, cp, ctx)) return;
        if (!cp.batch) continue;
        const end = cp.batch.endTurn;
        delete cp.batch; checkpoint(job.id, cp);
        if (end) { setJobState(job.id, 'waiting_input'); return; }
        continue;
      }
      const remainingSteps = MAX_STEPS - (cp.steps ?? 0);
      const reportOnly = remainingSteps <= 1;
      let result: {output:any[]} | undefined;
      for (let attempt = 0; attempt < 3; attempt++) {
        try { result = await callModel(ctx, reportOnly ? [] : tools, ctrl.signal, remainingSteps, turnModel); break; }
        catch (e) {
          if (ctrl.signal.aborted || providerError(e).code !== 'unavailable' || attempt === 2) throw e;
          await new Promise(r => setTimeout(r, 250 * 2 ** attempt));
        }
      }
      const output = reportOnly ? result!.output.filter(o => o.type === 'message') : result!.output;
      const calls = output.filter(o => o.type === 'function_call');
      db.transaction(() => {
        appendHistory(botId, output); cp.steps = reportOnly ? 0 : (cp.steps ?? 0) + 1;
        if (calls.length) cp.batch = { depth, calls: calls.map(c => ({ ...c, rowSeq: appendRow(botId, 'tool-call', { type: 'tool-call', callId: c.call_id, name: c.name, label: activityFor(c.name).label, args: safeParse(c.arguments), status: 'running' }).seq })) };
        checkpoint(job.id, cp);
      })();
      if (!calls.length) {
        if (hasInstructions(job.id, cp)) continue;
        const text = output.filter(o => o.type === 'message').flatMap(o => o.content ?? []).map(c => c.text ?? '').join('\n');
        if (reportOnly) {
          if (text) db.prepare('UPDATE jobs SET result=? WHERE id=?').run(text, job.id);
          setJobState(job.id, 'waiting_input', text
            ? 'Reached the work limit. See the progress update in chat. Reply to continue.'
            : 'Reached the work limit. Reply with what to prioritize next.', 'step_limit');
          return;
        }
        db.prepare('UPDATE jobs SET result=? WHERE id=?').run(text || 'Finished without a message.', job.id);
        setJobState(job.id, 'completed'); return;
      }
    }
  } catch (e) {
    const state = jobById(job.id)?.state;
    if (state !== 'cancelled') {
      if (stopping) setJobState(job.id, 'queued');
      else if (ctrl.signal.aborted) setJobState(job.id, 'paused', 'Job timed out. Review recent actions, then resume.', 'timeout');
      else { const error = providerError(e); setJobState(job.id, 'waiting_input', error.message, error.code); appendRow(botId, 'notice', { type: 'notice', text: error.message, tone: 'warn' }); }
    }
  } finally {
    db.prepare("UPDATE rows SET body=json_set(body,'$.streaming',json('false')) WHERE bot_id=? AND json_extract(body,'$.streaming')=1").run(botId);
    clearTimeout(timeout); aborts.delete(botId);
    setLive(botId, { isRunning: false, activity: null, awaiting: null, startedAt: null }); emitBot(botId);
  }
}
function hasInstructions(id: string, cp: Checkpoint) { return !!db.prepare('SELECT 1 FROM job_instructions WHERE job_id=? AND id>?').get(id, cp.delivered ?? 0); }
function safePoint(id: string, cp: Checkpoint, ctx: ToolCtx) {
  const job = jobById(id)!;
  if (job.state === 'cancelled' || ctx.signal?.aborted) { if (ctx.signal?.aborted && job.state !== 'cancelled') throw new Error('interrupted'); return false; }
  if (job.pause_requested) { checkpoint(id, cp); setJobState(id, 'paused'); return false; }
  const changes = db.prepare('SELECT * FROM job_instructions WHERE job_id=? AND id>? ORDER BY id').all(id, cp.delivered ?? 0) as any[];
  if (changes.length) db.transaction(() => {
    // Any not-yet-executed proposal predates the new instruction; replan it safely.
    if (cp.batch) {
      for (const c of cp.batch.calls) {
        appendHistory(ctx.botId, [{ type: 'function_call_output', call_id: c.call_id, output: 'Not executed: new user instructions arrived. Reconsider this action with the new instructions.' }]);
        updateRow(ctx.botId, c.rowSeq, { ...(getRow(ctx.botId, c.rowSeq)!.body as ToolCallBody), status: 'denied', summary: 'Reconsidering with new instructions' });
        db.prepare("UPDATE approvals SET status='expired',resolved_at=? WHERE bot_id=? AND call_id=? AND status='pending'").run(now(), ctx.botId, c.call_id);
      }
      delete cp.batch;
    }
    appendHistory(ctx.botId, changes.map(c => ({ role: 'user', content: `[Additional instruction for this same job] ${c.text}` })));
    cp.delivered = changes.at(-1).id; checkpoint(id, cp);
  })();
  return true;
}
async function processBatch(job: Job, cp: Checkpoint, ctx: ToolCtx): Promise<boolean> {
  const batch = cp.batch!;
  while (batch.calls.length) {
    if (!safePoint(job.id, cp, ctx)) return true;
    if (cp.batch !== batch) return false;
    const c = batch.calls[0]; const args = safeParse(c.arguments) ?? {};
    const body = getRow(ctx.botId, c.rowSeq)!.body as ToolCallBody;
    const pol = policyFor(ctx.userId, c.name, args, ctx.botId);
    let decision = pol.decision;
    let blockedOutput = 'The user declined this action. Do not retry.';
    const approval = db.prepare('SELECT * FROM approvals WHERE bot_id=? AND call_id=? ORDER BY created_at DESC LIMIT 1').get(ctx.botId, c.call_id) as any;
    const gate = classifyTool(c.name, args);
    const gated = gate.action && gate.kind && gateOn(ctx.botId);
    const emailDelivery = c.name === 'send_email' ? routineEmailDecision(job, args.draft_id) : undefined;
    if (emailDelivery === 'block') {
      decision = 'block';
      blockedOutput = 'Automatic delivery is limited to eligible new drafts created during the approved scheduled run. This email was not sent.';
    } else if (approval) {
      if (approval.status === 'pending') { setJobState(job.id, 'waiting_approval'); return true; }
      decision = ['allowed','always'].includes(approval.status) ? 'allow' : 'block';
    } else if (gated && !userTextForJob(job, cp)) {
      // Background turn (routine, check-in, other Bot, system note): never act. Keep it as a proposal the user can approve.
      decision = 'block';
      blockedOutput = 'Blocked by the user\'s "Only act when I say so" rule: this turn was not started by the user, so no action may run. Do not retry. Describe what you propose in one short message; the user can approve it from the chat.';
      gateProposalCard(ctx, c.name, args, gate.label, gate.toolkit);
    } else if (gated && !explicitlyRequested(userTextForJob(job, cp), gate.kind!, args, gate.toolkit)) {
      // The user's message did not clearly ask for this kind of action: ask with a one-action Yes/No card.
      const id = newId('apr');
      const card = appendRow(ctx.botId, 'card', { type: 'card', card: 'approval', gate: true, approvalId: id, title: `Blocked: wants to ${gate.label}. Say or type 'do it' to allow.`, detail: describeArgs(args), tool: c.name, toolkit: gate.toolkit, args, status: 'pending' } as any);
      db.prepare('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at) VALUES (?,?,?,?,?,?,?)').run(id, ctx.botId, card.seq, c.call_id, c.name, 'pending', now());
      updateRow(ctx.botId, c.rowSeq, { ...body, status: 'awaiting-approval' });
      logGateBlock(ctx, c.name, 'vague request — asked for confirmation');
      checkpoint(job.id, cp); setJobState(job.id, 'waiting_approval'); return true;
    }
    if (!approval && !gated && emailDelivery === 'allow' && decision === 'ask' && pol.mode === 'ask_risky') decision = 'allow';
    if (!approval && decision === 'ask') {
      const id = newId('apr'); const tk = pol.toolkit ? await toolkitInfo(pol.toolkit) : undefined;
      const card = appendRow(ctx.botId, 'card', { type: 'card', card: 'approval', approvalId: id, title: `Allow ${getBotRow(ctx.botId).name} to ${pol.title}?`, detail: describeArgs(args), tool: pol.key, toolkit: pol.toolkit, toolkitName: tk?.name, args, status: 'pending' });
      db.prepare('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at) VALUES (?,?,?,?,?,?,?)').run(id, ctx.botId, card.seq, c.call_id, pol.key, 'pending', now());
      updateRow(ctx.botId, c.rowSeq, { ...body, status: 'awaiting-approval' });
      checkpoint(job.id, cp); setJobState(job.id, 'waiting_approval'); return true;
    }
    let result: ToolResult;
    const actionId = `${job.id}:${c.call_id}`;
    if (decision === 'block') result = { output: blockedOutput, summary: 'Not allowed' };
    else {
      const previous = db.prepare('SELECT * FROM job_actions WHERE id=?').get(actionId) as any;
      if (previous) {
        if (previous.status === 'done') result = JSON.parse(previous.output);
        else { setJobState(job.id, 'paused', 'Unknown action outcome. Verify externally before resuming.', 'uncertain_action'); return true; }
      } else {
        db.prepare('INSERT INTO job_actions(id,job_id,tool,arguments,status,started_at) VALUES (?,?,?,?,?,?)').run(actionId, job.id, c.name, JSON.stringify(args), 'started', now());
        setLive(ctx.botId, { activity: { kind: activityFor(c.name).kind, since: now() } });
        try { const impl = toolMap.get(c.name); const execArgs = resolveSecretRefs(ctx.userId, ctx.botId, c.name, args); result = await withComputerContext(ctx.jobId,ctx.signal,()=>impl ? impl.impl(execArgs, ctx) : runComposioTool(ctx, c.name, execArgs)); }
        catch (e: any) {
          const prefix = gate.action ? 'Tool error (do not automatically retry an external write)' : 'Tool error';
          result = { output: `${prefix}: ${String(e.message).slice(0, 500)}`, summary: 'Action failed or its outcome is unknown' };
        }
        // Saved secrets never reach the chat, the job log or the model, even if a tool echoes them.
        try { result = redactSecretValues(ctx.userId, ctx.botId, result); } catch { /* keep the turn going */ }
      }
    }
    db.transaction(() => {
      db.prepare("UPDATE job_actions SET status='done',output=?,finished_at=? WHERE id=?").run(JSON.stringify(result), now(), actionId);
      updateRow(ctx.botId, c.rowSeq, { ...body, status: decision === 'block' ? 'denied' : 'done', summary: result.summary });
      appendHistory(ctx.botId, [{ type: 'function_call_output', call_id: c.call_id, output: result.output }]);
      if (result.attachment) appendRow(ctx.botId, 'message', { type: 'message', role: 'assistant', text: '', attachments: [result.attachment] });
      batch.calls.shift(); if (result.endTurn) batch.endTurn = true;
      checkpoint(job.id, cp);
    })();
    try { logToolAction(ctx.userId, ctx.botId, c.name, decision === 'block' ? 'Not allowed' : `${result.summary ?? ''}${pol.autoApproved && !approval ? ' · ran without asking (Never ask)' : ''}`); } catch { /* audit must not break the turn */ }
    if (batch.endTurn) {
      // Do not run other proposed actions after the assistant asks a question.
      for (const rest of batch.calls) appendHistory(ctx.botId, [{ type: 'function_call_output', call_id: rest.call_id, output: 'Not executed: waiting for user input.' }]);
      batch.calls = []; checkpoint(job.id, cp); break;
    }
  }
  return false;
}
export function resolveApproval(userId: string, approvalId: string, decision: 'allow' | 'always' | 'deny') {
  if (!['allow','always','deny'].includes(decision)) throw new Error('Invalid decision');
  const a = db.prepare('SELECT a.*, b.user_id FROM approvals a JOIN bots b ON b.id=a.bot_id WHERE a.id=?').get(approvalId) as any;
  if (!a || a.user_id !== userId) throw new Error('Not found');
  if (a.status !== 'pending') return;
  const status = decision === 'deny' ? 'denied' : decision === 'always' ? 'always' : 'allowed';
  db.prepare('UPDATE approvals SET status=?,resolved_at=? WHERE id=?').run(status, now(), a.id);
  if (decision === 'always') db.prepare("INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,'always_allow')").run(userId, a.tool);
  const row = getRow(a.bot_id, a.row_seq);
  if (row?.body.type === 'card' && row.body.card === 'approval') updateRow(a.bot_id, a.row_seq, { ...row.body, status });
  if (String(a.call_id).startsWith('gate:')) {
    // A proposal from a background turn: run exactly that one action now that the user approved it.
    if (status !== 'denied' && row?.body.type === 'card') void runGateProposal(a.user_id, a.bot_id, a.row_seq, (row.body as any).tool, (row.body as any).args);
    return;
  }
  const j = activeJob(a.bot_id);
  if (j?.state === 'waiting_approval') { setJobState(j.id, 'queued'); void pump(); }
}
// ---------- model call with streaming into a message row ----------

interface TurnModelState {
  resolved?: ResolvedModel;
  effort?: ThinkingEffort;
  notices: Set<string>;
  failed: Set<string>;
}

const turnModelKey = (accountId?: string, model?: string | null) => `${accountId ?? ''}::${model ?? ''}`;

async function callModel(ctx: ToolCtx, tools: any[], signal: AbortSignal, remainingSteps: number, turnModel?: TurnModelState): Promise<{ output: any[] }> {
  const { botId, userId } = ctx;
  const bot = getBotRow(botId);
  const emitNotice = (notice?: string | null) => {
    if (!notice) return;
    if (turnModel) {
      if (turnModel.notices.has(notice)) return;
      turnModel.notices.add(notice);
    }
    appendRow(botId, 'notice', { type: 'notice', text: notice, tone: 'warn' });
  };
  // Runs inside the bot's serial queue, so compaction can't race a turn.
  const history = await maybeCompact(botId, loadHistory(botId)).catch(() => loadHistory(botId));
  // The model is only called when no approval is pending, so every orphaned call can be repaired.
  // Reuse the model that already took over earlier in this turn so multi-step tool loops do not retry a rate-limited primary model on every step.
  let resolved = turnModel?.resolved ?? resolveModelProvider(userId, bot);
  // Privacy: per-provider memory/tool-result sharing and secret/PII redaction. The stored history is untouched.
  const policy = modelPrivacy(userId, resolved.source);
  let input = filterModelInput([{ role: 'system', content: await systemPrompt(userId, botId, { includeMemory: policy.includeMemory }) }, ...pruneImages(repairHistory(history))], policy);

  if (isIncognito(userId)) markGenerationIncognito(botId, bot.generation);
  let pendingNotice: string | null = resolved.didFallback && resolved.fallbackMessage ? resolved.fallbackMessage : null;

  const savedEffort: unknown = bot.effort;
  let effort = turnModel?.effort ?? (isThinkingEffort(savedEffort) ? savedEffort : DEFAULT_THINKING_EFFORT);
  const toolRounds = remainingSteps - 1;
  const wrapUp = remainingSteps <= 1
    ? 'Work limit reached. Write a progress update now using the evidence already gathered. Include verified results, completed actions, and the next step for any unfinished work. Do not invent missing information or claim that planned actions happened.'
    : remainingSteps <= WRAP_UP_STEPS
      ? `Rounds with tools remaining: ${toolRounds}. Use the results already collected, avoid repeating lookups, and prioritize completing the verified portion of the request. Report gaps if you cannot finish everything.`
      : '';
  const startStream = (signal: AbortSignal) => {
    const [system, ...messages] = input;
    return resolved.provider.stream({
      input: [{ ...system, content: `${system.content}\n\nThinking approach: ${THINKING_GUIDANCE[effort]}${wrapUp ? `\n\n${wrapUp}` : ''}` }, ...messages],
      tools,
      effort,
      signal,
    });
  };
  let stream: AsyncIterable<any> = startStream(signal);

  let msgSeq: number | null = null;
  let text = '';
  let lastFlush = 0;
  let final: any = null;
  const attachments: MediaAttachment[] = [];
  let droppedImage = false;
  const flush = (streaming: boolean) => {
    if (pendingNotice) {
      emitNotice(pendingNotice);
      pendingNotice = null;
    }
    const b: MessageBody = { type: 'message', role: 'assistant', text, streaming };
    if (msgSeq === null) msgSeq = appendRow(botId, 'message', b).seq;
    else updateRow(botId, msgSeq, b);
    lastFlush = Date.now();
  };

  const consume = async (source: AsyncIterable<any>) => {
  for await (const ev of source) {
    switch (ev.type) {
      case 'assistant.image':
        try {
          if (!Buffer.isBuffer(ev.bytes)) throw new Error('Image is missing');
          attachments.push(saveMediaAttachment(botId, ev.filename, ev.bytes, true));
        } catch { droppedImage = true; }
        break;
      case 'planner.text':
        text = ev.text;
        if (msgSeq === null || Date.now() - lastFlush > 120) flush(true);
        break;
      case 'response.output_text.delta':
        text += ev.delta;
        if (msgSeq === null || Date.now() - lastFlush > 120) flush(true);
        break;
      case 'response.output_item.added':
        if (ev.item?.type === 'web_search_call') setLive(botId, { activity: { kind: 'searching_web', since: now() } });
        if (ev.item?.type === 'x_search_call') setLive(botId, { activity: { kind: 'searching_web', detail: 'X', since: now() } });
        if (ev.item?.type === 'message') setLive(botId, { activity: { kind: 'working', since: now() } });
        break;
      case 'response.output_item.done':
        if (ev.item?.type === 'message' && msgSeq !== null) {
          // finalize this message; a later message in the same response gets its own row
          const citations = (ev.item.content ?? []).flatMap((c: any) => (c.annotations ?? []).filter((a: any) => a.url).map((a: any) => ({ url: a.url, title: a.title })));
          updateRow(botId, msgSeq, { type: 'message', role: 'assistant', text, streaming: false, citations: citations.length ? citations : undefined });
          db.prepare('UPDATE bots SET unread = unread + 1 WHERE id=?').run(botId);
          msgSeq = null;
          text = '';
        }
        break;
      case 'response.completed':
      case 'response.incomplete':
        final = ev.response;
        break;
      case 'response.failed':
      case 'error':
        throw new Error(ev.response?.error?.message ?? ev.message ?? 'model error');
    }
  }
  };

  try {
    await consume(stream);
  } catch (error) {
    pendingNotice = null;
    turnModel?.failed.add(turnModelKey(resolved.accountId, resolved.model));
    const configured = db.prepare('SELECT account_id, model, effort FROM bot_model_fallbacks WHERE bot_id=? ORDER BY priority').all(botId) as { account_id: string; model: string; effort: unknown }[];
    // Only the owner's configured backup accounts may take over after a sign-in failure.
    const fallback = isFallbackableError(error, configured.length > 0);
    if (configured.length && fallback.ok && !text && msgSeq === null && !signal.aborted) {
      let failure = error;
      let recovered = false;
      const initialLabel = [resolved.accountLabel || resolved.source, resolved.model].filter(Boolean).join(' · ');
      const initialKind = fallback.kind;
      for (const next of configured) {
        if ((next.account_id === resolved.accountId && next.model === resolved.model) || turnModel?.failed.has(turnModelKey(next.account_id, next.model))) continue;
        const row = accountRow(userId, next.account_id);
        assertProjectProvider(userId, botId, row.provider);
        if (row.state === 'disconnected') continue;
        const notice = fallbackNotice(initialLabel, candidateLabel({ accountLabel: row.label, displayName: next.model, model: next.model }), initialKind);
        const provider = row.kind === 'chatgpt' ? new CodexProvider(next.model, accountClient(row)) : accountKeyProvider(row, next.model);
        resolved = { provider, source: row.kind, model: next.model, accountId: row.id, accountLabel: row.label, didFallback: true };
        effort = isThinkingEffort(next.effort) ? next.effort : effort;
        const fallbackPolicy = modelPrivacy(userId, resolved.source);
        input = filterModelInput([{ role: 'system', content: await systemPrompt(userId, botId, { includeMemory: fallbackPolicy.includeMemory }) }, ...pruneImages(repairHistory(history))], fallbackPolicy);
        pendingNotice = notice;
        try {
          await consume(startStream(signal));
          recovered = true;
          break;
        } catch (again) {
          pendingNotice = null;
          turnModel?.failed.add(turnModelKey(next.account_id, next.model));
          if (signal.aborted || text || msgSeq !== null || !isFallbackableError(again, true).ok) throw again;
          failure = again;
        }
      }
      if (!recovered) throw failure;
    } else if (configured.length) {
      throw error;
    } else if (fallback.ok && !text) {
      const family = resolved.accountId ? accountFamily(accountRow(userId, resolved.accountId)) : resolved.source;
      const currentLabel = resolved.accountLabel && resolved.model
        ? `${resolved.accountLabel} · ${resolved.model}`
        : (resolved.model || resolved.accountLabel || resolved.source || 'the current model');
      const next = nextRankedModel(userId, { family, model: resolved.model || '', accountId: resolved.accountId }, { task: isModelTaskId(bot.llm_task) ? bot.llm_task : (resolved.task || '') });
      if (next && (next.accountId !== resolved.accountId || next.model !== resolved.model)) {
        try {
          const row = accountRow(userId, next.accountId);
          assertProjectProvider(userId, botId, row.provider);
          const provider = row.kind === 'chatgpt' ? new CodexProvider(next.model, accountClient(row)) : accountKeyProvider(row, next.model);
          const notice = fallbackNotice(currentLabel, candidateLabel(next), fallback.kind);
          pendingNotice = notice;
          resolved = { provider, source: row.kind, model: next.model, didFallback: true, fallbackMessage: notice, accountId: next.accountId, accountLabel: next.accountLabel, accountIdentity: row.identity || null, task: resolved.task };
          const fallbackPolicy = modelPrivacy(userId, resolved.source);
          input = filterModelInput([{role:'system',content:await systemPrompt(userId,botId,{includeMemory:fallbackPolicy.includeMemory})},...pruneImages(repairHistory(history))],fallbackPolicy);
          stream = startStream(signal);
          await consume(stream);
        } catch (again) {
          pendingNotice = null;
          if (!resolved.accountId && resolved.source !== 'chatgpt') throw again;
          // fall through to the previous ChatGPT fallback when no ranked model could run
          throw error;
        }
      } else if (!resolved.accountId && resolved.source !== 'chatgpt' && !resolved.didFallback) {
        assertProjectProvider(userId,botId,'chatgpt');
        const reason = error instanceof Error ? error.message : 'The selected AI provider failed.';
        pendingNotice = `${reason} This reply uses ChatGPT instead.`;
        resolved = { provider: modelProvider(), source: 'chatgpt', model: null, didFallback: true, fallbackMessage: reason };
        const fallbackPolicy = modelPrivacy(userId,'chatgpt');
        input = filterModelInput([{role:'system',content:await systemPrompt(userId,botId,{includeMemory:fallbackPolicy.includeMemory})},...pruneImages(repairHistory(history))],fallbackPolicy);
        stream = startStream(signal);
        await consume(stream);
      } else {
        throw error;
      }
    } else if (!resolved.accountId && resolved.source !== 'chatgpt' && !text && !resolved.didFallback) {
      assertProjectProvider(userId,botId,'chatgpt');
      const reason = error instanceof Error ? error.message : 'The selected AI provider failed.';
      pendingNotice = `${reason} This reply uses ChatGPT instead.`;
      resolved = { provider: modelProvider(), source: 'chatgpt', model: null, didFallback: true, fallbackMessage: reason };
      const fallbackPolicy = modelPrivacy(userId,'chatgpt');
      input = filterModelInput([{role:'system',content:await systemPrompt(userId,botId,{includeMemory:fallbackPolicy.includeMemory})},...pruneImages(repairHistory(history))],fallbackPolicy);
      stream = startStream(signal);
      await consume(stream);
    } else {
      throw error;
    }
  }

  if (pendingNotice) {
    emitNotice(pendingNotice);
    pendingNotice = null;
  }
  if (msgSeq !== null) flush(false);
  else if (final?.output && !text) {
    const reply = final.output.filter((i: any) => i.type === 'message').flatMap((i: any) => i.content ?? []).map((c: any) => c.text ?? '').join('');
    if (reply && ![...listRows(botId, { limit: 3 })].some(r => r.body.type === 'message' && r.body.role === 'assistant' && r.body.text === reply)) appendRow(botId, 'message', { type: 'message', role: 'assistant', text: reply, streaming: false });
  }
  if (!final) throw new Error('model stream ended without a response');
  if (attachments.length) {
    appendRow(botId, 'message', { type: 'message', role: 'assistant', text: '', attachments });
    const reference = `Image attachments delivered: ${attachments.map(a => a.name).join(', ')}. Use open_reference_image to reuse them.`;
    final.output.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reference }] });
  }
  if (droppedImage) emitNotice('An image result could not be attached. Try generating it again.');
  if (turnModel) {
    turnModel.resolved = { ...resolved, didFallback: false, fallbackMessage: undefined };
    turnModel.effort = effort;
  }
  if (final.usage?.input_tokens) noteUsage(botId, final.usage.input_tokens, history.length);
  if (final.usage && ctx.jobId) db.prepare('INSERT INTO provider_usage(user_id,job_id,provider,input_tokens,output_tokens,created_at) VALUES (?,?,?,?,?,?)').run(userId, ctx.jobId, resolved.provider.name, final.usage.input_tokens ?? null, final.usage.output_tokens ?? null, now());
  if (effectiveMemoryBackend(botId, bot.generation) === 'honcho') {
    void syncConversationMessagesToHoncho(botId, bot.generation).catch(() => {});
  }
  return { output: final.output ?? [] };
}

// ---------- misc ----------

function safeParse(s: string) {
  try { return JSON.parse(s); } catch { return undefined; }
}

function describeArgs(args: any): string {
  if (!args || typeof args !== 'object') return '';
  const inner = Array.isArray(args.tools) ? args.tools.map((t: any) => t.arguments ?? t.args ?? t) : [args];
  const flat = inner.map((a: any) => Object.entries(a ?? {}).filter(([, v]) => typeof v !== 'object' || v === null).slice(0, 6).map(([k, v]) => `${k}: ${String(v).slice(0, 160)}`).join('\n'));
  return flat.join('\n\n').slice(0, 1200);
}

// ---------- "Only act when I say so" helpers ----------

/** The user's own words that started (or were added to) this job. Empty for background turns. */
export function userTextForJob(job: Pick<Job, 'id' | 'trigger'>, cp: Checkpoint): string {
  let t: Trigger;
  try { t = JSON.parse(job.trigger); } catch { return ''; }
  const parts: string[] = [];
  if (t.type === 'user') {
    // "[Answer to "<bot question>"] <answer>": the question only counts when the answer is a clear yes.
    const m = /^\[Answer to "([\s\S]*)"\]\s*([\s\S]*)$/.exec(t.text);
    parts.push(m ? (isConfirmation(m[2]) ? `${m[1]} ${m[2]}` : m[2]) : t.text);
  }
  if (t.type === 'system' && t.userText) parts.push(t.userText);
  const extra = db.prepare("SELECT text FROM job_instructions WHERE job_id=? AND id<=? AND source='user' ORDER BY id").all(job.id, cp.delivered ?? 0) as { text: string }[];
  parts.push(...extra.map((r) => r.text));
  return parts.join('\n').trim();
}

export function pendingGateApproval(botId: string): { id: string } | undefined {
  const rows = db.prepare("SELECT id,row_seq FROM approvals WHERE bot_id=? AND status='pending' ORDER BY created_at DESC LIMIT 5").all(botId) as { id: string; row_seq: number }[];
  return rows.find((r) => (getRow(botId, r.row_seq)?.body as any)?.gate === true);
}

function logGateBlock(ctx: ToolCtx, tool: string, why: string) {
  console.log('[gate] blocked', { bot: ctx.botId.slice(0, 8), tool, why });
  try { logToolAction(ctx.userId, ctx.botId, tool, `Blocked by "Only act when I say so" (${why})`); } catch { /* audit must not break the turn */ }
}

function gateProposalCard(ctx: ToolCtx, tool: string, args: any, label: string, toolkit?: string) {
  const id = newId('apr');
  const card = appendRow(ctx.botId, 'card', { type: 'card', card: 'approval', gate: true, background: true, approvalId: id, title: `Blocked: wants to ${label}. Say or type 'do it' to allow.`, detail: describeArgs(args), tool, toolkit, args, status: 'pending' } as any);
  db.prepare('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at) VALUES (?,?,?,?,?,?,?)').run(id, ctx.botId, card.seq, `gate:${id}`, tool, 'pending', now());
  logGateBlock(ctx, tool, 'background turn');
}

/** Run one approved background proposal outside any job and report the outcome in the chat and to the Bot. */
export async function runGateProposal(userId: string, botId: string, rowSeq: number, tool: string, args: any): Promise<void> {
  const bot = getBotRow(botId); if (!bot) return;
  const ctx: ToolCtx = { botId, userId, depth: 0, enqueueBotMessage: (from, to, text, d, attachments) => {
    const target = getBotRow(to);
    if (!target || target.user_id !== userId) throw new Error('Bot is unavailable');
    appendRow(to, 'message', { type: 'message', role: 'user', text, attachments, from: { kind: 'bot', id: from, name: bot.name } });
    enqueue(to, { type: 'bot', fromBotId: from, fromName: bot.name, text, depth: d });
  } };
  let result: ToolResult;
  try {
    const impl = toolMap.get(tool);
    const execArgs = resolveSecretRefs(userId, botId, tool, args ?? {});
    result = await withComputerContext(undefined, undefined, () => impl ? impl.impl(execArgs, ctx) : runComposioTool(ctx, tool, execArgs));
    result = redactSecretValues(userId, botId, result);
  } catch (e: any) { result = { output: `Tool error: ${String(e?.message ?? e).slice(0, 300)}`, summary: 'Action failed' }; }
  if (result.attachment) appendRow(botId, 'message', { type: 'message', role: 'assistant', text: '', attachments: [result.attachment] });
  const summary = result.summary || 'Done';
  appendRow(botId, 'notice', { type: 'notice', tone: 'info', text: `Approved and ran: ${activityFor(tool).label.toLowerCase()} — ${summary}` });
  appendHistory(botId, [{ role: 'user', content: `[The user approved your blocked proposal "${tool}" and it ran. Result: ${typeof result.output === 'string' ? result.output.slice(0, 2000) : 'done'}]` }]);
  try { logToolAction(userId, botId, tool, `${summary} · approved from a blocked proposal`); } catch { /* ignore */ }
  void rowSeq;
}
