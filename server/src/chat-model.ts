import { accountRow, accountModels } from './providers/accounts.js';
// Per-chat AI model override. Each chat (a Bot's conversation) can pin its own model;
// an empty provider means "inherit the global default from Settings → AI models".
import { db, now } from './db.js';
import { getLlmConnector, isLlmProviderId, llmProviderLabel, type LlmProviderId } from './providers/llm-connect.js';
import { isGeminiFreeTierModel, normalizeGeminiModelId } from './providers/llm-models.js';
import { getPrivacySettings } from './privacy-settings.js';
import { chatgptModelAllowed } from './providers/codex-models.js';
import { isModelTaskId } from './providers/model-rankings.js';

export class ChatModelError extends Error {
  constructor(public status: 400 | 409, message: string) { super(message); }
}

export interface ChatModelChoice { provider: '' | LlmProviderId | 'auto'; model: string; task?: string }

/**
 * Validate a per-chat model choice against what this user can actually use.
 * - '' / null / 'default' clears the override (inherit the global default).
 * - ChatGPT is always allowed (free, the user's own account). A specific GPT model must be one Codex lists for it.
 * - Gemini, custom and Claude must be connected in Settings → AI models.
 * - Gemini is limited to free-tier Flash / Flash-Lite models.
 * - Claude is paid: only allowed when it is connected AND "Show paid providers" is on.
 */
export function validateChatModel(userId: string, providerRaw: unknown, modelRaw: unknown): ChatModelChoice {
  const provider = String(providerRaw ?? '').trim().toLowerCase();
  const model = String(modelRaw ?? '').trim().slice(0, 120);
  if (!provider || provider === 'default') return { provider: '', model: '' };
  if (!isLlmProviderId(provider)) throw new ChatModelError(400, 'Choose Default, ChatGPT, Gemini, your custom model, or Claude.');
  if (provider === 'chatgpt') {
    if (!model) return { provider, model: '' };
    if (!chatgptModelAllowed(model)) throw new ChatModelError(400, 'Choose a GPT model listed for your ChatGPT account.');
    return { provider, model };
  }
  if (provider === 'antigravity') {
    return { provider, model };
  }
  const connector = getLlmConnector(userId, provider);
  if (!connector) throw new ChatModelError(409, `Connect ${llmProviderLabel(provider)} in Settings → AI models first.`);
  if (provider === 'claude' && !getPrivacySettings(userId).showPaidProviders) {
    throw new ChatModelError(409, 'Claude is paid and usage-billed. Turn on “Show paid providers” before choosing it for a chat.');
  }
  if (!model) return { provider, model: '' };
  const known = connector.models.map((m) => (provider === 'gemini' ? normalizeGeminiModelId(m.id) : m.id));
  if (provider === 'gemini') {
    const id = normalizeGeminiModelId(model);
    if (!isGeminiFreeTierModel(id)) throw new ChatModelError(400, 'Only free-tier Gemini Flash and Flash-Lite models can be used.');
    if (known.length && !known.includes(id)) throw new ChatModelError(400, 'Choose a Gemini model from the list for your key.');
    return { provider, model: id };
  }
  if (provider === 'custom') {
    if (model !== connector.model && !known.includes(model)) throw new ChatModelError(400, 'Choose the model saved for your custom key.');
    return { provider, model };
  }
  if (known.length && !known.includes(model)) throw new ChatModelError(400, 'Choose a Claude model from the list for your key.');
  return { provider, model };
}

/** Store (or clear) a chat's model override. Returns the stored choice. */
export function setChatModel(userId: string, botId: string, providerRaw: unknown, modelRaw: unknown, accountIdRaw?: unknown, taskRaw?: unknown): ChatModelChoice {
  const task = String(taskRaw ?? (String(providerRaw ?? '').trim().toLowerCase() === 'auto' ? modelRaw : '') ?? '').trim();
  if (task) {
    if (!isModelTaskId(task)) throw new ChatModelError(400, 'Choose a task: Coding, Tools, Chat, Writing or Long docs.');
    db.prepare("UPDATE bots SET llm_task=?, llm_account_id='', llm_provider='', llm_model='', updated_at=? WHERE id=? AND user_id=?").run(task, now(), botId, userId);
    return { provider: 'auto', model: task, task };
  }
  const accountId = String(accountIdRaw ?? '');
  if (accountId) {
    const account = accountRow(userId,accountId);
    const model = String(modelRaw || account.model);
    if (model && !accountModels(account).some(m=>m.id===model)) throw new ChatModelError(400,'Choose a model from this account.');
    db.prepare("UPDATE bots SET llm_task='', llm_account_id=?,llm_provider=?,llm_model=?,updated_at=? WHERE id=? AND user_id=?").run(accountId,account.kind,model,now(),botId,userId);
    return {provider:account.kind,model};
  }
  const choice = validateChatModel(userId, providerRaw, modelRaw);
  db.prepare("UPDATE bots SET llm_task='', llm_account_id='', llm_provider=?, llm_model=?, updated_at=? WHERE id=? AND user_id=?").run(choice.provider, choice.model, now(), botId, userId);
  return choice;
}
