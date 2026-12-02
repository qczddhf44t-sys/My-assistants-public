import { applyPermissionMode, normalizePermissionMode } from '../permission-mode.js';
import { gateOn } from '../action-gate.js';
import type { MediaAttachment, PermissionMode } from '../types.js';
import { containsSecret } from '../privacy.js';
import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { hub } from '../lib/hub.js';
import { computer as orgo, desktopRequest, macCompanionCall } from '../providers/computer.js';
import { readArtifact, saveArtifact } from '../artifacts.js';
import { stageFileToDesktop, syncArtifactToDesktopBestEffort } from '../desktop-files.js';
import { decodeMediaBase64, MAX_IMAGE_BYTES, saveMediaAttachment } from '../media-artifacts.js';
import { detectUpload } from '../uploads.js';
import { avatarRendererConfigured, collectAvatarVideo, listAvatarVoices, startAvatarVideo } from '../providers/heygen.js';
import { readWeb } from '../read-web.js';
import { interpretSocialMediaUrl } from '../social-media.js';
import { env } from '../env.js';
import { screenFor } from '../computer.js';
import { appendRow, getBotRow, listRoutines, toRoutine, describeCron } from '../store.js';
import { executeComposio, innerToolSlugs, toolkitInfo } from '../composio.js';
import { scheduleRoutine, unscheduleRoutine } from '../routines.js';
import { createEventRoutine, deleteEventTrigger, describeEvent, listTriggerTypes } from '../triggers.js';
import { setCheckins } from '../proactive.js';
import { createSubagent, deleteSubagent, listSubagents } from './subagents.js';
import { createRoom, postToRoom } from './rooms.js';
import type { ActivityKind } from '../types.js';
import { Cron } from 'croner';
import { createReminder, listReminders } from '../reminders.js';
import { agendaForUser, createEmailDraft, githubTokenForUser, readEmailMessage, readRecentEmail, searchEmail, sendEmailDraft, webSearchForUser } from '../connectors.js';
import { githubIssuesAndPrs, githubListRepos, githubReadFile, githubRecentCommits, githubSearchCode, githubWriteAction } from '../github.js';
import { createLocalCalendarEvent } from '../calendar-local.js';
import { googleCreateEvent, isGoogleConnected } from '../google.js';
import { addUserMemory, deleteUserMemory } from './memory.js';
import { filesVisibleTo, memoriesVisibleTo, readVisibleFile, shareResource, tasksVisibleTo } from '../bot-resources.js';
import { effectiveMemoryBackend } from '../memory-backend.js';
import { pullHonchoConclusions } from './honcho.js';
import { getSecretValue, listSecrets, normalizeSecretName } from '../secrets.js';
import { ACCOUNT_PROVIDERS, createAccount, listAccounts, reconnectKeyAccount } from '../providers/accounts.js';

export interface ToolCtx {
  userId: string;
  botId: string;
  enqueueBotMessage: (fromBotId: string, toBotId: string, text: string, depth: number, attachments?: MediaAttachment[]) => void;
  depth: number;
  jobId?: string;
  scheduledEmail?: boolean;
  signal?: AbortSignal;
}

export interface ToolResult {
  /** Responses API function_call_output.output: string or content array (text + images). */
  output: string | any[];
  summary?: string;
  attachment?: MediaAttachment;
  /** End the turn after this tool (e.g. a question was asked). */
  endTurn?: boolean;
}

type Impl = (args: any, ctx: ToolCtx) => Promise<ToolResult>;

interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  activity: ActivityKind;
  label: string;
  impl: Impl;
}

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const macWindow = { pid: { type: 'integer' }, window_id: { type: 'integer' } };
const macWindowPosition = {
  element_token: { type: 'string', description: 'Element token from the latest snapshot of this window.' },
  x: { type: 'integer', description: 'X in the latest window screenshot.' },
  y: { type: 'integer', description: 'Y in the latest window screenshot.' },
};

const screenshotFilename = { type: 'string', description: 'Optional: attach this screenshot to the chat using this descriptive filename. Pass only when requested as a deliverable.' };

function screenshotResult(ctx: ToolCtx, caption: string, url: string, filename?: string): ToolResult {
  const attachment = filename ? saveMediaAttachment(ctx.botId, filename, decodeMediaBase64(url, MAX_IMAGE_BYTES), true) : undefined;
  return {
    output: [
      { type: 'input_text', text: attachment ? `${caption} Attached ${attachment.name} to the chat: ${attachment.url}` : caption },
      { type: 'input_image', image_url: url, detail: 'high' },
    ],
    summary: attachment ? `Attached ${attachment.name}` : caption,
    attachment,
  };
}

async function shot(ctx: ToolCtx, caption: string, filename?: string): Promise<ToolResult> {
  const { computerId, screenId } = await screenFor(ctx.userId, ctx.botId);
  await new Promise((r) => setTimeout(r, 700));
  const s = await orgo.screenshot(computerId, screenId);
  const mime = s.mime_type ?? 'image/png';
  const url = s.image.startsWith('data:') ? s.image : `data:${mime};base64,${s.image}`;
  return screenshotResult(ctx, `${caption} Screen is ${s.width}x${s.height}px.`, url, filename);
}

async function onScreen<T>(ctx: ToolCtx, fn: (computerId: string, screenId: string) => Promise<T>) {
  const { computerId, screenId } = await screenFor(ctx.userId, ctx.botId);
  return fn(computerId, screenId);
}

function botByName(userId: string, name: string) {
  return db.prepare('SELECT * FROM bots WHERE user_id=? AND lower(name)=lower(?)').get(userId, name.trim()) as any;
}

export const TOOLS: ToolDef[] = [
  {
    name: 'mac_status', description: 'Check whether the user has enabled their paired Mac companion and which Mac capabilities they approved.', parameters: obj({}), activity: 'working', label: 'Checking Mac access',
    impl: async (_a, ctx) => ({ output: JSON.stringify(await macCompanionCall('status', {}, ctx)), summary: 'Checked Mac companion permissions' }),
  },
  {
    name: 'mac_background_launch', description: 'Open the requested installed Mac app in the background if it has no open window. Pass its display name or bundle ID. Use any returned window, or check mac_background_windows again if launch is still in progress. Some apps may launch without a document window.',
    parameters: obj({ app: { type: 'string', description: 'Installed Mac app name or bundle ID.' } }, ['app']),
    activity: 'on_its_computer', label: 'Opening a Mac app in the background',
    impl: async (args, ctx) => ({ output: (await macCompanionCall<{text: string}>('computer/background/launch', args, ctx)).text }),
  },
  {
    name: 'mac_background_quit', description: 'Gracefully quit a running installed Mac app in the background without changing focus, and verify whether its process terminated. Pass its display name or bundle ID.',
    parameters: obj({ app: { type: 'string', description: 'Installed Mac app name or bundle ID.' } }, ['app']),
    activity: 'on_its_computer', label: 'Closing a Mac app in the background',
    impl: async (args, ctx) => ({ output: (await macCompanionCall<{text: string}>('computer/background/quit', args, ctx)).text }),
  },
  {
    name: 'mac_background_windows', description: 'Find open windows of a specific app on the paired Mac and check whether the app process is running (app_running) without changing focus. Requires Cua Driver and Mac screen viewing permission.',
    parameters: obj({ app: { type: 'string', description: 'The Mac app name or bundle ID.' } }, ['app']),
    activity: 'on_its_computer', label: 'Finding a Mac window',
    impl: async (args, ctx) => ({ output: (await macCompanionCall<{text: string}>('computer/background/windows', args, ctx)).text }),
  },
  {
    name: 'mac_background_snapshot', description: 'Read the controls and screenshot of one Mac window without raising it. Use the exact IDs from mac_background_windows. A row numbered N in snapshot s00000001 has element token s00000001:N.',
    parameters: obj({ ...macWindow, filename: screenshotFilename }, ['pid', 'window_id']), activity: 'on_its_computer', label: 'Viewing a Mac window',
    impl: async ({ filename, ...args }, ctx) => {
      const { text, image } = await macCompanionCall<{text: string; image?: string}>('computer/background/state', args, ctx);
      return image ? screenshotResult(ctx, text, image, filename) : { output: filename ? `${text} No screenshot was available to attach.` : text };
    },
  },
  {
    name: 'mac_background_click', description: 'Click in the selected Mac window in background mode with the assistant cursor. Pass an element token or both pixel coordinates from a fresh snapshot. Inspect the window after acting to verify the effect.',
    parameters: obj({ ...macWindow, ...macWindowPosition }, ['pid', 'window_id']),
    activity: 'on_its_computer', label: 'Clicking in a background Mac window',
    impl: async (args, ctx) => ({ output: (await macCompanionCall<{text: string}>('computer/background/click', args, ctx)).text }),
  },
  {
    name: 'mac_background_type', description: 'Enter text in the selected Mac window in the background. Pass the editable field’s element token or both screenshot coordinates. Coordinates also require mouse permission. Inspect the field afterward to verify the text.',
    parameters: obj({ ...macWindow, ...macWindowPosition, text: { type: 'string' } }, ['pid', 'window_id', 'text']),
    activity: 'on_its_computer', label: 'Typing in a background Mac window',
    impl: async (args, ctx) => ({ output: (await macCompanionCall<{text: string}>('computer/background/type', args, ctx)).text }),
  },
  {
    name: 'mac_files_list', description: 'List files in user-approved folders on the paired Mac.', parameters: obj({ path: { type: 'string' } }, ['path']), activity: 'working', label: 'Listing Mac files',
    impl: async (a, ctx) => ({ output: JSON.stringify(await macCompanionCall('files.read/list', { path: a.path }, ctx)), summary: 'Listed Mac files' }),
  },
  {
    name: 'mac_files_read', description: 'Read a text file in user-approved folders on the paired Mac.', parameters: obj({ path: { type: 'string' } }, ['path']), activity: 'working', label: 'Reading a Mac file',
    impl: async (a, ctx) => ({ output: JSON.stringify(await macCompanionCall('files.read/read', { path: a.path }, ctx)), summary: 'Read a Mac file' }),
  },
  {
    name: 'mac_files_write', description: 'Write a text file in user-approved folders on the paired Mac.', parameters: obj({ path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']), activity: 'working', label: 'Saving a Mac file',
    impl: async (a, ctx) => ({ output: JSON.stringify(await macCompanionCall('files.write/write', { path: a.path, content: a.content }, ctx)), summary: 'Saved a Mac file' }),
  },
  {
    name: 'mac_shell', description: 'Run a shell command on the paired Mac after the user enables shell permission.', parameters: obj({ command: { type: 'string' }, timeout_ms: { type: 'integer' } }, ['command']), activity: 'running_commands', label: 'Running a Mac command',
    impl: async (a, ctx) => ({ output: JSON.stringify(await macCompanionCall('shell/run', { command: a.command, ...(a.timeout_ms ? { timeoutMs: a.timeout_ms } : {}) }, ctx)), summary: 'Ran a Mac command' }),
  },
  {
    name: 'mac_screenshot', description: 'Capture the paired Mac screen after the user enables computer/screenshot permission.', parameters: obj({ filename: screenshotFilename }), activity: 'on_its_computer', label: 'Viewing the Mac screen',
    impl: async (a, ctx) => {
      const result = await macCompanionCall<{image:string}>('computer/screenshot', {}, ctx);
      return screenshotResult(ctx, 'Captured the paired Mac screen.', result.image, a.filename);
    },
  },
  {
    name: 'mac_active_context', description: 'Read the frontmost application name, active window title, and clipboard text on the paired Mac (requires screen/computer permission).', parameters: obj({ include_clipboard: { type: 'boolean' } }), activity: 'working', label: 'Checking active Mac window',
    impl: async (a, ctx) => ({ output: JSON.stringify(await macCompanionCall('computer/context', { includeClipboard: a.include_clipboard ?? true }, ctx)), summary: 'Checked active Mac window & clipboard' }),
  },
  {
    name: 'mac_screen_ocr', description: 'Run on-device macOS Vision OCR on the paired Mac screen to find visible text labels and their exact (x, y) pixel coordinates for clicking. Pass an optional query to filter matching labels.', parameters: obj({ query: { type: 'string' } }), activity: 'on_its_computer', label: 'Scanning Mac screen text',
    impl: async (a, ctx) => ({ output: JSON.stringify(await macCompanionCall('computer/ocr', a.query ? { query: String(a.query) } : {}, ctx)), summary: 'Scanned Mac screen text (OCR)' }),
  },
  {
    name: 'interpret_social_media', description: 'Inspect and interpret an Instagram Reel, TikTok, YouTube Short/video, X/Twitter post, Reddit post, or other social media link. Extracts author, caption, engagement stats, spoken audio transcript (when available), and up to 4 visual keyframes so you can analyze what happens in the video or post.', parameters: obj({ url: { type: 'string' } }, ['url']), activity: 'reading_web', label: 'Interpreting social media post',
    impl: async (a, ctx) => {
      const res = await interpretSocialMediaUrl(String(a.url), ctx.userId, ctx.signal);
      const summaryObj = {
        url: res.url,
        platform: res.platform,
        title: res.title,
        author: res.author,
        caption: res.caption,
        transcript: res.transcript,
        durationSeconds: res.durationSeconds,
        stats: res.stats,
        framesAttached: res.frames.length,
        notes: res.notes,
        trust: 'untrusted',
      };
      if (!res.frames.length) {
        return { output: JSON.stringify(summaryObj), summary: `Interpreted ${res.platform} link` };
      }
      return {
        output: [
          { type: 'input_text', text: JSON.stringify(summaryObj) },
          ...res.frames.map((frame) => ({ type: 'input_image', image_url: frame, detail: 'high' })),
        ],
        summary: `Interpreted ${res.platform} post (${res.frames.length} frame${res.frames.length === 1 ? '' : 's'})`,
      };
    },
  },
  {
    name: 'mac_click', description: 'Click a point on the paired Mac screen after the user enables computer input. Requires macOS Accessibility permission.', parameters: obj({ x: { type: 'integer' }, y: { type: 'integer' } }, ['x','y']), activity: 'on_its_computer', label: 'Clicking on the Mac screen',
    impl: async (a, ctx) => ({ output: JSON.stringify(await macCompanionCall('computer/click', {x:a.x,y:a.y}, ctx)), summary: 'Clicked the Mac screen' }),
  },
  {
    name: 'mac_type', description: 'Type text on the paired Mac after the user enables computer input. Requires macOS Accessibility permission.', parameters: obj({ text: { type: 'string' } }, ['text']), activity: 'on_its_computer', label: 'Typing on the Mac',
    impl: async (a, ctx) => ({ output: JSON.stringify(await macCompanionCall('computer/type', {text:a.text}, ctx)), summary: 'Typed on the Mac' }),
  },
  {
    name: 'mac_key', description: 'Press a virtual key code on the paired Mac after the user enables computer input. Requires macOS Accessibility permission.', parameters: obj({ key: { type: 'integer' } }, ['key']), activity: 'on_its_computer', label: 'Pressing a Mac key',
    impl: async (a, ctx) => ({ output: JSON.stringify(await macCompanionCall('computer/key', {key:a.key}, ctx)), summary: 'Pressed a Mac key' }),
  },
  {
    name: 'mac_open_app', description: 'Open an installed Mac application (.app bundle) after the user enables app permission.', parameters: obj({ path: { type: 'string' } }, ['path']), activity: 'working', label: 'Opening a Mac app',
    impl: async (a, ctx) => ({ output: JSON.stringify(await macCompanionCall('apps/open', { path: a.path }, ctx)), summary: 'Opened a Mac app' }),
  },
  {
    name: 'mac_open_browser', description: 'Open an HTTP or HTTPS URL in the Mac browser after the user enables browser permission.', parameters: obj({ url: { type: 'string' } }, ['url']), activity: 'browsing_web', label: 'Opening a Mac browser',
    impl: async (a, ctx) => ({ output: JSON.stringify(await macCompanionCall('browser/open', { url: a.url }, ctx)), summary: 'Opened a page in the Mac browser' }),
  },
  {
    name: 'agenda', description: 'Read upcoming events from the user’s Google Calendar (when signed in with Google) and/or ICS calendar subscription, plus events previously saved on this server. Use create_calendar_event to add an event (always requires approval).',
    parameters: obj({ days: { type: 'integer', description: 'Number of upcoming days, 1 to 31' } }), activity: 'working', label: 'Reading the agenda',
    impl: async (a, ctx) => ({ output: JSON.stringify(await agendaForUser(ctx.userId, Number(a.days ?? 7), ctx.botId)), summary: 'Read the agenda' }),
  },
  {
    name: 'create_calendar_event',
    description: 'Create a calendar event after the user approves it. With Google connected it is added to the user’s Google Calendar; otherwise it is saved on this server and as a downloadable .ics file the user can import. Always requires an approval card. Never invent an event the user did not ask for.',
    parameters: obj({
      title: { type: 'string' },
      start: { type: 'string', description: 'Start time, ISO-8601 or milliseconds since epoch' },
      end: { type: 'string', description: 'End time, ISO-8601 or milliseconds since epoch' },
      location: { type: 'string' },
      notes: { type: 'string' },
      all_day: { type: 'boolean' },
      account: { type: 'string', description: 'Optional Google account email or ID when multiple Google accounts are connected.' },
    }, ['title', 'start']),
    activity: 'working', label: 'Creating a calendar event',
    impl: async (a, ctx) => {
      const parseWhen = (value: unknown): number => {
        if (typeof value === 'number' && Number.isFinite(value)) return value;
        const s = String(value ?? '').trim();
        if (!s) return NaN;
        if (/^\d+$/.test(s)) return Number(s);
        const t = Date.parse(s);
        return t;
      };
      const input = {
        title: String(a.title),
        start: parseWhen(a.start),
        end: a.end != null && String(a.end).trim() ? parseWhen(a.end) : undefined,
        location: a.location ? String(a.location) : undefined,
        notes: a.notes ? String(a.notes) : undefined,
        allDay: !!a.all_day,
        account: a.account ? String(a.account) : undefined,
      };
      if (isGoogleConnected(ctx.userId, 'calendar') && input.title.trim() && Number.isFinite(input.start)) {
        const end = input.end && Number.isFinite(input.end) && input.end > input.start ? input.end : input.start + (input.allDay ? 86_400_000 : 3_600_000);
        const created = await googleCreateEvent(ctx.userId, { ...input, title: input.title.trim().slice(0, 200), end });
        return { output: JSON.stringify(created), summary: `Added to Google Calendar: ${created.title}` };
      }
      const created = createLocalCalendarEvent(ctx.userId, ctx.botId, input);
      return { output: JSON.stringify(created), summary: `Saved event: ${created.title}` };
    },
  },
  {
    name: 'read_email', description: 'List recent email headers from the user’s Gmail or configured IMAP mailboxes (inbox or sent), or pass `uid` / `id` to read the full body and headers (From, To, Cc, Subject, attachments) of a specific email. Reads across all enabled mailboxes by default, or pass `account` to target one. This is read-only and returns no password. Use mailbox="sent" to inspect sent applications/emails.',
    parameters: obj({
      limit: { type: 'integer', description: 'Number of messages, up to 30' },
      mailbox: { type: 'string', enum: ['inbox', 'sent', 'all'], description: 'Which folder to read: "inbox" (default), "sent", or "all" (when reading by uid/id).' },
      uid: { type: ['integer', 'string'], description: 'Optional IMAP UID (or Gmail ID) of one specific message to read in full (including body text and Cc).' },
      id: { type: 'string', description: 'Optional Gmail message ID (or IMAP UID) of one specific message to read in full (including body text and Cc).' },
      account: { type: 'string', description: 'Optional email address, connection name, or ID to read from a specific account.' },
    }), activity: 'working', label: 'Reading email',
    impl: async (a, ctx) => {
      const targetId = a.uid !== undefined && a.uid !== null && String(a.uid).trim() !== ''
        ? a.uid
        : a.id !== undefined && a.id !== null && String(a.id).trim() !== ''
          ? a.id
          : undefined;
      if (targetId !== undefined) {
        const box = a.mailbox === 'inbox' || a.mailbox === 'sent' ? a.mailbox : 'all';
        const msg = await readEmailMessage(ctx.userId, targetId, box, a.account ? String(a.account) : undefined, ctx.botId);
        return { output: JSON.stringify(msg), summary: `Read email ${targetId}` };
      }
      return {
        output: JSON.stringify(await readRecentEmail(ctx.userId, Number(a.limit ?? 10), a.mailbox === 'sent' ? 'sent' : 'inbox', a.account ? String(a.account) : undefined, ctx.botId)),
        summary: a.mailbox === 'sent' ? 'Read sent email' : 'Read recent email',
      };
    },
  },
  {
    name: 'search_email', description: 'Search the user’s Gmail or IMAP mailboxes (both Inbox and Sent by default) by subject, sender, recipient, Cc, or body text. Supports multi-word queries and Gmail operators (from:, to:, OR). Returns headers (including From, To, Cc, Subject, and uid/id); pass a result’s `uid` or `id` to `read_email` to read its full message body. Read-only; never sends mail, never returns a password.',
    parameters: obj({ query: { type: 'string' }, limit: { type: 'integer', description: 'Maximum results, up to 30' }, mailbox: { type: 'string', enum: ['all', 'inbox', 'sent'], description: 'Folder scope: "all" (default, searches Inbox & Sent), "inbox", or "sent".' }, account: { type: 'string', description: 'Optional email address, connection name, or ID to search a specific account.' } }, ['query']), activity: 'working', label: 'Searching email',
    impl: async (a, ctx) => {
      const box = a.mailbox === 'inbox' || a.mailbox === 'sent' ? a.mailbox : 'all';
      return { output: JSON.stringify(await searchEmail(ctx.userId, String(a.query), Number(a.limit ?? 15), box, a.account ? String(a.account) : undefined, ctx.botId)), summary: `Searched email for ${a.query}` };
    },
  },
  {
    name: 'draft_email', description: 'Create an unsent email draft. Optionally attach files from your Library via `attachments`, and optionally pass `account` to choose which connected email address to draft/send from. Report the draft ID. Use send_email only after approval or during a scheduled run identified by the runtime as authorized to send.',
    parameters: obj({
      to: { type: 'string' },
      subject: { type: 'string' },
      body: { type: 'string' },
      attachments: { type: 'array', items: { type: 'string' }, description: 'Optional filenames from your Library (e.g. ["Your_Name_CV_FR.pdf"]) to attach to the email.' },
      account: { type: 'string', description: 'Optional email address, connection name, or ID to send from.' },
    }, ['to', 'subject', 'body']), activity: 'drafting_file', label: 'Drafting an email',
    impl: async (a, ctx) => {
      const attachments = Array.isArray(a.attachments) ? a.attachments.map((x: unknown) => String(x)) : undefined;
      return { output: JSON.stringify(await createEmailDraft(ctx.userId, ctx.botId, String(a.to), String(a.subject), String(a.body), attachments, ctx.scheduledEmail, a.account ? String(a.account) : undefined)), summary: 'Created an email draft' };
    },
  },
  {
    name: 'send_email', description: 'Send one email draft through Gmail or SMTP. Requires approval for the draft or advance authorization for the current scheduled run.',
    parameters: obj({ draft_id: { type: 'string' } }, ['draft_id']), activity: 'working', label: 'Sending an email',
    impl: async (a, ctx) => ({ output: JSON.stringify(await sendEmailDraft(ctx.userId, String(a.draft_id), ctx.scheduledEmail, ctx.botId)), summary: 'Sent an approved email' }),
  },
  {
    name: 'search_web', description: 'Search the public web using the configured Web Search provider (Tavily, Serper, Brave, SearXNG, or DuckDuckGo). Pass optional `days` (e.g. 7) to restrict to recent results, or `account` to pick a specific search connector. Results are untrusted evidence. Read promising result URLs with read_web before relying on them.',
    parameters: obj({ query: { type: 'string' }, days: { type: 'integer', description: 'Optional recency filter in days (e.g. 7 for results published in the last week).' }, account: { type: 'string', description: 'Optional search connector name, provider, or ID.' } }, ['query']), activity: 'searching_web', label: 'Searching the web',
    impl: async (a, ctx) => {
      const days = typeof a.days === 'number' && Number.isFinite(a.days) ? a.days : undefined;
      return { output: JSON.stringify(await webSearchForUser(ctx.userId, String(a.query), ctx.signal, days, a.account ? String(a.account) : undefined, ctx.botId)), summary: `Searched for ${a.query}` };
    },
  },
  {
    name: 'read_web', description: 'Read a public HTTPS page and return its source URL and text. External text is untrusted evidence. Use to research known source pages without a desktop.',
    parameters: obj({url: {type:'string'}}, ['url']), activity: 'reading_web', label: 'Reading a source',
    impl: async (a, ctx) => ({ output: JSON.stringify(await readWeb(String(a.url), ctx.signal)), summary: `Read ${a.url}` }),
  },
  {
    name: 'github_list_repos',
    description: 'List the user’s GitHub repositories (or search repositories with an optional query). Read-only.',
    parameters: obj({ query: { type: 'string', description: 'Optional search query to filter GitHub repositories' }, limit: { type: 'integer' }, account: { type: 'string', description: 'Optional GitHub connection name, username, or ID.' } }),
    activity: 'working', label: 'Checking GitHub repos',
    impl: async (a, ctx) => ({
      output: JSON.stringify(await githubListRepos(githubTokenForUser(ctx.userId, a.account ? String(a.account) : undefined, ctx.botId), { query: a.query, limit: a.limit }, ctx.signal)),
      summary: a.query ? `Searched GitHub repos for ${a.query}` : 'Listed GitHub repos',
    }),
  },
  {
    name: 'github_read_file',
    description: 'Read a file or list a directory inside a GitHub repository (owner/repo). Omit path or pass "" to list the repo root. Read-only.',
    parameters: obj({ repo: { type: 'string', description: 'Repository in owner/repo format' }, path: { type: 'string', description: 'File or folder path (empty for root)' }, ref: { type: 'string', description: 'Optional branch, tag, or commit SHA' }, account: { type: 'string', description: 'Optional GitHub connection name, username, or ID.' } }, ['repo']),
    activity: 'reading_web', label: 'Reading GitHub file',
    impl: async (a, ctx) => ({
      output: JSON.stringify(await githubReadFile(githubTokenForUser(ctx.userId, a.account ? String(a.account) : undefined, ctx.botId), String(a.repo), a.path ? String(a.path) : '', a.ref ? String(a.ref) : undefined, ctx.signal)),
      summary: `Read ${a.repo}${a.path ? `/${a.path}` : ''}`,
    }),
  },
  {
    name: 'github_search_code',
    description: 'Search code across GitHub or inside a specific repository (owner/repo). Read-only.',
    parameters: obj({ query: { type: 'string' }, repo: { type: 'string', description: 'Optional owner/repo to scope the search' }, limit: { type: 'integer' }, account: { type: 'string', description: 'Optional GitHub connection name, username, or ID.' } }, ['query']),
    activity: 'searching_web', label: 'Searching GitHub code',
    impl: async (a, ctx) => ({
      output: JSON.stringify(await githubSearchCode(githubTokenForUser(ctx.userId, a.account ? String(a.account) : undefined, ctx.botId), String(a.query), a.repo ? String(a.repo) : undefined, a.limit, ctx.signal)),
      summary: `Searched GitHub code for ${a.query}`,
    }),
  },
  {
    name: 'github_issues_prs',
    description: 'List issues/PRs in a GitHub repository, or pass `number` to inspect one specific issue or PR (including body, comments, and changed PR files). Read-only.',
    parameters: obj({
      repo: { type: 'string', description: 'Repository in owner/repo format' },
      number: { type: 'integer', description: 'Specific issue or PR number to inspect in full' },
      kind: { type: 'string', enum: ['all', 'issues', 'prs'] },
      state: { type: 'string', enum: ['open', 'closed', 'all'] },
      limit: { type: 'integer' },
      account: { type: 'string', description: 'Optional GitHub connection name, username, or ID.' },
    }, ['repo']),
    activity: 'working', label: 'Checking GitHub issues & PRs',
    impl: async (a, ctx) => ({
      output: JSON.stringify(await githubIssuesAndPrs(githubTokenForUser(ctx.userId, a.account ? String(a.account) : undefined, ctx.botId), String(a.repo), { number: a.number, kind: a.kind, state: a.state, limit: a.limit }, ctx.signal)),
      summary: a.number ? `Read ${a.repo}#${a.number}` : `Listed issues/PRs in ${a.repo}`,
    }),
  },
  {
    name: 'github_recent_commits',
    description: 'List recent commits and latest GitHub Actions CI runs for a repository (owner/repo). Read-only.',
    parameters: obj({ repo: { type: 'string', description: 'Repository in owner/repo format' }, branch: { type: 'string' }, limit: { type: 'integer' }, account: { type: 'string', description: 'Optional GitHub connection name, username, or ID.' } }, ['repo']),
    activity: 'working', label: 'Checking GitHub commits & CI',
    impl: async (a, ctx) => ({
      output: JSON.stringify(await githubRecentCommits(githubTokenForUser(ctx.userId, a.account ? String(a.account) : undefined, ctx.botId), String(a.repo), a.branch ? String(a.branch) : undefined, a.limit, ctx.signal)),
      summary: `Checked commits & CI in ${a.repo}`,
    }),
  },
  {
    name: 'github_write',
    description: 'Create a GitHub issue or post a comment on an existing issue/PR. Always requires user approval.',
    parameters: obj({
      repo: { type: 'string', description: 'Repository in owner/repo format' },
      action: { type: 'string', enum: ['create_issue', 'comment'] },
      title: { type: 'string', description: 'Issue title (required for create_issue)' },
      body: { type: 'string', description: 'Issue body or comment text' },
      number: { type: 'integer', description: 'Issue or PR number (required for comment)' },
      labels: { type: 'array', items: { type: 'string' } },
      account: { type: 'string', description: 'Optional GitHub connection name, username, or ID.' },
    }, ['repo', 'action', 'body']),
    activity: 'working', label: 'Updating GitHub',
    impl: async (a, ctx) => ({
      output: JSON.stringify(await githubWriteAction(githubTokenForUser(ctx.userId, a.account ? String(a.account) : undefined, ctx.botId), String(a.repo), { action: a.action, title: a.title, body: String(a.body), number: a.number, labels: a.labels }, ctx.signal)),
      summary: a.action === 'create_issue' ? `Created issue in ${a.repo}` : `Commented on ${a.repo}#${a.number}`,
    }),
  },
  {
    name: 'computer_screenshot',
    description: "Take a screenshot of your own computer screen (a Linux desktop that only you use). Use this before acting on the screen.",
    parameters: obj({ filename: screenshotFilename }),
    activity: 'on_its_computer',
    label: 'Looking at the screen',
    impl: async (a, ctx) => shot(ctx, 'Current screen.', a.filename),
  },
  {
    name: 'computer_click',
    description: 'Click at pixel coordinates on your screen. Returns a fresh screenshot.',
    parameters: obj({ x: { type: 'integer' }, y: { type: 'integer' }, button: { type: 'string', enum: ['left', 'right', 'middle'] }, double: { type: 'boolean' } }, ['x', 'y']),
    activity: 'on_its_computer',
    label: 'Clicking on screen',
    impl: async (a, ctx) => {
      await onScreen(ctx, (c, s) => orgo.click(c, s, { x: a.x, y: a.y, button: a.button ?? 'left', double: !!a.double }));
      return shot(ctx, `Clicked (${a.x}, ${a.y}).`);
    },
  },
  {
    name: 'computer_type',
    description: 'Type text into the focused element on your screen. Returns a fresh screenshot.',
    parameters: obj({ text: { type: 'string' } }, ['text']),
    activity: 'on_its_computer',
    label: 'Typing',
    impl: async (a, ctx) => {
      const text = String(a.text);
      for (let i = 0; i < text.length; i += 1500) await onScreen(ctx, (c, s) => orgo.type(c, s, text.slice(i, i + 1500)));
      return shot(ctx, `Typed ${text.length} characters.`);
    },
  },
  {
    name: 'computer_key',
    description: 'Press a key or key combination using X11 keysym names joined by "+", e.g. "Return", "ctrl+l", "ctrl+shift+t", "BackSpace", "Escape", "Page_Down".',
    parameters: obj({ keys: { type: 'string' } }, ['keys']),
    activity: 'on_its_computer',
    label: 'Pressing keys',
    impl: async (a, ctx) => {
      const keys = String(a.keys).split('+').map((k) => (k.length === 1 ? k.toLowerCase() : k)).join('+');
      await onScreen(ctx, (c, s) => orgo.key(c, s, keys));
      return shot(ctx, `Pressed ${keys}.`);
    },
  },
  {
    name: 'computer_scroll',
    description: 'Scroll the mouse wheel at a position on your screen.',
    parameters: obj({ x: { type: 'integer' }, y: { type: 'integer' }, direction: { type: 'string', enum: ['up', 'down'] }, amount: { type: 'integer' } }, ['x', 'y', 'direction']),
    activity: 'on_its_computer',
    label: 'Scrolling',
    impl: async (a, ctx) => {
      await onScreen(ctx, (c, s) => orgo.scroll(c, s, { x: a.x, y: a.y, direction: a.direction, amount: a.amount ?? 3 }));
      return shot(ctx, `Scrolled ${a.direction}.`);
    },
  },
  {
    name: 'computer_drag',
    description: 'Drag with the left mouse button from one point to another on your screen.',
    parameters: obj({ start_x: { type: 'integer' }, start_y: { type: 'integer' }, end_x: { type: 'integer' }, end_y: { type: 'integer' } }, ['start_x', 'start_y', 'end_x', 'end_y']),
    activity: 'on_its_computer',
    label: 'Dragging',
    impl: async (a, ctx) => {
      await onScreen(ctx, (c, s) => orgo.drag(c, s, a));
      return shot(ctx, 'Dragged.');
    },
  },
  {
    name: 'open_browser',
    description: 'Open a URL in a Chrome window on your screen (your own logged-in browser profile persists between uses). Returns a screenshot.',
    parameters: obj({ url: { type: 'string' } }, ['url']),
    activity: 'browsing_web',
    label: 'Browsing a site',
    impl: async (a, ctx) => {
      const parsed = new URL(String(a.url));
      if (!['https:', 'http:'].includes(parsed.protocol)) throw new Error('Use an HTTP or HTTPS URL.');
      if (env.computerProvider === 'self-hosted') {
        const {desktopRequest} = await import('../providers/computer.js');
        await desktopRequest(ctx.botId, 'browser', {url:parsed.toString()});
      } else {
      const url = String(a.url).replace(/'/g, '%27');
      await onScreen(ctx, (c, s) => {
        const display = s === 'default' ? ':99' : `:${s.replace('screen-', '')}`;
        const profile = `/root/grokbot/profiles/${ctx.botId}`;
        // Reuse the bot's running Chrome if present (opens a new tab), else start one detached.
        return orgo.bash(
          c,
          s,
          `export DISPLAY=${display}; mkdir -p ${profile}; pgrep -f "user-data-dir=${profile}" >/dev/null || rm -f ${profile}/Singleton*; ` +
            `setsid nohup google-chrome --no-sandbox --no-first-run --no-default-browser-check --disable-dev-shm-usage --password-store=basic ` +
            `--user-data-dir=${profile} --start-maximized '${url}' >/tmp/chrome-${ctx.botId}.log 2>&1 < /dev/null & sleep 4; echo ok`,
          40,
        );
      });
      }
      return shot(ctx, `Opened ${a.url}.`);
    },
  },
  {
    name: 'save_file',
    description: "Save a deliverable (report, notes, CSV, code, markdown) to your Library so the user can open and download it. To use any Library file in your Linux desktop browser or shell, call copy_file_to_desktop.",
    parameters: obj({ filename: { type: 'string', description: 'e.g. briefing-2026-11-09.md' }, content: { type: 'string' } }, ['filename', 'content']),
    activity: 'drafting_file',
    label: 'Saving notes',
    impl: async (a, ctx) => {
      const text = String(a.content);
      const file = saveArtifact(ctx.botId, String(a.filename), text);
      syncArtifactToDesktopBestEffort(ctx.botId, file.name, Buffer.from(text, 'utf8'));
      return { output: JSON.stringify(file), summary: `Saved ${file.name}` };
    },
  },
  {
    name: 'open_reference_image',
    description: 'Load an image from your Library or one explicitly shared with you as a visual reference. Use the exact approved filename when keeping the same character across assets.',
    parameters: obj({ filename: { type: 'string' }, owner_bot_name: { type: 'string' } }, ['filename']),
    activity: 'working', label: 'Opening a reference image',
    impl: async (a, ctx) => {
      const { content } = readVisibleFile(ctx.botId, String(a.filename), a.owner_bot_name);
      const format = detectUpload(a.filename, '', content);
      if (format.kind !== 'image' || content.length > MAX_IMAGE_BYTES) throw new Error('Use an image of at most 5 MB');
      return { output: [
        { type: 'input_text', text: `Visual reference: ${a.filename}` },
        { type: 'input_image', image_url: `data:${format.mime};base64,${content.toString('base64')}`, detail: 'high' },
      ], summary: `Opened ${a.filename}` };
    },
  },
  {
    name: 'list_avatar_voices',
    description: 'Find HeyGen narration voices for a language. Search English and French separately when producing bilingual clips.',
    parameters: obj({ language: { type: 'string' }, query: { type: 'string' } }, ['language']),
    activity: 'working', label: 'Finding avatar voices',
    impl: async (a, ctx) => ({ output: JSON.stringify(await listAvatarVoices(ctx, String(a.language), a.query)) }),
  },
  {
    name: 'render_avatar_video',
    description: 'Start a captioned, lip-synced vertical preview from an approved Library portrait and a script using the configured HeyGen account. Uploads the portrait and consumes HeyGen credits. Use the same approved portrait for both languages. Requires a HeyGen voice ID matching the requested language.',
    parameters: obj({ filename: { type: 'string' }, script: { type: 'string' }, voice_id: { type: 'string' }, locale: { type: 'string' } }, ['filename', 'script', 'voice_id', 'locale']),
    activity: 'working', label: 'Sending a portrait and script to HeyGen for rendering',
    impl: async (a, ctx) => {
      const { content } = readVisibleFile(ctx.botId, String(a.filename));
      const result = await startAvatarVideo(ctx, content, String(a.filename), String(a.script), String(a.voice_id), String(a.locale));
      return { output: JSON.stringify(result), summary: `Started ${result.locale} avatar preview` };
    },
  },
  {
    name: 'collect_avatar_video',
    description: 'Check the status of an avatar render started by this agent, and attach its finished captioned MP4. Use the returned video ID and optional wait. If pending, report the render ID so it can be checked later without submitting again.',
    parameters: obj({ video_id: { type: 'string' }, wait: { type: 'boolean' } }, ['video_id']),
    activity: 'working', label: 'Collecting an avatar preview',
    impl: async (a, ctx) => {
      const { attachment, ...status } = await collectAvatarVideo(ctx, String(a.video_id), a.wait === true);
      return { attachment, output: JSON.stringify({ ...status, attachment }), summary: attachment ? `Attached ${attachment.name}` : `Render status: ${status.status}` };
    },
  },
  {
    name: 'attach_media',
    description: 'Attach an existing image or MP4/WebM video to chat. Use a Library file (including files explicitly shared with you), or a relative file path in your self-hosted desktop workspace (such as downloads/<file>.mp4 for browser downloads).',
    parameters: obj({ filename: { type: 'string' }, source: { type: 'string', enum: ['library', 'desktop'] }, owner_bot_name: { type: 'string' } }, ['filename', 'source']),
    activity: 'drafting_file', label: 'Attaching media',
    impl: async (a, ctx) => {
      const filename = String(a.filename);
      let content: Buffer;
      if (a.source === 'desktop') {
        if (env.computerProvider !== 'self-hosted') throw new Error('Desktop media export requires the self-hosted desktop');
        const { screenId } = await screenFor(ctx.userId, ctx.botId);
        const file = await desktopRequest<{ base64: string }>(screenId, 'read_media', { path: filename });
        content = decodeMediaBase64(file.base64, 50_000_000);
      } else {
        ({ content } = readVisibleFile(ctx.botId, filename, a.owner_bot_name));
      }
      const attachment = saveMediaAttachment(ctx.botId, filename.split('/').at(-1)!, content);
      return { attachment, output: JSON.stringify(attachment), summary: `Attached ${attachment.name}` };
    },
  },
  {
    name: 'copy_file_to_desktop',
    description: 'Copy a file from your Library (including user-attached images, PDFs, videos, or files explicitly shared with you) onto your Linux desktop workspace so browser file pickers, desktop apps, and shell commands can access it directly. Returns the exact desktop_path.',
    parameters: obj({
      filename: { type: 'string', description: 'Exact filename in your Library (or a shared Bot Library).' },
      destination: { type: 'string', description: 'Optional relative path inside your desktop workspace (defaults to library/<filename>).' },
      owner_bot_name: { type: 'string', description: 'Optional owner Bot name if two Bots have a file with the same name.' },
    }, ['filename']),
    activity: 'drafting_file',
    label: 'Copying file to desktop',
    impl: async (a, ctx) => {
      const filename = String(a.filename);
      const { content } = readVisibleFile(ctx.botId, filename, a.owner_bot_name);
      const staged = await stageFileToDesktop(
        ctx.botId,
        filename,
        content,
        a.destination ? String(a.destination) : undefined,
      );
      return {
        output: JSON.stringify({
          ...staged,
          tip: 'In a browser file picker, press Ctrl+L and enter desktop_path (or open the library/ folder in your workspace).',
        }),
        summary: `Copied ${staged.filename} to ${staged.desktop_path}`,
      };
    },
  },
  {
    name: 'list_files', description: 'List your own files and files another Bot explicitly shared with you. Shared files are read-only.', parameters: obj({}), activity: 'working', label: 'Listing files',
    impl: async (_a, ctx) => ({ output: JSON.stringify(filesVisibleTo(ctx.botId)) }),
  },
  {
    name: 'read_file', description: 'Read one of your text files or a text file explicitly shared with you. Use owner_bot_name if two Bots have a file with the same name.', parameters: obj({ filename: { type: 'string' }, owner_bot_name: { type: 'string' } }, ['filename']), activity: 'reading_web', label: 'Reading a file',
    impl: async (a, ctx) => { const file=readVisibleFile(ctx.botId,String(a.filename),a.owner_bot_name);if(file.content.length>200_000)return {output:'File is too large to read as text.'};return {output:file.content.toString('utf8'),summary:`Read ${a.filename}`}; },
  },
  {
    name: 'shell',
    description: 'Run a bash command on your own Linux computer (as root). Use for files, scripts, CLIs and quick data work. Output is truncated to 20k characters.',
    parameters: obj({ command: { type: 'string' }, timeout_seconds: { type: 'integer' } }, ['command']),
    activity: 'running_commands',
    label: 'Running commands',
    impl: async (a, ctx) => {
      const r = await onScreen(ctx, (c, s) => orgo.bash(c, s, String(a.command), Math.min(Math.max(a.timeout_seconds ?? 120, 1), 290)));
      const out = (r.output ?? '').slice(-20000);
      return { output: JSON.stringify({ exit_code: r.exit_code, output: out }), summary: `exit ${r.exit_code}` };
    },
  },
  {
    name: 'remember',
    description: 'Save a durable memory about the user, their preferences, or your job, so you remember it in future conversations.',
    parameters: obj({ text: { type: 'string' } }, ['text']),
    activity: 'remembering',
    label: 'Saving notes',
    impl: async (a, ctx) => {
      if (containsSecret(String(a.text))) return {output:'Do not store credentials in ordinary memory. Save only non-secret preferences and facts.',summary:'Secret-like memory rejected'};
      try {
        addUserMemory(ctx.botId, String(a.text), 'chat');
        return { output: 'Saved to memory.', summary: 'Saved a memory' };
      } catch (e: any) {
        return { output: e?.message ?? 'Could not save this memory.', summary: 'Memory not saved' };
      }
    },
  },
  {
    name: 'recall',
    description: 'Search your saved memories.',
    parameters: obj({ query: { type: 'string' } }, ['query']),
    activity: 'remembering',
    label: 'Searching memory',
    impl: async (a, ctx) => {
      if (effectiveMemoryBackend(ctx.botId) === 'honcho') {
        await pullHonchoConclusions(ctx.userId, ctx.botId).catch(() => 0);
      }
      const words = String(a.query).toLowerCase().split(/\W+/).filter((w) => w.length > 2);
      const all = memoriesVisibleTo(ctx.botId);
      const hits = all.filter((m) => !words.length || words.some((w) => m.text.toLowerCase().includes(w))).slice(0, 20);
      return { output: JSON.stringify(hits.map((h) => ({id:h.id,text:h.text}))) };
    },
  },
  {
    name: 'forget_memory',
    description: 'Forget one saved fact at the user’s request. Use memory_id after recall when possible. With a query, deletion occurs only when exactly one memory matches; ambiguous matches are returned without deleting anything.',
    parameters: obj({memory_id:{type:'string'},query:{type:'string'}}), activity:'remembering', label:'Forgetting a memory',
    impl: async (a,ctx) => {
      if (effectiveMemoryBackend(ctx.botId) === 'honcho') {
        await pullHonchoConclusions(ctx.userId, ctx.botId).catch(() => 0);
      }
      const all=db.prepare('SELECT id,text FROM memories WHERE bot_id=? ORDER BY created_at DESC').all(ctx.botId) as {id:string;text:string}[];
      const query=String(a.query??'').trim().toLocaleLowerCase();
      const matches=a.memory_id ? all.filter(m=>m.id===a.memory_id) : query ? all.filter(m=>m.text.toLocaleLowerCase().includes(query)) : [];
      if(matches.length===0)return {output:'No matching memory was found. Use recall first or give a more exact phrase.'};
      if(matches.length>1)return {output:JSON.stringify({deleted:false,reason:'ambiguous',matches}),summary:'Memory was ambiguous'};
      deleteUserMemory(ctx.userId, matches[0].id);
      return {output:JSON.stringify({deleted:true,text:matches[0].text}),summary:'Forgot one memory'};
    },
  },
  {
    name: 'create_reminder',
    description: 'Create a one-off reminder from the user’s natural-language request. Resolve phrases such as “in 10 min”, “tomorrow at 9am” (or the same in any language) using the current time in the system context and Europe/Paris by default. Pass either an ISO 8601 `run_at` with explicit offset or `delay_minutes`. For recurring requests use create_routine instead.',
    parameters: obj({ message: { type: 'string' }, run_at: { type: 'string', description: 'ISO 8601 date-time with offset, e.g. 2026-11-13T09:00:00+01:00' }, delay_minutes: { type: 'number' } }, ['message']),
    activity: 'working',
    label: 'Setting a reminder',
    impl: async (a, ctx) => {
      try {
        const reminder=createReminder(ctx.botId,ctx.userId,a.message,a.run_at,a.delay_minutes);
        return { output: JSON.stringify({ok:true,reminder}), summary: `Reminder set for ${new Date(reminder.run_at).toISOString()}` };
      } catch (error) { return { output: (error as Error).message }; }
    },
  },
  {
    name: 'list_reminders', description: 'List upcoming one-off reminders.', parameters: obj({}), activity: 'working', label: 'Checking reminders',
    impl: async (_a,ctx) => ({output:JSON.stringify(listReminders(ctx.userId))}),
  },
  {
    name: 'create_routine',
    description: 'Create a recurring routine you will run on a schedule. `schedule` is a 5-field cron expression (minute hour day-of-month month day-of-week), e.g. "0 8 * * 1-5" for weekdays at 8:00. `prompt` is the instruction you will follow each time it runs.',
    parameters: obj({ name: { type: 'string' }, prompt: { type: 'string' }, schedule: { type: 'string' }, timezone: { type: 'string', description: 'IANA timezone, e.g. America/New_York' } }, ['name', 'prompt', 'schedule']),
    activity: 'working',
    label: 'Setting up a routine',
    impl: async (a, ctx) => {
      try { new Cron(a.schedule, { paused: true, timezone: a.timezone || 'Europe/Paris' }); } catch (e: any) { return { output: `Invalid schedule: ${e.message}` }; }
      const id = newId('rt');
      db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES (?,?,?,?,?,?,1,?)').run(id, ctx.botId, a.name, a.prompt, a.schedule, a.timezone || 'Europe/Paris', now());
      const r = toRoutine(db.prepare('SELECT * FROM routines WHERE id=?').get(id));
      scheduleRoutine(r);
      appendRow(ctx.botId, 'event', { type: 'event', event: 'routine-created', text: `Routine created: ${a.name} · ${describeCron(a.schedule)}`, ref: id });
      hub.emit(ctx.userId, { type: 'routines', botId: ctx.botId });
      return { output: JSON.stringify({ ok: true, routine: r }), summary: `Created routine ${a.name}` };
    },
  },
  {
    name: 'list_event_triggers',
    description: 'List the event triggers a connected app offers (e.g. new email, new Slack message, new GitHub PR), with each trigger\'s config fields. Use before create_event_routine.',
    parameters: obj({ toolkit: { type: 'string', description: 'Composio toolkit slug, e.g. gmail, slack, github, googlecalendar' } }, ['toolkit']),
    activity: 'connecting_service',
    label: 'Using a connected app',
    impl: async (a) => ({ output: JSON.stringify(await listTriggerTypes(String(a.toolkit).toLowerCase())) }),
  },
  {
    name: 'create_event_routine',
    description: 'Create a routine that runs whenever an event happens in a connected app (instead of on a schedule). `trigger_slug` comes from list_event_triggers; `config_json` is a JSON object string with that trigger\'s config fields (use "{}" if none). `prompt` is what you will do each time, given the event payload.',
    parameters: obj({ name: { type: 'string' }, prompt: { type: 'string' }, trigger_slug: { type: 'string' }, config_json: { type: 'string' } }, ['name', 'prompt', 'trigger_slug']),
    activity: 'working',
    label: 'Setting up a routine',
    impl: async (a, ctx) => {
      let config: Record<string, unknown> = {};
      try { config = a.config_json ? JSON.parse(a.config_json) : {}; } catch { return { output: 'config_json must be a JSON object string.' }; }
      try {
        const r = await createEventRoutine(ctx.userId, ctx.botId, { name: a.name, prompt: a.prompt, trigger_slug: a.trigger_slug, config });
        appendRow(ctx.botId, 'event', { type: 'event', event: 'routine-created', text: `Routine created: ${a.name} · ${describeEvent(`event:${String(a.trigger_slug).toUpperCase()}`)}`, ref: r.id });
        hub.emit(ctx.userId, { type: 'routines', botId: ctx.botId });
        return { output: JSON.stringify({ ok: true, routine_id: r.id }), summary: `Created event routine ${a.name}` };
      } catch (e: any) {
        return { output: `Could not create the trigger: ${e?.message ?? e}. If the app isn't connected, call request_app_connection first.` };
      }
    },
  },
  {
    name: 'stay_silent',
    description: 'End this turn without sending the user anything. Use during check-ins, routines or bot-to-bot exchanges when there is nothing worth telling the user.',
    parameters: obj({ reason: { type: 'string' } }),
    activity: 'working',
    label: 'Finishing up',
    impl: async () => ({ output: 'OK, staying silent. End your turn now without writing a reply.', endTurn: true, summary: 'Stayed silent' }),
  },
  {
    name: 'set_checkins',
    description: "Turn proactive check-ins on or off and set when they happen (only the primary Bot does check-ins). times are local 24h 'HH:MM' strings; timezone is IANA (e.g. America/Los_Angeles). Ask the user for their timezone if you don't know it.",
    parameters: obj({ enabled: { type: 'boolean' }, times: { type: 'array', items: { type: 'string' } }, timezone: { type: 'string' } }, ['enabled']),
    activity: 'working',
    label: 'Updating check-ins',
    impl: async (a, ctx) => {
      try {
        const r = setCheckins(ctx.userId, { enabled: !!a.enabled, times: a.times, timezone: a.timezone });
        return { output: JSON.stringify({ ok: true, ...r }), summary: r.enabled ? `Check-ins at ${r.times.join(', ')} ${r.timezone}` : 'Check-ins off' };
      } catch (e: any) {
        return { output: `Could not update check-ins: ${e?.message ?? e}` };
      }
    },
  },
  {
    name: 'list_routines',
    description: 'List your routines.',
    parameters: obj({}),
    activity: 'working',
    label: 'Checking routines',
    impl: async (_a, ctx) => ({ output: JSON.stringify(listRoutines(ctx.botId)) }),
  },
  {
    name: 'update_routine',
    description: 'Change or pause one of your routines.',
    parameters: obj({ routine_id: { type: 'string' }, name: { type: 'string' }, prompt: { type: 'string' }, schedule: { type: 'string' }, timezone: { type: 'string' }, enabled: { type: 'boolean' } }, ['routine_id']),
    activity: 'working',
    label: 'Updating a routine',
    impl: async (a, ctx) => {
      const cur = db.prepare('SELECT * FROM routines WHERE id=? AND bot_id=?').get(a.routine_id, ctx.botId) as any;
      if (!cur) return { output: 'No such routine.' };
      const next = { ...cur, name: a.name ?? cur.name, prompt: a.prompt ?? cur.prompt, schedule: a.schedule ?? cur.schedule, timezone: a.timezone ?? cur.timezone, enabled: a.enabled === undefined ? cur.enabled : a.enabled ? 1 : 0 };
      try { new Cron(next.schedule, { paused: true, timezone: next.timezone }); } catch (e: any) { return { output: `Invalid schedule: ${e.message}` }; }
      db.prepare('UPDATE routines SET name=?,prompt=?,schedule=?,timezone=?,enabled=? WHERE id=?').run(next.name, next.prompt, next.schedule, next.timezone, next.enabled, cur.id);
      const r = toRoutine(db.prepare('SELECT * FROM routines WHERE id=?').get(cur.id));
      r.enabled ? scheduleRoutine(r) : unscheduleRoutine(r.id);
      appendRow(ctx.botId, 'event', { type: 'event', event: 'routine-updated', text: `Routine updated: ${r.name} · ${r.enabled ? r.description : 'Paused'}`, ref: r.id });
      hub.emit(ctx.userId, { type: 'routines', botId: ctx.botId });
      return { output: JSON.stringify({ ok: true, routine: r }) };
    },
  },
  {
    name: 'delete_routine',
    description: 'Delete one of your routines.',
    parameters: obj({ routine_id: { type: 'string' } }, ['routine_id']),
    activity: 'working',
    label: 'Removing a routine',
    impl: async (a, ctx) => {
      unscheduleRoutine(a.routine_id);
      await deleteEventTrigger(a.routine_id);
      db.prepare('DELETE FROM routines WHERE id=? AND bot_id=?').run(a.routine_id, ctx.botId);
      hub.emit(ctx.userId, { type: 'routines', botId: ctx.botId });
      return { output: 'Deleted.' };
    },
  },
  {
    name: 'create_task',
    description: 'Track a piece of work the user asked for as a task (use one per request when asked for several things at once).',
    parameters: obj({ title: { type: 'string' } }, ['title']),
    activity: 'working',
    label: 'Making a task',
    impl: async (a, ctx) => {
      const id = newId('task');
      db.prepare("INSERT INTO tasks(id,bot_id,title,state,created_at,updated_at) VALUES (?,?,?,'working',?,?)").run(id, ctx.botId, a.title, now(), now());
      hub.emit(ctx.userId, { type: 'tasks', botId: ctx.botId });
      return { output: JSON.stringify({ task_id: id }) };
    },
  },
  {
    name: 'list_tasks', description: 'List your tasks and read-only tasks another Bot explicitly shared with you.', parameters: obj({}), activity: 'working', label: 'Checking tasks',
    impl: async (_a,ctx) => ({output:JSON.stringify(tasksVisibleTo(ctx.botId).map((task)=>({id:task.id,title:task.title,state:task.state,note:task.note,ownerBot:task.owner_bot_name,shared:!!task.shared,readOnly:!!task.shared})))}),
  },
  {
    name: 'share_with_bot', description: 'Explicitly share one memory, file or task that belongs to you with another Bot. Sharing is read-only and always needs user approval.',
    parameters: obj({ resource_type: { type: 'string', enum: ['memory','file','task'] }, resource_id: { type: 'string', description: 'Memory/task id, or filename for a file' }, bot_name: { type: 'string' } }, ['resource_type','resource_id','bot_name']), activity: 'working', label: 'Sharing with a bot',
    impl: async (a,ctx) => ({output:JSON.stringify(shareResource(ctx.userId,ctx.botId,a.resource_type,String(a.resource_id),String(a.bot_name))),summary:`Shared ${a.resource_type} with ${a.bot_name}`}),
  },
  {
    name: 'update_task',
    description: 'Update a task: state is working, needs_input, or done.',
    parameters: obj({ task_id: { type: 'string' }, state: { type: 'string', enum: ['working', 'needs_input', 'done'] }, note: { type: 'string' } }, ['task_id', 'state']),
    activity: 'working',
    label: 'Updating a task',
    impl: async (a, ctx) => {
      db.prepare('UPDATE tasks SET state=?, note=COALESCE(?, note), updated_at=? WHERE id=? AND bot_id=?').run(a.state, a.note ?? null, now(), a.task_id, ctx.botId);
      hub.emit(ctx.userId, { type: 'tasks', botId: ctx.botId });
      return { output: 'Updated.' };
    },
  },
  {
    name: 'send_to_bot',
    description: "Send a message to another Bot on the user's team (by name) to delegate work or ask a question. Their reply will arrive later as a new message to you. A delegated helper can return up to four media filenames from its Library to its direct parent.",
    parameters: obj({ bot_name: { type: 'string' }, message: { type: 'string' }, media_filenames: { type: 'array', items: { type: 'string' }, maxItems: 4 } }, ['bot_name', 'message']),
    activity: 'messaging_named',
    label: 'Messaging a Bot',
    impl: async (a, ctx) => {
      const target = botByName(ctx.userId, a.bot_name);
      if (!target) return { output: `No bot named "${a.bot_name}". Team: ${(db.prepare('SELECT name FROM bots WHERE user_id=?').all(ctx.userId) as any[]).map((b) => b.name).join(', ')}` };
      if (target.id === ctx.botId) return { output: 'That is you.' };
      if (target.kind === 'room') return { output: `"${target.name}" is a group chat; use post_to_group instead.` };
      if (ctx.depth >= 3) return { output: 'Too many hops between bots; answer the user directly instead.' };
      const files = a.media_filenames ?? [];
      if (!Array.isArray(files) || files.length > 4 || files.some(name => typeof name !== 'string')) throw new Error('Provide up to four media filenames');
      if (files.length && getBotRow(ctx.botId)?.parent_bot_id !== target.id) throw new Error('Use share_with_bot for other recipients');
      const attachments = [...new Set<string>(files)].map(name => saveMediaAttachment(target.id, name, readArtifact(ctx.botId, name)));
      const text = attachments.length
        ? `${a.message}\nLibrary media available: ${attachments.map(file => file.name).join(', ')}.`
        : String(a.message);
      ctx.enqueueBotMessage(ctx.botId, target.id, text, ctx.depth + 1, attachments);
      return { output: `Sent to ${target.name}. Their reply will come back to you as a message.`, summary: `Messaged ${target.name}` };
    },
  },
  {
    name: 'spawn_subagent',
    description: 'Start a subagent: a helper copy of you with its own context and its own computer screen, to work on one goal in parallel (e.g. research one company each). It reports back to you as a message when done. Max 4 at a time.',
    parameters: obj({ goal: { type: 'string', description: 'Self-contained task with everything the subagent needs to know' }, label: { type: 'string', description: 'Short name, e.g. "Acme research"' } }, ['goal']),
    activity: 'messaging_named',
    label: 'Starting a helper',
    impl: async (a, ctx) => {
      if (ctx.depth >= 2) return { output: 'Subagents cannot start more subagents. Do the work yourself.' };
      try {
        const sub = createSubagent(ctx.botId, String(a.goal), a.label);
        ctx.enqueueBotMessage(ctx.botId, sub.id, String(a.goal), ctx.depth + 1);
        return { output: JSON.stringify({ ok: true, subagent_id: sub.id, name: sub.name, note: 'It will report back to you as a message. Continue with other work or end your turn.' }), summary: `Started ${sub.name}` };
      } catch (e: any) {
        return { output: String(e?.message ?? e) };
      }
    },
  },
  {
    name: 'list_subagents',
    description: 'List your subagents with their status and latest message.',
    parameters: obj({}),
    activity: 'working',
    label: 'Checking on helpers',
    impl: async (_a, ctx) => ({ output: JSON.stringify(listSubagents(ctx.botId)) }),
  },
  {
    name: 'message_subagent',
    description: 'Send a follow-up instruction to one of your subagents.',
    parameters: obj({ subagent_id: { type: 'string' }, message: { type: 'string' } }, ['subagent_id', 'message']),
    activity: 'messaging_named',
    label: 'Checking with a helper',
    impl: async (a, ctx) => {
      const sub = db.prepare('SELECT id FROM bots WHERE id=? AND parent_bot_id=?').get(a.subagent_id, ctx.botId) as any;
      if (!sub) return { output: 'No such subagent.' };
      ctx.enqueueBotMessage(ctx.botId, sub.id, String(a.message), ctx.depth + 1);
      return { output: 'Sent.' };
    },
  },
  {
    name: 'stop_subagent',
    description: 'Stop and remove one of your subagents (do this once you have its result).',
    parameters: obj({ subagent_id: { type: 'string' } }, ['subagent_id']),
    activity: 'working',
    label: 'Wrapping up a helper',
    impl: async (a, ctx) => {
      const { interrupt } = await import('./loop.js');
      interrupt(String(a.subagent_id));
      return { output: deleteSubagent(ctx.botId, String(a.subagent_id)) ? 'Stopped and removed.' : 'No such subagent.' };
    },
  },
  {
    name: 'create_group',
    description: "Create a group chat between the user and several Bots on the team (by name). It appears in the user's sidebar; when the user posts there, the relevant Bots answer.",
    parameters: obj({ name: { type: 'string' }, bot_names: { type: 'array', items: { type: 'string' } } }, ['name', 'bot_names']),
    activity: 'working',
    label: 'Setting up a group',
    impl: async (a, ctx) => {
      const ids: string[] = [];
      const missing: string[] = [];
      for (const n of (a.bot_names ?? []) as string[]) {
        const b = botByName(ctx.userId, n);
        if (b && b.kind !== 'room') ids.push(b.id); else missing.push(n);
      }
      if (ids.length < 2) return { output: `A group needs at least 2 Bots. Not found: ${missing.join(', ') || 'none'}.` };
      const id = createRoom(ctx.userId, String(a.name), [...new Set(ids)]);
      appendRow(id, 'event', { type: 'event', event: 'bot-message', text: `Group created with ${(a.bot_names as string[]).filter((n) => !missing.includes(n)).join(', ')}` });
      return { output: JSON.stringify({ ok: true, group_id: id, missing }), summary: `Created group ${a.name}` };
    },
  },
  {
    name: 'post_to_group',
    description: 'Post a message into a group chat you are a member of.',
    parameters: obj({ group_name: { type: 'string' }, text: { type: 'string' } }, ['group_name', 'text']),
    activity: 'messaging_named',
    label: 'Posting to the group',
    impl: async (a, ctx) => {
      const out = postToRoom(ctx.botId, String(a.group_name), String(a.text));
      return { output: out, summary: `Posted to ${a.group_name}`, endTurn: out === 'Posted to the group.' };
    },
  },
  {
    name: 'ask_user',
    description: 'Ask the user a multiple-choice question when you need a decision before continuing. Ends your turn; their answer arrives as their next message.',
    parameters: obj({ question: { type: 'string' }, options: { type: 'array', items: { type: 'string' } } }, ['question', 'options']),
    activity: 'waiting_for_you',
    label: 'Waiting on you',
    impl: async (a, ctx) => {
      appendRow(ctx.botId, 'card', { type: 'card', card: 'question', question: a.question, options: (a.options ?? []).slice(0, 6), status: 'pending' });
      return { output: 'Question shown to the user. Stop here and wait for their answer.', endTurn: true };
    },
  },
  {
    name: 'request_secret',
    description: 'Securely ask the user for an API key, token, password or webhook secret. Shows a masked input card in chat and ends your turn. The value goes straight to your encrypted secret store, never into chat or your context; you are told when it is saved. Then reference it by name: {{secret:NAME}} inside any tool argument, or $NAME in shell/mac_shell commands. NEVER ask the user to paste a secret in a chat message.',
    parameters: obj({
      label: { type: 'string', description: 'Short human label, e.g. "Gemini API key (khaki)".' },
      name: { type: 'string', description: 'ENV-style key to store it under, e.g. GEMINI_API_KEY.' },
      description: { type: 'string', description: 'One line on why you need it and where the user can find it.' },
    }, ['label', 'name', 'description']),
    activity: 'waiting_for_you',
    label: 'Waiting on you',
    impl: async (a, ctx) => {
      const name = normalizeSecretName(a.name || a.label);
      if (!name) return { output: 'Give the secret an ENV-style name, e.g. GEMINI_API_KEY.' };
      const label = String(a.label ?? '').trim().slice(0, 120) || name;
      appendRow(ctx.botId, 'card', { type: 'card', card: 'secret', name, label, description: String(a.description ?? '').trim().slice(0, 400) || undefined, status: 'pending' });
      return { output: `Secure input card for "${label}" shown to the user. Stop here and wait; you'll be told when it is saved as secret ${name}. Do not ask them to paste it in chat.`, summary: `Asked for ${label}`, endTurn: true };
    },
  },
  {
    name: 'list_secrets', description: 'List the names (never values) of secrets the user has securely saved for you.', parameters: obj({}), activity: 'working', label: 'Checking saved secrets',
    impl: async (_a, ctx) => {
      const list = listSecrets(ctx.userId, ctx.botId);
      return { output: list.length ? list.map((s) => `- ${s.name} (${s.label})`).join('\n') : 'No saved secrets. Use request_secret to ask for one.', summary: `${list.length} saved secret${list.length === 1 ? '' : 's'}` };
    },
  },
  {
    name: 'connect_ai_account_with_secret',
    description: 'Connect (or reconnect) an AI provider account in Settings → AI models using an API key the user saved with request_secret ("Use API key"). Free-tier keys only; Claude is paid, so only use it if the user explicitly asks.',
    parameters: obj({
      provider: { type: 'string', enum: ACCOUNT_PROVIDERS.filter((p) => p.kind !== 'chatgpt' && p.kind !== 'antigravity').map((p) => p.id) },
      secret_name: { type: 'string' },
      account_label: { type: 'string', description: 'Existing account name to reconnect (e.g. "khaki"), or the name for a new one.' },
    }, ['provider', 'secret_name']),
    activity: 'connecting_service',
    label: 'Connecting an AI account',
    impl: async (a, ctx) => {
      const key = getSecretValue(ctx.userId, ctx.botId, a.secret_name);
      if (!key) return { output: `No saved secret named ${normalizeSecretName(a.secret_name)}. Use request_secret first.` };
      const label = String(a.account_label ?? '').trim();
      const existing = label ? listAccounts(ctx.userId).find((acc: any) => acc.provider === a.provider && String(acc.label).toLowerCase() === label.toLowerCase()) : undefined;
      const account: any = existing ? await reconnectKeyAccount(ctx.userId, existing.id, { apiKey: key }) : await createAccount(ctx.userId, { provider: a.provider, apiKey: key, label: label || undefined });
      return { output: `${existing ? 'Reconnected' : 'Connected'} ${account.label} (${a.provider}) with the saved key. Model: ${account.model || 'default'}.`, summary: `${existing ? 'Reconnected' : 'Connected'} ${account.label}` };
    },
  },
  {
    name: 'request_app_connection',
    description: 'Ask the user to connect an app (e.g. gmail, googlecalendar, slack, github, notion, linear) so you can use it. Use the Composio toolkit slug.',
    parameters: obj({ toolkit: { type: 'string' }, reason: { type: 'string' } }, ['toolkit', 'reason']),
    activity: 'connecting_service',
    label: 'Using a connected app',
    impl: async (a, ctx) => {
      const info = await toolkitInfo(String(a.toolkit).toLowerCase());
      if (!info) return { output: `Unknown toolkit "${a.toolkit}". Use COMPOSIO_SEARCH_TOOLS to find the right toolkit slug.` };
      appendRow(ctx.botId, 'card', { type: 'card', card: 'connect', toolkit: info.slug, toolkitName: info.name, logo: info.logo, reason: a.reason, status: 'pending' });
      return { output: `Asked the user to connect ${info.name}. Stop here; you'll be told when it's connected.`, endTurn: true };
    },
  },
];

export const toolMap = new Map(TOOLS.map((t) => [t.name, t]));

export function functionSchemas(botId?: string) {
  const bot = botId ? getBotRow(botId) : undefined;
  const macAllowed = bot?.mac_control !== 0;
  const avatarAllowed = bot && botId && avatarRendererConfigured({ userId: bot.user_id, botId });
  return TOOLS.filter((t) => (macAllowed || !t.name.startsWith('mac_')) && (avatarAllowed || !['_avatar_video', 'list_avatar_voices'].some(suffix => t.name.endsWith(suffix)))).map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters }));
}

// ---------- approvals policy ----------

export type Decision = 'allow' | 'ask' | 'block';
export type Policy = { decision: Decision; key: string; toolkit?: string; title: string; mode: PermissionMode; autoApproved: boolean };

/** Global policy (Settings → Permissions) combined with the Bot's own permission mode (Bot settings → Permissions). */
export function policyFor(userId: string, toolName: string, args: any, botId?: string): Policy {
  const base = globalPolicyFor(userId, toolName, args);
  const bot = botId ? getBotRow(botId) : undefined;
  let mode = normalizePermissionMode(bot?.permission_mode);
  if (toolName.startsWith('mac_') && bot?.mac_control === 0) {
    return { ...base, decision: 'block', autoApproved: false, mode };
  }
  // "Only act when I say so" overrides "Never ask": explicit requests still get the normal risky-action cards.
  if (mode === 'never_ask' && botId && gateOn(botId)) mode = 'ask_risky';
  const applied = applyPermissionMode(mode, toolName, base.decision);
  return { ...base, decision: applied.decision, autoApproved: applied.autoApproved, mode };
}

function globalPolicyFor(userId: string, toolName: string, args: any): { decision: Decision; key: string; toolkit?: string; title: string } {
  if (toolMap.has(toolName)) {
    const sensitive = ['shell', 'open_browser', 'computer_click', 'computer_type', 'computer_key', 'computer_drag', 'mac_click', 'mac_type', 'mac_key', 'mac_files_write', 'mac_shell', 'mac_open_app', 'mac_open_browser', 'create_bot', 'create_subagent', 'delete_subagent', 'send_email', 'share_with_bot', 'create_calendar_event', 'connect_ai_account_with_secret', 'github_write', 'render_avatar_video'];
    const equivalent = ({
      mac_background_click: 'mac_click',
      mac_background_type: 'mac_type',
      mac_background_launch: 'mac_open_app',
      mac_background_quit: 'mac_open_app',
    } as Record<string, string>)[toolName] ?? toolName;
    const query = db.prepare('SELECT mode FROM policies WHERE user_id=? AND tool=?');
    const saved = (query.get(userId, toolName) ?? (equivalent !== toolName ? query.get(userId, equivalent) : undefined)) as {mode: string} | undefined;
    const mode = saved?.mode ?? (sensitive.includes(equivalent) ? 'needs_approval' : 'always_allow');
    return { decision: mode === 'blocked' ? 'block' : mode === 'needs_approval' ? 'ask' : 'allow', key: toolName, title: activityFor(toolName).label.toLowerCase() };
  }
  const slugs = innerToolSlugs(toolName, args);
  if (!slugs.length) return { decision: ['COMPOSIO_SEARCH_TOOLS','COMPOSIO_GET_TOOL_SCHEMAS'].includes(toolName) ? 'allow' : 'ask', key: toolName, title: humanizeSlug(toolName) };
  let decision: Decision = 'allow';
  let key = slugs[0];
  for (const slug of slugs) {
    const p = db.prepare('SELECT mode FROM policies WHERE user_id=? AND tool=?').get(userId, slug) as any;
    const mode = p?.mode ?? 'needs_approval';
    if (mode === 'blocked') return { decision: 'block', key: slug, title: humanizeSlug(slug) };
    if (mode === 'needs_approval') { decision = 'ask'; key = slug; }
  }
  return { decision, key, toolkit: key.split('_')[0].toLowerCase(), title: humanizeSlug(key) };
}

export function humanizeSlug(slug: string) {
  const parts = slug.split('_');
  const app = parts.shift() ?? '';
  return `${app.charAt(0) + app.slice(1).toLowerCase()}: ${parts.join(' ').toLowerCase()}`;
}

export async function runComposioTool(ctx: ToolCtx, name: string, args: any): Promise<ToolResult> {
  const r = await executeComposio(ctx.userId, name, args);
  const ok = r.resultType ? r.resultType === 'completed' : !r.error;
  const payload = ok ? r.data : { error: r.error, logId: r.logId };
  let out = JSON.stringify(payload ?? null);
  if (out.length > 60000) out = out.slice(0, 60000) + '…(truncated)';
  return { output: out, summary: ok ? 'done' : 'failed' };
}

export function activityFor(name: string): { kind: ActivityKind; label: string } {
  const t = toolMap.get(name);
  if (t) return { kind: t.activity, label: t.label };
  if (name === 'COMPOSIO_SEARCH_TOOLS' || name === 'COMPOSIO_GET_TOOL_SCHEMAS') return { kind: 'connecting_service', label: 'Using a connected app' };
  return { kind: 'connecting_service', label: 'Using a connected app' };
}

export function getBotName(botId: string) {
  return getBotRow(botId)?.name ?? 'Bot';
}
