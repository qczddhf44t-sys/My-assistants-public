import { useEffect, useState } from 'react';
import { getSpokenPlayback, subscribeSpokenPlayback, type SpokenPlayback } from '../lib/speech';

export function SpokenEngineBadge({ className = '' }: { className?: string }) {
  const [playback, setPlayback] = useState<SpokenPlayback>(() => getSpokenPlayback());
  useEffect(() => subscribeSpokenPlayback(setPlayback), []);
  if (playback.engine === 'idle' || !playback.label) return null;
  return (
    <span className={`spoken-engine is-${playback.engine}${className ? ` ${className}` : ''}`} role="status">
      {playback.label}
    </span>
  );
}
