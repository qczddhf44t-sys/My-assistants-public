import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { THINKING_EFFORTS, type ThinkingEffort } from '@shared/thinking-effort';
import type { Bot } from '@shared/types';
import { compactModelLabel } from '../lib/chatModels';
import { configApi } from '../lib/configApi';
import { useStore } from '../store';
import { Menu } from './Menu';

export function ChatEffortPicker({ bot, onNote }: { bot: Bot; onNote: (text: string) => void }) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const options = useRef<HTMLDivElement>(null);
  const selected = THINKING_EFFORTS.find(({ value }) => value === bot.effort)?.label ?? 'Balanced';

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      options.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);

  const close = () => {
    if (options.current?.contains(document.activeElement)) trigger.current?.focus();
    setOpen(false);
  };

  const choose = async (effort: ThinkingEffort) => {
    if (saving || effort === bot.effort) return;
    setSaving(true);
    try {
      const { bot: updated } = await configApi.updateBot(bot.id, { effort });
      useStore.setState((state) => ({
        bots: state.bots.map((item) => item.id === updated.id ? { ...item, effort: updated.effort } : item),
      }));
      close();
    } catch (error) {
      close();
      onNote((error as Error).message || 'Could not change thinking effort');
    } finally {
      setSaving(false);
    }
  };

  const moveFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    const buttons = Array.from(options.current?.querySelectorAll('button') ?? []);
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const last = buttons.length - 1;
    const index = {
      ArrowLeft: current <= 0 ? last : current - 1,
      ArrowRight: current >= last ? 0 : current + 1,
      Home: 0,
      End: last,
    }[event.key];
    if (index === undefined) return;
    event.preventDefault();
    buttons[index]?.focus();
  };

  if (bot.kind === 'room') return null;
  return (
    <span className="chat-effort">
      <button type="button" ref={trigger} className="chat-effort__trigger" onClick={() => open ? close() : setOpen(true)}
        aria-haspopup="menu" aria-expanded={open} aria-label={`Thinking effort: ${selected}`} title={`Thinking effort: ${selected}`}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
          <path d="M3 11v2m3-4v4m4-7v7m3-10v10" />
        </svg>
        <span>{selected}</span>
      </button>
      {open && (
        <Menu items={[]} onClose={close} align="right">
          <div className="chat-effort__panel">
            <div className="chat-effort__heading">
              <strong>Thinking effort</strong>
              <span>{bot.resolvedLlm ? compactModelLabel(bot.resolvedLlm) : 'Current model'}</span>
            </div>
            <div className="chat-effort__options" ref={options} role="group" aria-label="Thinking effort" aria-busy={saving} onKeyDown={moveFocus}>
              {THINKING_EFFORTS.map(({ value, label }, index) => (
                <button key={value} type="button" role="menuitemradio" aria-checked={bot.effort === value} aria-disabled={saving}
                  onClick={() => { if (value === bot.effort && !saving) close(); else void choose(value); }}>
                  <span className="chat-effort__meter" aria-hidden="true">{Array.from({ length: 4 }, (_, bar) => <i key={bar} className={bar <= index ? 'is-filled' : undefined} />)}</span>
                  {label}
                </button>
              ))}
            </div>
            <p>Uses model controls where available and adjusts reply guidance across models.</p>
          </div>
        </Menu>
      )}
    </span>
  );
}
