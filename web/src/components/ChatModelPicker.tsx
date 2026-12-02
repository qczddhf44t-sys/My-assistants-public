import { assistantRequest } from './AssistantWorkspace';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { Bot } from '@shared/types';
import { api } from '../lib/api';
import { configApi, type AiAccount, type LlmStatus } from '../lib/configApi';
import {
  chatModelLine, compactModelLabel, needsReconnect, pickerProviders, pickerSelection, reconnectNote, usageFor, usageRefreshTooltip, usageTone, usageTooltip,
  type AccountUsageLike, type PickerProvider, type UsageReportLike,
} from '../lib/chatModels';
import { formatTag, MODEL_TASKS, tagsForAccount, tagsForModel, taskLabel, type ModelTag, type RankingsPayload } from '../lib/modelRankings';
import { useStore } from '../store';
import { useConfigUI } from '../configStore';
import { Menu } from './Menu';

/** Small donut showing how much usage is left (green → amber → red), or "—" when the provider doesn't say. */
function BestForTags({ tags }: { tags: ModelTag[] }) {
  if (!tags.length) return null;
  return (
    <span className="model-picker__best">
      {tags.slice(0, 3).map((tag) => (
        <span key={tag.short} className={`model-picker__best-tag${tag.rank === 1 ? ' is-top' : ''}`}>{formatTag(tag)}</span>
      ))}
    </span>
  );
}

export function UsageRing({ usage }: { usage: AccountUsageLike | null | undefined }) {
  const pct = usage?.remainingPercent ?? null;
  const tone = usage ? usageTone(pct) : 'unknown';
  const r = 13; const c = 2 * Math.PI * r;
  const label = !usage ? 'Usage loading' : pct == null ? 'Remaining usage unknown' : `${pct}% usage left${usage.estimated ? ' (estimated)' : ''}`;
  const tip = usageTooltip(usage);
  return (
    <span className={`usage-ring is-${tone} has-usage-tip`} title={tip} data-tooltip={tip} aria-label={label} role="img">
      <svg viewBox="0 0 32 32" width="32" height="32" aria-hidden="true">
        <circle className="usage-ring__track" cx="16" cy="16" r={r} />
        {pct != null && <circle className="usage-ring__fill" cx="16" cy="16" r={r} strokeDasharray={`${(pct / 100) * c} ${c}`} transform="rotate(-90 16 16)" />}
      </svg>
      <span className="usage-ring__text">{!usage ? '…' : pct == null ? '—' : `${pct}%`}</span>
      {usage?.estimated && <span className="usage-ring__est">est.</span>}
    </span>
  );
}

/** The model line under the chat name. Level 1: provider connections + usage left. Level 2: that connection's models. */
/** Red pill shown instead of the usage ring when a connection can't sign in. */
function ReconnectPill({ note }: { note: string }) {
  return <span className="reconnect-pill" title={note} aria-label={`Needs reconnecting: ${note}`}>Reconnect</span>;
}

export function ChatModelPicker({ bot, onNote, compact = false }: { bot: Bot; onNote: (text: string) => void; compact?: boolean }) {
  const [open, setOpen] = useState(false);
  const [level, setLevel] = useState<string | null>(null);
  const [status, setStatus] = useState<LlmStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [accounts, setAccounts] = useState<AiAccount[] | null>(null);
  const [usage, setUsage] = useState<UsageReportLike | null>(null);
  const [refreshingUsage, setRefreshingUsage] = useState(false);
  const [confirmResetKey, setConfirmResetKey] = useState<string | null>(null);
  const [rankings, setRankings] = useState<RankingsPayload | null>(null);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) {
      setConfirmResetKey(null);
      return;
    }
    let alive = true;
    assistantRequest('/ai-accounts').then((s) => { if (alive) setAccounts(s.accounts); }).catch(() => { if (alive) setAccounts([]); });
    configApi.llmStatus().then((s) => { if (alive) setStatus(s); }).catch(() => {});
    assistantRequest('/llm/usage').then((u) => { if (alive) setUsage(u); }).catch(() => {});
    configApi.modelRankings().then((r) => { if (alive) setRankings(r); }).catch(() => {});
    return () => { alive = false; };
  }, [open]);

  const refreshUsage = async (targetAccountId?: string) => {
    if (refreshingUsage) return;
    setRefreshingUsage(true);
    try {
      const result = await configApi.refreshAiAccounts(targetAccountId);
      setUsage(result.usage);
      setAccounts(result.accounts);
      if (result.failedAccounts.length) {
        onNote(`Could not refresh models for ${result.failedAccounts.join(', ')}. Try again in a moment.`);
      } else if (targetAccountId && result.usage.accounts?.[targetAccountId]) {
        const acctUsage = result.usage.accounts[targetAccountId];
        const rc = acctUsage.resetCredits;
        const rcNote = rc ? ` · ${rc.availableCount} usage refresh${rc.availableCount === 1 ? '' : 'es'} available` : '';
        onNote(`Models and usage refreshed${acctUsage.remainingPercent != null ? `: ${acctUsage.remainingPercent}% left` : ''}${rcNote}`);
      }
      configApi.modelRankings().then(setRankings).catch(() => {});
    } catch (e) {
      onNote((e as Error).message);
    } finally {
      setRefreshingUsage(false);
    }
  };

  const consumeUsageRefresh = async (p: PickerProvider) => {
    if (refreshingUsage) return;
    setRefreshingUsage(true);
    setConfirmResetKey(null);
    try {
      const res = await assistantRequest('/llm/usage/reset', 'POST', { accountId: p.accountId || undefined });
      if (res?.usage) setUsage(res.usage);
      if (res?.message) onNote(res.message);
    } catch (e) {
      onNote((e as Error).message);
    } finally {
      setRefreshingUsage(false);
    }
  };

  // Move focus into the list whenever it opens or changes level (keyboard and screen-reader friendly).
  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => {
      const items = list.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"],[role="menuitemradio"]');
      const checked = list.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]');
      (checked ?? items?.[0])?.focus();
    }, 0);
    return () => clearTimeout(t);
  }, [open, level, accounts]);

  if (bot.kind === 'room') return null;
  const r = bot.resolvedLlm;
  const inherited = r ? r.inherited : !bot.llmProvider && !bot.llmAccountId && !bot.llmTask;
  const fullLabel = chatModelLine(r);
  const label = compact ? compactModelLabel(r) : fullLabel;
  const providers = pickerProviders(accounts ?? [], status, inherited ? undefined : { provider: bot.llmProvider, model: bot.llmModel, accountId: bot.llmAccountId });
  const selected = inherited ? null : pickerSelection(bot, providers);
  const active = providers.find((p) => p.key === level) ?? null;
  const close = () => { setOpen(false); setLevel(null); };

  const choose = async (provider: string, model: string, text: string, accountId = '', task = '') => {
    if (busy) return;
    close();
    setBusy(true);
    try {
      const { bot: next } = await api.setChatModel(bot.id, provider, model, accountId, task);
      useStore.setState((s) => ({ bots: s.bots.map((b) => (b.id === next.id ? next : b)) }));
      onNote(task ? `This chat will pick the best available model for ${text}` : `This chat now uses ${text}`);
    } catch (e) { onNote((e as Error).message); }
    finally { setBusy(false); }
  };

  const subtitle = (p: PickerProvider) => {
    const id = selected?.key === p.key ? selected.model || p.defaultModel : p.defaultModel;
    const m = p.models.find((x) => x.id === id) ?? p.models.find((x) => x.isDefault) ?? p.models[0];
    const model = m ? m.name : 'Account default';
    return p.entitlement ? `${model} · ${p.entitlement}` : model;
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const items = [...(list.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"],[role="menuitemradio"]') ?? [])];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next = e.key === 'ArrowDown' ? (i + 1) % items.length : (i - 1 + items.length) % items.length;
      items[next]?.focus();
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault(); items[e.key === 'Home' ? 0 : items.length - 1]?.focus();
    } else if ((e.key === 'ArrowLeft' || e.key === 'Backspace') && active) {
      e.preventDefault(); setLevel(null);
    } else if (e.key === 'ArrowRight' && !active) {
      const key = (document.activeElement as HTMLElement | null)?.dataset.provider;
      if (key) { e.preventDefault(); setLevel(key); }
    }
  };

  return (
    <span className="chat__model-anchor">
      <button
        type="button"
        className={`chat__model chat__model-btn is-pinned${compact ? ' is-compact' : ''}`}
        onClick={() => (open ? close() : setOpen(true))}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={busy}
        aria-label={`Model: ${fullLabel}. Change model`}
        title={`${fullLabel} — Click to choose a model for this chat.`}
      >
        <span className="chat__model-text">{label}</span>
        <span aria-hidden="true" className="chat__model-caret">▾</span>
      </button>
      {open && (
        <Menu key={level ?? 'providers'} align="center" onClose={close} items={[]}>
          <div className="model-picker" ref={list} onKeyDown={onKeyDown}>
            {level === 'auto' ? (
              <>
                <button type="button" role="menuitem" className="model-picker__back" onClick={() => setLevel(null)} aria-label="Back to providers">
                  <span aria-hidden="true">‹</span>
                  <span className="model-picker__name">Pick for me</span>
                </button>
                {MODEL_TASKS.map((t) => {
                  const pick = rankings?.tasks.find((x) => x.id === t.id)?.ranks.find((r) => r.usable);
                  const isSel = bot.llmTask === t.id;
                  return (
                    <button key={t.id} type="button" role="menuitemradio" aria-checked={isSel} className={`model-picker__row${isSel ? ' is-selected' : ''}`}
                      onClick={() => { if (isSel) close(); else void choose('auto', t.id, t.label, '', t.id); }}>
                      <span className="model-picker__check" aria-hidden="true">{isSel ? '✓' : ''}</span>
                      <span className="model-picker__main">
                        <span className="model-picker__name">{t.label}</span>
                        <span className="model-picker__sub">{pick ? `Uses ${pick.accountLabel ? `${pick.accountLabel} · ` : ''}${pick.displayName}` : 'No available model right now'}</span>
                      </span>
                    </button>
                  );
                })}
              </>
            ) : !active ? (
              <>
                <div className="menu__header model-picker__header">
                  <span>Model for this chat{accounts && status ? '' : ' (loading…)'}</span>
                  <button
                    type="button"
                    className="model-picker__refresh-all"
                    disabled={refreshingUsage}
                    title="Check all connected accounts for new models and update their usage"
                    aria-label="Refresh models and usage for all accounts"
                    onClick={(e) => { e.stopPropagation(); void refreshUsage(); }}
                  >
                    {refreshingUsage ? '↻ Refreshing…' : '↻ Refresh models & usage'}
                  </button>
                </div>
                <button type="button" role="menuitem" aria-haspopup="menu" data-provider="auto" aria-current={bot.llmTask ? true : undefined}
                  className={`model-picker__row${bot.llmTask ? ' is-selected' : ''}`} onClick={() => setLevel('auto')}>
                  <span className="model-picker__check" aria-hidden="true">{bot.llmTask ? '✓' : ''}</span>
                  <span className="model-picker__main">
                    <span className="model-picker__name">Pick for me</span>
                    <span className="model-picker__sub">{bot.llmTask ? `Auto · ${taskLabel(bot.llmTask)}` : 'Choose a task and use the top available model'}</span>
                  </span>
                  <span className="model-picker__chevron" aria-hidden="true">›</span>
                </button>
                {providers.map((p) => {
                  const isSel = selected?.key === p.key;
                  const u = usage ? usageFor(p, usage) : undefined;
                  const broken = needsReconnect(p, u);
                  const refreshCount = u?.resetCredits?.availableCount;
                  const tip = broken ? reconnectNote(p, u) : usageRefreshTooltip(u);
                  return (
                    <button key={p.key} type="button" role="menuitem" aria-haspopup="menu" data-provider={p.key} aria-current={isSel || undefined}
                      title={tip}
                      className={`model-picker__row${isSel ? ' is-selected' : ''}${broken ? ' is-broken' : ''}`} onClick={() => setLevel(p.key)}>
                      <span className="model-picker__check" aria-hidden="true">{isSel ? '✓' : ''}</span>
                      <span className="model-picker__main">
                        <span className="model-picker__name">{p.name} <span className="model-picker__dot">·</span> {p.account}{p.paid ? <span className="model-picker__tag is-paid">paid</span> : null}</span>
                        <span className="model-picker__sub">{broken ? `Disconnected · ${subtitle(p)}` : subtitle(p)}</span>
                        <BestForTags tags={tagsForAccount(rankings, p.family || p.provider, p.models, p.accountId)} />
                      </span>
                      {broken ? <ReconnectPill note={reconnectNote(p, u)} /> : (
                        <span className="model-picker__usage-group">
                          <span
                            role="button"
                            tabIndex={-1}
                            className={`model-picker__refresh-pill has-usage-tip${refreshCount ? ' has-credits' : ''}`}
                            title={usageRefreshTooltip(u)}
                            data-tooltip={usageRefreshTooltip(u)}
                            aria-label={`Refresh models and usage for ${p.name} ${p.account}${refreshCount != null ? ` (${refreshCount} usage refreshes available)` : ''}`}
                            onClick={(e) => { e.stopPropagation(); void refreshUsage(p.accountId); }}
                          >
                            ↻{refreshCount != null ? ` ${refreshCount}` : ''}
                          </span>
                          <UsageRing usage={u} />
                        </span>
                      )}
                      <span className="model-picker__chevron" aria-hidden="true">›</span>
                    </button>
                  );
                })}
                {accounts && !providers.length && <div className="model-picker__empty">Connect an AI account in Settings → AI models.</div>}
              </>
            ) : (
              <>
                <button type="button" role="menuitem" className="model-picker__back" onClick={() => { setLevel(null); setConfirmResetKey(null); }} aria-label="Back to providers">
                  <span aria-hidden="true">‹</span>
                  <span className="model-picker__name">{active.name} · {active.account}</span>
                  {needsReconnect(active, usage ? usageFor(active, usage) : undefined) ? <ReconnectPill note={reconnectNote(active, usage ? usageFor(active, usage) : undefined)} /> : <UsageRing usage={usage ? usageFor(active, usage) : undefined} />}
                </button>
                {needsReconnect(active, usage ? usageFor(active, usage) : undefined) ? (
                  <>
                    <div className="model-picker__usage is-error">{reconnectNote(active, usage ? usageFor(active, usage) : undefined)}</div>
                    <button type="button" role="menuitem" className="model-picker__row model-picker__reconnect" onClick={() => { close(); useConfigUI.getState().openAppSettings('models'); }}>
                      <span className="model-picker__check" aria-hidden="true">↻</span>
                      <span className="model-picker__main"><span className="model-picker__name">Reconnect in Settings → AI models</span></span>
                    </button>
                  </>
                ) : (() => {
                  const activeUsage = usage ? usageFor(active, usage) : undefined;
                  const resetCount = activeUsage?.resetCredits?.availableCount ?? 0;
                  const confirming = confirmResetKey === active.key;
                  return (
                    <div className="model-picker__usage-box">
                      {usage && <div className="model-picker__usage" title={usageRefreshTooltip(activeUsage)}>{usageTooltip(activeUsage)}</div>}
                      <div className="model-picker__usage-actions">
                        <button
                          type="button"
                          className="model-picker__action-btn has-usage-tip"
                          disabled={refreshingUsage}
                          title={usageRefreshTooltip(activeUsage)}
                          data-tooltip={usageRefreshTooltip(activeUsage)}
                          onClick={(e) => { e.stopPropagation(); void refreshUsage(active.accountId); }}
                        >
                          {refreshingUsage ? '↻ Refreshing…' : '↻ Refresh models & usage'}
                        </button>
                        {resetCount > 0 && (
                          confirming ? (
                            <button
                              type="button"
                              className="model-picker__action-btn is-confirm has-usage-tip"
                              disabled={refreshingUsage}
                              title={usageRefreshTooltip(activeUsage)}
                              data-tooltip={usageRefreshTooltip(activeUsage)}
                              onClick={(e) => { e.stopPropagation(); void consumeUsageRefresh(active); }}
                            >
                              Confirm reset ({resetCount} left)
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="model-picker__action-btn is-credit has-usage-tip"
                              disabled={refreshingUsage}
                              title={usageRefreshTooltip(activeUsage)}
                              data-tooltip={usageRefreshTooltip(activeUsage)}
                              onClick={(e) => { e.stopPropagation(); setConfirmResetKey(active.key); }}
                            >
                              Use usage refresh ({resetCount} left)
                            </button>
                          )
                        )}
                      </div>
                    </div>
                  );
                })()}
                {active.models.map((m) => {
                  const isSel = selected?.key === active.key && (selected.model || active.defaultModel) === m.id;
                  const locked = m.available === false;
                  const activeUsage = usage ? usageFor(active, usage) : undefined;
                  return (
                    <button key={m.id || 'default'} type="button" role="menuitemradio" aria-checked={isSel} aria-disabled={locked} disabled={locked}
                      title={locked ? (m.hint || 'Not on your plan') : usageRefreshTooltip(activeUsage)}
                      className={`model-picker__row${isSel ? ' is-selected' : ''}${locked ? ' is-unavailable' : ''}`}
                      onClick={() => { if (locked) return; if (isSel) close(); else void choose(active.kind, m.id, `${active.name} · ${m.name}`, active.accountId); }}>
                      <span className="model-picker__check" aria-hidden="true">{isSel ? '✓' : ''}</span>
                      <span className="model-picker__main">
                        <span className="model-picker__name">{m.name}{m.isDefault ? <span className="model-picker__tag">default</span> : null}</span>
                        {locked ? <span className="model-picker__hint">{m.hint || 'Not on your plan'}</span> : <BestForTags tags={tagsForModel(rankings, active.family || active.provider, m.id, active.accountId)} />}
                      </span>
                    </button>
                  );
                })}
              </>
            )}
          </div>
        </Menu>
      )}
    </span>
  );
}
