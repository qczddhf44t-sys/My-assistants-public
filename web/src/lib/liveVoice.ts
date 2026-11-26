export type LiveVoicePhase = 'idle' | 'listening' | 'thinking' | 'speaking';

export type LiveVoiceEvent =
  | 'start'
  | 'heard'
  | 'reply-ready'
  | 'reply-empty'
  | 'spoken'
  | 'interrupt'
  | 'end'
  | 'fatal';

/** Pure state machine for the hands-free talk loop. */
export function nextLiveVoicePhase(phase: LiveVoicePhase, event: LiveVoiceEvent): LiveVoicePhase {
  if (event === 'end' || event === 'fatal') return 'idle';
  switch (phase) {
    case 'idle':
      return event === 'start' ? 'listening' : phase;
    case 'listening':
      return event === 'heard' ? 'thinking' : phase;
    case 'thinking':
      if (event === 'reply-ready') return 'speaking';
      if (event === 'reply-empty') return 'listening';
      return phase;
    case 'speaking':
      return event === 'spoken' || event === 'interrupt' ? 'listening' : phase;
    default:
      return phase;
  }
}

export function liveVoiceStatusLabel(phase: LiveVoicePhase, opts?: { needsGesture?: boolean; error?: string | null }): string {
  if (opts?.error) return opts.error;
  if (opts?.needsGesture) return 'Tap to keep talking';
  switch (phase) {
    case 'listening': return 'Listening';
    case 'thinking': return 'Thinking';
    case 'speaking': return 'Speaking';
    default: return 'Talk';
  }
}

/** Strip markdown so text-to-speech sounds natural. */
export function stripForSpeech(text: string): string {
  let s = text.replace(/\r\n/g, '\n');
  s = s.replace(/```[\s\S]*?```/g, ' ');
  s = s.replace(/`([^`]+)`/g, '$1');
  s = s.replace(/!\[[^\]]*\]\([^)]+\)/g, ' ');
  s = s.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  s = s.replace(/^#{1,6}\s+/gm, '');
  s = s.replace(/(\*\*|__)(.*?)\1/g, '$2');
  s = s.replace(/(\*|_)(.*?)\1/g, '$2');
  s = s.replace(/^\s*[-*+]\s+/gm, '');
  s = s.replace(/^\s*\d+\.\s+/gm, '');
  s = s.replace(/^\s*>+\s?/gm, '');
  s = s.replace(/[ \t]+\n/g, '\n');
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.replace(/[ \t]{2,}/g, ' ').trim();
}

export interface AssistantRowLike {
  seq: number;
  body: { type: string; role?: string; text?: string; streaming?: boolean };
}

/** Latest completed assistant message after a given transcript seq, or null. */
export function completedAssistantAfter(rows: AssistantRowLike[], afterSeq: number): string | null {
  const matches = rows
    .filter((row) => row.seq > afterSeq && row.body.type === 'message' && row.body.role === 'assistant' && !row.body.streaming && (row.body.text ?? '').trim())
    .sort((a, b) => a.seq - b.seq);
  const last = matches[matches.length - 1];
  return last?.body.text?.trim() ?? null;
}

export function spokenTranscript(results: ArrayLike<{ isFinal?: boolean; 0: { transcript: string } }>, mode: 'final' | 'all' = 'all'): string {
  let text = '';
  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    if (mode === 'final' && result.isFinal === false) continue;
    text += result[0]?.transcript ?? '';
  }
  return text.replace(/\s+/g, ' ').trim();
}

export const LIVE_VOICE_UNSUPPORTED = "Live conversation needs speech recognition, which this browser doesn't support. You can still type a message, or use the microphone button if you see it.";
