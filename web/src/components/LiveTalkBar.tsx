import { useEffect } from 'react';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { botVars } from '../lib/colors';
import { dismissLiveTalkError, endLiveTalk, interruptOrContinueLiveTalk, useLiveTalk } from '../lib/liveTalk';
import { liveVoiceStatusLabel } from '../lib/liveVoice';
import { SpokenEngineBadge } from './SpokenEngineBadge';
import { useStore } from '../store';
import { CallPanel } from './CallPanel';
import { ErrorBoundary } from './ErrorBoundary';

export function LiveTalkBar() {
  const talk = useLiveTalk();
  const selectedId = useStore((s) => s.selectedBotId);
  const bot = useStore((s) => s.bots.find((b) => b.id === (talk.botId ?? s.selectedBotId)));

  useEffect(() => {
    if (talk.active && talk.botId && selectedId && talk.botId !== selectedId) endLiveTalk();
  }, [talk.active, talk.botId, selectedId]);

  if (!talk.active && !talk.error) return null;
  if (!bot) return null;

  if (!talk.active) {
    return (
      <div className="ltalk ltalk--message" role="status" style={botVars(bot.avatarColor)}>
        <p className="ltalk__error">{talk.error}</p>
        <button type="button" className="ltalk__dismiss" onClick={dismissLiveTalkError}>Dismiss</button>
      </div>
    );
  }

  // The floating Grok-style call card replaces the inline bar while a conversation is live.
  if (typeof document !== 'undefined') {
    return (
      <ErrorBoundary label="The call panel hit a problem." resetKey={bot.id}>
        <CallPanel bot={bot} />
      </ErrorBoundary>
    );
  }

  const status = liveVoiceStatusLabel(talk.phase, { needsGesture: talk.needsGesture, error: talk.error });
  const canTap = talk.phase === 'speaking' || talk.needsGesture;
  const hint = talk.phase === 'speaking' ? 'Tap to interrupt' : talk.needsGesture ? '' : talk.interim;

  return (
    <div
      className={`ltalk is-${talk.phase}${talk.needsGesture ? ' is-nudge' : ''}`}
      style={botVars(bot.avatarColor)}
      role="region"
      aria-label={`Live conversation with ${bot.name}`}
    >
      <div className="ltalk__main">
        <span className="ltalk__avatar" aria-hidden>
          <BotAvatarFor bot={bot} size={36} />
        </span>
        <button
          type="button"
          className="ltalk__info"
          onClick={canTap ? interruptOrContinueLiveTalk : undefined}
          disabled={!canTap}
          aria-live="polite"
          aria-label={canTap ? (talk.phase === 'speaking' ? 'Stop speaking and listen' : 'Continue listening') : status}
        >
          <div className="ltalk__title">Live conversation</div>
          <div className="ltalk__status">{status} <SpokenEngineBadge className="spoken-engine--on-dark" /></div>
          {hint ? <div className="ltalk__hint">{hint}</div> : null}
        </button>
        <button type="button" className="ltalk__end" onClick={() => endLiveTalk()} aria-label="End live conversation" title="End">
          End
        </button>
      </div>
    </div>
  );
}
