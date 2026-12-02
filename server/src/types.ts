export type VoiceProvider = 'kokoro' | 'xai';
// Shared API contract between server and web (web imports these as types only).
import type { ThinkingEffort } from './thinking-effort.js';

export type AvatarShape =
  | 'blob' | 'pebble' | 'bean' | 'egg' | 'squircle' | 'tablet' | 'capsule' | 'cylinder' | 'hex'
  | 'gem' | 'crystal' | 'wedge' | 'shield' | 'dome' | 'arch' | 'cloud' | 'teardrop' | 'leaf'
  | 'square' | 'sparkle' | 'clover' | 'flower' | 'heart' | 'house' | 'star';

export type AvatarColor =
  | 'black' | 'brown' | 'red' | 'orange' | 'yellow' | 'green' | 'cyan' | 'blue' | 'violet' | 'magenta' | 'gray' | 'white';

export interface User { id: string; email: string; name: string; avatarUrl: string | null; incognito?: boolean; showPaidProviders?: boolean }

/** Per-Bot approval behaviour. */
export type PermissionMode = 'always_ask' | 'ask_risky' | 'never_ask';

/** Where an Agent or Conversation keeps memory: 'obsidian' (Obsidian & Local) or 'honcho' (Honcho). */
export type MemoryBackend = 'obsidian' | 'honcho';

export interface Bot {
  id: string;
  name: string;
  label: string;
  description: string;
  instructions: string;
  avatarShape: AvatarShape;
  avatarColor: AvatarColor;
  mode: 'personal' | 'teammate';
  isPrimary: boolean;
  /** 'room' = group chat (members answer instead of the bot itself). */
  kind?: 'agent' | 'room';
  pinned: boolean;
  effort: ThinkingEffort;
  /** Voice chat settings: xAI voice id, speed multiplier (0.7–1.5), BCP-47 language or 'auto'. */
  voice: string;
  voiceSpeed: number;
  voiceLanguage: string;
  /** Kokoro voice for Talk / read-aloud (e.g. af_heart). */
  ttsVoice: string;
  /** Who speaks this bot's replies (Talk, read-aloud): self-hosted Kokoro (free) or xAI TTS (paid). */
  voiceProvider: VoiceProvider;
  /** Preferred LLM for this bot: '', 'chatgpt', 'claude', 'gemini', or 'custom'. Empty uses the app default. */
  llmAccountId?: string;
  llmProvider: string;
  llmModel: string;
  /** When set, this chat uses Pick for me for this task and the top available ranked model. */
  llmTask?: string;
  /** When false, this Bot does not read or write long-term memory. */
  memoryEnabled: boolean;
  /** Where this Agent (Bot) keeps long-term memory by default: 'obsidian' (Obsidian & Local) or 'honcho' (Honcho). */
  memoryBackend?: MemoryBackend;
  /** Effective memory backend for the active conversation (generation): 'obsidian' or 'honcho'. */
  conversationMemoryBackend?: MemoryBackend;
  /** True when the active conversation follows the Agent's memoryBackend; false when overridden for this convo. */
  conversationMemoryInherited?: boolean;
  /** always_ask = card before any change; ask_risky = only important/risky actions (default); never_ask = act without cards. */
  permissionMode: PermissionMode;
  /** "Only act when I say so" for this Bot (the global switch in Settings → Permissions covers every Bot). */
  actionGate?: boolean;
  /** Whether this Bot is allowed to use Mac Control tools (default true for all Bots). */
  macControl?: boolean;
  /** Provider actually used for new turns (after fallbacks / paid-provider toggle). */
  /** `inherited` is true when this chat has no model of its own and follows the global default. */
  resolvedLlm?: { provider: string; model: string | null; label: string; didFallback: boolean; inherited: boolean; accountLabel?: string; accountIdentity?: string | null; task?: string; auto?: boolean };
  generation: number;
  unread: number;
  lastPreview: string | null;
  lastActivityAt: number;
  createdAt: number;
}

/** A transcript row. `seq` orders rows; `updatedSeq` is a per-bot revision counter (rows are rewritten while streaming). */
export interface Row {
  botId: string;
  generation: number;
  seq: number;
  updatedSeq: number;
  kind: RowKind;
  body: RowBody;
  createdAt: number;
}

export type RowKind = 'message' | 'tool-call' | 'card' | 'event' | 'notice';

export type RowBody =
  | MessageBody
  | ToolCallBody
  | CardBody
  | EventBody
  | NoticeBody;

export interface MediaAttachment {
  name: string;
  url: string;
  mime: string;
}

export interface MessageBody {
  type: 'message';
  role: 'user' | 'assistant';
  text: string;
  streaming?: boolean;
  attachments?: MediaAttachment[];
  /** Set when a message came from another bot, a routine or a voice call rather than the user typing. */
  from?: { kind: 'bot' | 'routine' | 'voice'; id: string; name: string };
  citations?: { url: string; title?: string }[];
}

export interface ToolCallBody {
  type: 'tool-call';
  callId: string;
  name: string;
  /** Human phrase, e.g. "Clicking on screen". */
  label: string;
  status: 'running' | 'done' | 'error' | 'awaiting-approval' | 'denied';
  args?: unknown;
  summary?: string;
  /** Data URL thumbnail for computer actions. */
  screenshot?: string;
}

export type CardBody =
  | {
      type: 'card';
      card: 'approval';
      approvalId: string;
      title: string;
      detail: string;
      tool: string;
      toolkit?: string;
      toolkitName?: string;
      logo?: string;
      args: unknown;
      status: 'pending' | 'allowed' | 'always' | 'denied' | 'expired';
      /** Raised by "Only act when I say so" (subtle card; Yes approves just this action). */
      gate?: boolean;
      /** The proposal came from a background turn (routine, check-in, another Bot). */
      background?: boolean;
    }
  | {
      type: 'card';
      card: 'question';
      question: string;
      options: string[];
      status: 'pending' | 'answered' | 'dismissed';
      answer?: string;
    }
  | {
      type: 'card';
      card: 'connect';
      toolkit: string;
      toolkitName: string;
      logo?: string;
      reason: string;
      status: 'pending' | 'connected' | 'skipped';
    }
  | {
      type: 'card';
      card: 'secret';
      /** ENV-style key the value is stored under (never the value itself). */
      name: string;
      label: string;
      description?: string;
      /** true when offered because the user pasted something key-like into chat. */
      offered?: boolean;
      status: 'pending' | 'saved' | 'dismissed';
    }
  | {
      type: 'card';
      card: 'draft';
      channel: 'email' | 'slack' | 'message';
      to: string;
      subject?: string;
      text: string;
      approvalId: string;
      status: 'pending' | 'sent' | 'discarded';
    };

export interface EventBody {
  type: 'event';
  event: 'routine-created' | 'routine-updated' | 'routine-run' | 'task-changed' | 'bot-message' | 'conversation-cleared' | 'computer' | 'voice-call';
  text: string;
  ref?: string;
  /** voice-call only: the call record (set on the end-of-call row). */
  call?: VoiceCallRecord;
}

export interface VoiceCallRecord {
  id: string;
  phase: 'started' | 'ended';
  durationMs?: number;
  summary?: string;
  transcript?: { role: 'user' | 'assistant'; text: string }[];
  tasks?: string[];
}

export interface VoiceOption { id: string; name: string; gender?: string }

export interface NoticeBody { type: 'notice'; text: string; tone?: 'info' | 'warn' | 'error' }

export type ActivityKind =
  | 'thinking' | 'working' | 'searching_web' | 'reading_web' | 'browsing_web' | 'on_its_computer'
  | 'running_commands' | 'waiting_on_command' | 'messaging_named' | 'connecting_service'
  | 'waiting_for_you' | 'drafting_file' | 'remembering';

export interface LiveState {
  botId: string;
  isRunning: boolean;
  activity: { kind: ActivityKind; detail?: string; since: number } | null;
  awaiting: { reason: string; since: number } | null;
  startedAt: number | null;
}

export interface Routine {
  id: string; botId: string; name: string; prompt: string; schedule: string; timezone: string;
  enabled: boolean; nextRunAt: number | null; lastRunAt: number | null; description: string;
}

export interface RoutineWithEmailDelivery extends Routine {
  emailDelivery: { attachment: string; status: 'approved' | 'needs_approval' } | null;
}

export interface Task { id: string; botId: string; title: string; state: 'working' | 'needs_input' | 'done'; note: string; updatedAt: number }

export interface Memory { id: string; botId: string; text: string; createdAt: number; source?: 'chat' | 'learned' | 'saved'; backend?: MemoryBackend; honchoId?: string | null }

export interface Skill { id: string; botId: string; name: string; description: string; body: string; createdAt: number; updatedAt: number }

export interface LibraryFile { name: string; size: number; modifiedAt: number; isDir: boolean }

export interface ComputerState {
  status: 'absent' | 'creating' | 'starting' | 'running' | 'suspending' | 'suspended' | 'resuming' | 'error' | 'stopped';
  orgoId: string | null;
  error: string | null;
  /** One screen per bot on the shared computer. width/height are the screen's pixel size. */
  screens: { botId: string; screenId: string; width?: number; height?: number }[];
  /** Whether the desktop accepts UTF-8 paste through the authenticated control session. */
  nativeClipboard?: boolean;
  /** Native size for providers where every display uses the same resolution. */
  defaultScreenSize?: { width: number; height: number };
  /** How many bots can have their own screen at once. */
  maxScreens?: number;
}

export interface Toolkit {
  slug: string; name: string; logo?: string; description?: string; categories: string[];
  managedAuth: boolean; noAuth: boolean; connected: boolean;
}

/** Server-sent events on GET /api/events */
export type ServerEvent =
  | { type: 'hello'; serverTime: number }
  | { type: 'rows'; botId: string; generation: number; rows: Row[] }
  | { type: 'cleared'; botId: string; generation: number }
  | { type: 'live'; state: LiveState }
  | { type: 'roster' }
  | { type: 'bot'; bot: Bot }
  | { type: 'computer'; state: ComputerState }
  | { type: 'routines'; botId: string }
  | { type: 'tasks'; botId: string }
  | { type: 'memories'; botId: string }
  | { type: 'connections' }
  | { type: 'ping' };
