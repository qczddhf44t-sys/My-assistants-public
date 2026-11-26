import { useState } from 'react';
import type { Bot, MemoryBackend } from '@shared/types';
import { api } from '../lib/api';
import {
  agentMemoryBackendOf,
  convoMemoryBackendOf,
  MEMORY_BACKEND_HINT,
  MEMORY_BACKEND_LABEL,
  MEMORY_BACKEND_OPTIONS,
  oppositeMemoryBackend,
} from '../lib/memoryBackends';
import { useStore } from '../store';
import { Menu } from './Menu';

function applyBotUpdate(next: Bot) {
  useStore.setState((s) => ({
    bots: s.bots.map((b) => (b.id === next.id ? next : b)),
  }));
}

export function ChatMemorySwitch({ bot, onNote }: { bot: Bot; onNote?: (text: string) => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const agentBackend = agentMemoryBackendOf(bot);
  const convoBackend = convoMemoryBackendOf(bot);
  const inherited = bot.conversationMemoryInherited ?? (convoBackend === agentBackend);

  const change = async (backend: MemoryBackend | 'inherit', scope: 'agent' | 'convo' | 'both') => {
    if (busy) return;
    setBusy(true);
    try {
      const { bot: next } = await api.setMemoryBackend(bot.id, backend, scope, bot.generation);
      applyBotUpdate(next);
      if (onNote) {
        if (scope === 'convo') {
          onNote(
            backend === 'inherit'
              ? `This convo now follows ${bot.name} (${MEMORY_BACKEND_LABEL[agentMemoryBackendOf(next)]})`
              : `This convo now keeps memory on ${MEMORY_BACKEND_LABEL[backend]}`,
          );
        } else if (scope === 'both') {
          onNote(`${bot.name} & this convo now keep memory on ${MEMORY_BACKEND_LABEL[backend as MemoryBackend]}`);
        } else {
          onNote(`${bot.name} now keeps memory on ${MEMORY_BACKEND_LABEL[backend as MemoryBackend]}`);
        }
      }
    } catch (e) {
      onNote?.((e as Error).message || 'Could not switch memory storage');
    } finally {
      setBusy(false);
    }
  };

  const quickToggleConvo = () => {
    const next = oppositeMemoryBackend(convoBackend);
    void change(next, 'convo');
  };

  const buttonLabel = !inherited && convoBackend !== agentBackend
    ? `Memory: ${MEMORY_BACKEND_LABEL[convoBackend]} (convo)`
    : `Memory: ${MEMORY_BACKEND_LABEL[convoBackend]}`;

  return (
    <span className="chat__memory-anchor">
      <span className={`chat__memory-pill${convoBackend === 'honcho' ? ' is-honcho' : ''}${!inherited ? ' is-pinned' : ''}`}>
        <button
          type="button"
          className="chat__memory-toggle"
          onClick={quickToggleConvo}
          disabled={busy}
          aria-label={`Switch memory storage (currently ${MEMORY_BACKEND_LABEL[convoBackend]})`}
          title={`${MEMORY_BACKEND_HINT[convoBackend]} Click to switch this convo to ${MEMORY_BACKEND_LABEL[oppositeMemoryBackend(convoBackend)]}.`}
        >
          {buttonLabel}
        </button>
        <button
          type="button"
          className="chat__memory-menu-btn"
          onClick={() => setOpen(!open)}
          disabled={busy}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label="Memory storage options for agent and conversation"
          title="Choose memory storage for this Agent or this Convo"
        >
          ▾
        </button>
      </span>
      {open && (
        <Menu
          align="right"
          onClose={() => setOpen(false)}
          items={[
            {
              label: `Agent (${bot.name}): Obsidian & Local`,
              hint: agentBackend === 'obsidian' ? '✓' : undefined,
              onSelect: () => void change('obsidian', 'agent'),
            },
            {
              label: `Agent (${bot.name}): Honcho`,
              hint: agentBackend === 'honcho' ? '✓' : undefined,
              onSelect: () => void change('honcho', 'agent'),
            },
            {
              label: `This convo (#${bot.generation}): Obsidian & Local`,
              hint: !inherited && convoBackend === 'obsidian' ? '✓' : inherited && convoBackend === 'obsidian' ? 'Agent' : undefined,
              onSelect: () => void change('obsidian', 'convo'),
            },
            {
              label: `This convo (#${bot.generation}): Honcho`,
              hint: !inherited && convoBackend === 'honcho' ? '✓' : inherited && convoBackend === 'honcho' ? 'Agent' : undefined,
              onSelect: () => void change('honcho', 'convo'),
            },
            ...(!inherited
              ? [
                  {
                    label: `This convo: Follow agent (${MEMORY_BACKEND_LABEL[agentBackend]})`,
                    onSelect: () => void change('inherit', 'convo'),
                  },
                ]
              : []),
            {
              label: 'Switch both Agent & Convo → Obsidian & Local',
              onSelect: () => void change('obsidian', 'both'),
            },
            {
              label: 'Switch both Agent & Convo → Honcho',
              onSelect: () => void change('honcho', 'both'),
            },
          ]}
        >
          <div className="menu__header">Memory storage (Agent &amp; Convo)</div>
        </Menu>
      )}
    </span>
  );
}

export function ComposerMemorySwitches({
  bot,
  onError,
}: {
  bot: Bot;
  onError?: (msg: string | null) => void;
}) {
  const [busy, setBusy] = useState<'agent' | 'convo' | null>(null);
  const agentBackend = agentMemoryBackendOf(bot);
  const convoBackend = convoMemoryBackendOf(bot);
  const inherited = bot.conversationMemoryInherited ?? (convoBackend === agentBackend);

  const toggle = async (scope: 'agent' | 'convo') => {
    if (busy) return;
    setBusy(scope);
    onError?.(null);
    const current = scope === 'agent' ? agentBackend : convoBackend;
    const next = oppositeMemoryBackend(current);
    try {
      const { bot: updated } = await api.setMemoryBackend(bot.id, next, scope, bot.generation);
      applyBotUpdate(updated);
    } catch (e) {
      onError?.((e as Error).message || 'Could not switch memory storage');
    } finally {
      setBusy(null);
    }
  };

  return (
    <span className="composer__memory-switches" role="group" aria-label="Memory storage switches">
      <button
        type="button"
        className={`composer__memory-btn${agentBackend === 'honcho' ? ' is-honcho' : ''}`}
        disabled={busy !== null}
        onClick={() => void toggle('agent')}
        title={`Agent default memory for ${bot.name}: ${MEMORY_BACKEND_LABEL[agentBackend]}. Click to switch to ${MEMORY_BACKEND_LABEL[oppositeMemoryBackend(agentBackend)]}.`}
      >
        Agent: {MEMORY_BACKEND_LABEL[agentBackend]}
      </button>
      <button
        type="button"
        className={`composer__memory-btn${convoBackend === 'honcho' ? ' is-honcho' : ''}${!inherited ? ' is-pinned' : ''}`}
        disabled={busy !== null}
        onClick={() => void toggle('convo')}
        title={`Memory for this conversation (#${bot.generation}): ${MEMORY_BACKEND_LABEL[convoBackend]}${inherited ? ' (following Agent)' : ' (pinned for this convo)'}. Click to switch to ${MEMORY_BACKEND_LABEL[oppositeMemoryBackend(convoBackend)]}.`}
      >
        Convo: {MEMORY_BACKEND_LABEL[convoBackend]}
      </button>
    </span>
  );
}

export function DetailsMemoryCard({ bot }: { bot: Bot }) {
  const [busy, setBusy] = useState<'agent' | 'convo' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const agentBackend = agentMemoryBackendOf(bot);
  const convoBackend = convoMemoryBackendOf(bot);
  const inherited = bot.conversationMemoryInherited ?? (convoBackend === agentBackend);

  const choose = async (scope: 'agent' | 'convo', backend: MemoryBackend | 'inherit') => {
    if (busy) return;
    setBusy(scope);
    setError(null);
    try {
      const { bot: updated } = await api.setMemoryBackend(bot.id, backend, scope, bot.generation);
      applyBotUpdate(updated);
    } catch (e) {
      setError((e as Error).message || 'Could not switch memory storage');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="panel-card memory-card">
      <div className="panel-row memory-card__row">
        <span className="panel-row__text">
          <span className="panel-row__title">Agent ({bot.name})</span>
          <span className="panel-row__sub">Default memory for new chats</span>
        </span>
        <div className="cfg-seg memory-card__seg" role="radiogroup" aria-label={`Agent memory for ${bot.name}`}>
          {MEMORY_BACKEND_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={agentBackend === opt.value}
              className={agentBackend === opt.value ? 'is-active' : ''}
              disabled={busy !== null}
              onClick={() => {
                if (agentBackend !== opt.value) void choose('agent', opt.value);
              }}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>
      <div className="panel-row memory-card__row">
        <span className="panel-row__text">
          <span className="panel-row__title">This convo (#{bot.generation})</span>
          <span className="panel-row__sub">
            {inherited ? `Following Agent (${MEMORY_BACKEND_LABEL[agentBackend]})` : `Pinned to ${MEMORY_BACKEND_LABEL[convoBackend]}`}
            {!inherited && (
              <>
                {' · '}
                <button
                  type="button"
                  className="link-btn link-btn--small"
                  disabled={busy !== null}
                  onClick={() => void choose('convo', 'inherit')}
                >
                  Follow agent
                </button>
              </>
            )}
          </span>
        </span>
        <div className="cfg-seg memory-card__seg" role="radiogroup" aria-label={`Conversation memory for convo #${bot.generation}`}>
          {MEMORY_BACKEND_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={convoBackend === opt.value}
              className={convoBackend === opt.value ? 'is-active' : ''}
              disabled={busy !== null}
              onClick={() => {
                if (convoBackend !== opt.value || inherited) void choose('convo', opt.value);
              }}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>
      {error && <div className="cfg-error cfg-error--inset">{error}</div>}
    </div>
  );
}
