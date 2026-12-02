import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { env } from './env.js';
import { userFromCookieHeader, userFromToken, type AuthVars } from './lib/auth.js';
import { db, now } from './db.js';
import { newId } from './lib/ids.js';

// Idempotent schema for Mac companion pairing codes and device credentials.
db.exec(`
CREATE TABLE IF NOT EXISTS mac_pairing_codes (
  code_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  device_name TEXT NOT NULL DEFAULT 'My Mac',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE TABLE IF NOT EXISTS mac_companion_devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  device_name TEXT NOT NULL DEFAULT 'My Mac',
  token_hash TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 0,
  permissions TEXT NOT NULL,
  approved_roots TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at INTEGER
);
`);

export interface MacPermissions {
  fileRead: boolean;
  fileWrite: boolean;
  shell: boolean;
  apps: boolean;
  browser: boolean;
  screenshot: boolean;
  input: boolean;
  mouse: boolean;
  keyboard: boolean;
  'files.read': boolean;
  'files.write': boolean;
  computer: boolean;
  'computer.input': boolean;
}

export interface MacTccStatus {
  accessibility: boolean;
  screenRecording: boolean;
  guidance?: {
    accessibility?: string;
    screenRecording?: string;
  };
}

export function defaultMacPermissions(): MacPermissions {
  return {
    fileRead: false,
    fileWrite: false,
    shell: false,
    apps: false,
    browser: false,
    screenshot: false,
    input: false,
    mouse: false,
    keyboard: false,
    'files.read': false,
    'files.write': false,
    computer: false,
    'computer.input': false,
  };
}

const KNOWN_PERMISSION_KEYS = new Set([
  'fileRead',
  'fileWrite',
  'shell',
  'apps',
  'browser',
  'screenshot',
  'input',
  'mouse',
  'keyboard',
  'files.read',
  'files.write',
  'computer',
  'computer.input',
]);

export function validatePermissionsInput(raw: unknown): { ok: true; value: Record<string, boolean> } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: {} };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'permissions must be a JSON object' };
  }
  const out: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!KNOWN_PERMISSION_KEYS.has(k)) {
      return { ok: false, error: `Unknown permission capability: ${k}` };
    }
    if (typeof v !== 'boolean') {
      return { ok: false, error: `Permission ${k} must be a boolean` };
    }
    out[k] = v;
  }
  return { ok: true, value: out };
}

export function normalizeMacPermissions(
  input: Record<string, unknown> | undefined | null,
  base: MacPermissions = defaultMacPermissions(),
): MacPermissions {
  const next: MacPermissions = { ...base };
  if (!input || typeof input !== 'object') return next;

  if (typeof input.fileRead === 'boolean') {
    next.fileRead = input.fileRead;
    next['files.read'] = input.fileRead;
  } else if (typeof input['files.read'] === 'boolean') {
    next.fileRead = input['files.read'];
    next['files.read'] = input['files.read'];
  }

  if (typeof input.fileWrite === 'boolean') {
    next.fileWrite = input.fileWrite;
    next['files.write'] = input.fileWrite;
  } else if (typeof input['files.write'] === 'boolean') {
    next.fileWrite = input['files.write'];
    next['files.write'] = input['files.write'];
  }

  if (typeof input.shell === 'boolean') next.shell = input.shell;
  if (typeof input.apps === 'boolean') next.apps = input.apps;
  if (typeof input.browser === 'boolean') next.browser = input.browser;

  if (typeof input.screenshot === 'boolean') {
    next.screenshot = input.screenshot;
    next.computer = input.screenshot;
  } else if (typeof input.computer === 'boolean') {
    next.screenshot = input.computer;
    next.computer = input.computer;
  }

  if (typeof input.input === 'boolean') {
    next.input = input.input;
    next['computer.input'] = input.input;
    if (typeof input.mouse !== 'boolean') next.mouse = input.input;
    if (typeof input.keyboard !== 'boolean') next.keyboard = input.input;
  } else if (typeof input['computer.input'] === 'boolean') {
    next.input = input['computer.input'];
    next['computer.input'] = input['computer.input'];
    if (typeof input.mouse !== 'boolean') next.mouse = input['computer.input'];
    if (typeof input.keyboard !== 'boolean') next.keyboard = input['computer.input'];
  }

  if (typeof input.mouse === 'boolean') next.mouse = input.mouse;
  if (typeof input.keyboard === 'boolean') next.keyboard = input.keyboard;
  if ((next.mouse || next.keyboard) && typeof input.input !== 'boolean' && typeof input['computer.input'] !== 'boolean') {
    next.input = true;
    next['computer.input'] = true;
  }
  if (!next.mouse && !next.keyboard && (typeof input.mouse === 'boolean' || typeof input.keyboard === 'boolean')) {
    next.input = false;
    next['computer.input'] = false;
  }

  return next;
}

const SUPPORTED_ACTIONS = new Set([
  'status',
  'control',
  'permissions',
  'emergency-stop',
  'files.read/list',
  'files.read/read',
  'files.write/write',
  'shell/run',
  'apps/open',
  'browser/open',
  'computer/screenshot',
  'computer/context',
  'computer/ocr',
  'computer/click',
  'computer/type',
  'computer/key',
  'computer/background/windows',
  'computer/background/launch',
  'computer/background/quit',
  'computer/background/state',
  'computer/background/click',
  'computer/background/type',
]);

export class MacRelayError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = 'mac_error') {
    super(message);
    this.name = 'MacRelayError';
    this.status = status;
    this.code = code;
  }
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function integerInRange(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= minimum && value <= maximum;
}

function normalizePairingCode(code: string): string {
  return code.replace(/[\s-]/g, '').toUpperCase();
}

interface DeviceRow {
  id: string;
  user_id: string;
  device_name: string;
  token_hash: string;
  enabled: number;
  permissions: string;
  approved_roots: string;
  created_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
}

function getActiveDevice(): DeviceRow | undefined {
  return db
    .prepare('SELECT * FROM mac_companion_devices WHERE revoked_at IS NULL ORDER BY created_at DESC LIMIT 1')
    .get() as DeviceRow | undefined;
}

function getDeviceByBearerToken(rawToken: string): DeviceRow | undefined {
  if (!rawToken || rawToken.length < 16 || rawToken.length > 512) return undefined;
  const candidateHash = sha256Hex(rawToken);
  const candidateBuf = Buffer.from(candidateHash, 'hex');
  const rows = db
    .prepare('SELECT * FROM mac_companion_devices WHERE revoked_at IS NULL')
    .all() as DeviceRow[];
  for (const row of rows) {
    const rowBuf = Buffer.from(row.token_hash, 'hex');
    if (rowBuf.length === candidateBuf.length && crypto.timingSafeEqual(rowBuf, candidateBuf)) {
      return row;
    }
  }
  return undefined;
}

function parseDevicePermissions(device: DeviceRow | undefined): MacPermissions {
  if (!device) return defaultMacPermissions();
  try {
    return normalizeMacPermissions(JSON.parse(device.permissions));
  } catch {
    return defaultMacPermissions();
  }
}

function parseDeviceRoots(device: DeviceRow | undefined): string[] {
  if (!device) return [];
  try {
    const parsed = JSON.parse(device.approved_roots);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : [];
  } catch {
    return [];
  }
}

function sanitizeRootsList(roots: unknown): { ok: true; roots: string[] } | { ok: false; error: string } {
  if (roots === undefined) return { ok: true, roots: [] };
  if (!Array.isArray(roots)) return { ok: false, error: 'roots must be an array of folder paths' };
  const cleaned: string[] = [];
  for (const r of roots) {
    if (typeof r !== 'string' || !r.trim() || r.includes('\0') || r.length > 1024) {
      return { ok: false, error: 'Invalid folder path in roots' };
    }
    const trimmed = r.trim();
    if (!path.isAbsolute(trimmed)) {
      return { ok: false, error: `Approved folder path must be absolute: ${trimmed}` };
    }
    const segments = trimmed.split(/[/\\]+/);
    if (segments.includes('..')) {
      return { ok: false, error: 'Approved folder path must not contain .. traversal' };
    }
    cleaned.push(path.posix.normalize(trimmed.replace(/\/+$/, '') || '/'));
  }
  return { ok: true, roots: [...new Set(cleaned)] };
}

/**
 * Canonical path and symlink containment check for host/companion file access.
 * Rejects empty paths, null bytes, '..' traversal segments, unapproved roots,
 * and symlinks resolving outside approved roots.
 */
export function resolveApprovedMacPath(
  targetPath: string,
  approvedRoots: string[],
  mode: 'read' | 'write' = 'read',
): { ok: true; canonicalPath: string; canonicalRoot: string } | { ok: false; status: number; error: string } {
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0') || targetPath.length > 4096) {
    return { ok: false, status: 400, error: 'Invalid file path' };
  }
  if (!approvedRoots.length) {
    return { ok: false, status: 403, error: 'No folders are approved for Mac file access' };
  }
  const rawSegments = targetPath.split(/[/\\]+/);
  if (rawSegments.includes('..')) {
    return { ok: false, status: 403, error: 'Path traversal (..) is not allowed' };
  }
  if (!path.isAbsolute(targetPath)) {
    return { ok: false, status: 403, error: 'File path must be absolute and inside an approved folder' };
  }

  const canonicalRoots: string[] = [];
  for (const root of approvedRoots) {
    try {
      const realRoot = fs.realpathSync(root);
      const stat = fs.statSync(realRoot);
      if (stat.isDirectory()) canonicalRoots.push(realRoot);
    } catch {
      // Ignore non-existent roots
    }
  }
  if (!canonicalRoots.length) {
    return { ok: false, status: 403, error: 'Approved folders do not exist on disk' };
  }

  const isInside = (candidate: string, root: string) =>
    candidate === root || candidate.startsWith(root === '/' ? '/' : `${root}${path.sep}`);

  if (mode === 'read') {
    let realTarget: string;
    try {
      // If the target itself is a symlink pointing outside, realpathSync resolves the target
      // and the containment check below rejects it.
      realTarget = fs.realpathSync(targetPath);
    } catch {
      // Even if target doesn't exist, check parent realpath so we return 403 if outside approved roots
      const parentDir = path.dirname(targetPath);
      let realParent: string;
      try {
        realParent = fs.realpathSync(parentDir);
      } catch {
        return { ok: false, status: 403, error: 'Path is outside approved folders' };
      }
      const matchedParentRoot = canonicalRoots.find((r) => isInside(realParent, r));
      if (!matchedParentRoot) {
        return { ok: false, status: 403, error: 'Path is outside approved folders' };
      }
      return { ok: false, status: 404, error: 'File or directory not found' };
    }
    const matchedRoot = canonicalRoots.find((r) => isInside(realTarget, r));
    if (!matchedRoot) {
      return { ok: false, status: 403, error: 'Path or symlink resolves outside approved folders' };
    }
    return { ok: true, canonicalPath: realTarget, canonicalRoot: matchedRoot };
  }

  // mode === 'write': verify parent directory exists and resolves inside an approved root,
  // and reject writing through a symbolic link at the target location.
  const parentDir = path.dirname(targetPath);
  const baseName = path.basename(targetPath);
  if (!baseName || baseName === '.' || baseName === '..') {
    return { ok: false, status: 400, error: 'Invalid target filename' };
  }
  let realParent: string;
  try {
    realParent = fs.realpathSync(parentDir);
    if (!fs.statSync(realParent).isDirectory()) {
      return { ok: false, status: 400, error: 'Parent path is not a directory' };
    }
  } catch {
    return { ok: false, status: 403, error: 'Target parent folder is unavailable or outside approved folders' };
  }
  const matchedRoot = canonicalRoots.find((r) => isInside(realParent, r));
  if (!matchedRoot) {
    return { ok: false, status: 403, error: 'Parent directory resolves outside approved folders' };
  }
  const candidatePath = path.join(realParent, baseName);
  try {
    const lstat = fs.lstatSync(candidatePath);
    if (lstat.isSymbolicLink()) {
      return { ok: false, status: 403, error: 'Refusing to write through a symbolic link' };
    }
    const realExisting = fs.realpathSync(candidatePath);
    if (!isInside(realExisting, matchedRoot)) {
      return { ok: false, status: 403, error: 'Target file resolves outside approved folders' };
    }
  } catch (e: any) {
    if (e?.code !== 'ENOENT') {
      return { ok: false, status: 400, error: 'Could not inspect target file' };
    }
  }
  return { ok: true, canonicalPath: candidatePath, canonicalRoot: matchedRoot };
}

export function atomicWriteApprovedFile(canonicalPath: string, content: string): void {
  const dir = path.dirname(canonicalPath);
  const base = path.basename(canonicalPath);
  const tempPath = path.join(dir, `.assistant-tmp-${base}-${crypto.randomUUID()}`);
  try {
    fs.writeFileSync(tempPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    const lstat = fs.lstatSync(canonicalPath, { throwIfNoEntry: false });
    if (lstat?.isSymbolicLink()) {
      throw new MacRelayError('Refusing to overwrite symbolic link', 403, 'symlink_blocked');
    }
    fs.renameSync(tempPath, canonicalPath);
  } finally {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup error
    }
  }
}

export function validateActionPayload(action: string, rawBody: unknown): { ok: true; body: Record<string, any> } | { ok: false; error: string } {
  if (!SUPPORTED_ACTIONS.has(action)) {
    return { ok: false, error: `Unsupported Mac action: ${action}` };
  }
  if (rawBody === undefined || rawBody === null) {
    if (['status', 'emergency-stop', 'computer/screenshot', 'computer/context', 'computer/ocr'].includes(action)) return { ok: true, body: {} };
    return { ok: false, error: 'Action payload must be a JSON object' };
  }
  if (typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return { ok: false, error: 'Action payload must be a JSON object' };
  }
  const body = rawBody as Record<string, any>;

  switch (action) {
    case 'status':
    case 'emergency-stop':
    case 'computer/screenshot':
    case 'computer/context':
    case 'computer/ocr':
      return { ok: true, body };
    case 'control':
    case 'permissions': {
      if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
        return { ok: false, error: 'enabled must be a boolean' };
      }
      const permCheck = validatePermissionsInput(body.permissions);
      if (!permCheck.ok) return permCheck;
      const rootsCheck = sanitizeRootsList(body.roots);
      if (!rootsCheck.ok) return rootsCheck;
      return { ok: true, body };
    }
    case 'files.read/list':
    case 'files.read/read': {
      if (typeof body.path !== 'string' || !body.path.trim() || body.path.includes('\0') || body.path.length > 4096) {
        return { ok: false, error: 'A valid file path is required' };
      }
      if (body.path.split(/[/\\]+/).includes('..')) {
        return { ok: false, error: 'Path traversal (..) is not allowed' };
      }
      return { ok: true, body: { path: body.path } };
    }
    case 'files.write/write': {
      if (typeof body.path !== 'string' || !body.path.trim() || body.path.includes('\0') || body.path.length > 4096) {
        return { ok: false, error: 'A valid file path is required' };
      }
      if (body.path.split(/[/\\]+/).includes('..')) {
        return { ok: false, error: 'Path traversal (..) is not allowed' };
      }
      if (typeof body.content !== 'string' || Buffer.byteLength(body.content, 'utf8') > 1_000_000) {
        return { ok: false, error: 'File content must be a string up to 1 MB' };
      }
      return { ok: true, body: { path: body.path, content: body.content } };
    }
    case 'shell/run': {
      if (typeof body.command !== 'string' || !body.command.trim() || body.command.includes('\0') || Buffer.byteLength(body.command, 'utf8') > 8000) {
        return { ok: false, error: 'A valid shell command (up to 8000 bytes) is required' };
      }
      if (body.timeoutMs !== undefined && (typeof body.timeoutMs !== 'number' || !Number.isFinite(body.timeoutMs) || body.timeoutMs < 50 || body.timeoutMs > 30_000)) {
        return { ok: false, error: 'timeoutMs must be between 50 and 30000' };
      }
      if (body.maxOutputBytes !== undefined && (typeof body.maxOutputBytes !== 'number' || !Number.isFinite(body.maxOutputBytes) || body.maxOutputBytes < 128 || body.maxOutputBytes > 100_000)) {
        return { ok: false, error: 'maxOutputBytes must be between 128 and 100000' };
      }
      return {
        ok: true,
        body: {
          command: body.command,
          ...(body.timeoutMs !== undefined ? { timeoutMs: Math.floor(body.timeoutMs) } : {}),
          ...(body.maxOutputBytes !== undefined ? { maxOutputBytes: Math.floor(body.maxOutputBytes) } : {}),
        },
      };
    }
    case 'apps/open': {
      const appPath = typeof body.path === 'string' ? body.path : typeof body.app === 'string' ? body.app : '';
      if (!appPath.trim() || appPath.includes('\0') || appPath.length > 1024) {
        return { ok: false, error: 'Application path is required' };
      }
      if (appPath.split(/[/\\]+/).includes('..')) {
        return { ok: false, error: 'Application path must not contain .. traversal' };
      }
      if (!appPath.toLowerCase().endsWith('.app')) {
        return { ok: false, error: 'Only .app bundles can be opened' };
      }
      if (!appPath.startsWith('/Applications/') && !appPath.startsWith('/System/Applications/')) {
        return { ok: false, error: 'Only installed applications in /Applications or /System/Applications can be opened' };
      }
      return { ok: true, body: { path: appPath } };
    }
    case 'browser/open': {
      if (typeof body.url !== 'string' || !body.url.trim() || body.url.length > 2048) {
        return { ok: false, error: 'A valid HTTP(S) URL is required' };
      }
      let parsed: URL;
      try {
        parsed = new URL(body.url);
      } catch {
        return { ok: false, error: 'Invalid URL format' };
      }
      if (!['http:', 'https:'].includes(parsed.protocol.toLowerCase()) || !parsed.hostname) {
        return { ok: false, error: 'Only http: and https: URLs are allowed' };
      }
      if (parsed.username || parsed.password) {
        return { ok: false, error: 'URLs with embedded credentials are not allowed' };
      }
      return { ok: true, body: { url: parsed.toString() } };
    }
    case 'computer/click': {
      if (
        typeof body.x !== 'number' ||
        typeof body.y !== 'number' ||
        !Number.isInteger(body.x) ||
        !Number.isInteger(body.y) ||
        body.x < -10_000 ||
        body.x > 20_000 ||
        body.y < -10_000 ||
        body.y > 20_000
      ) {
        return { ok: false, error: 'Integer screen coordinates (x, y) are required' };
      }
      return { ok: true, body: { x: body.x, y: body.y, ...(body.button ? { button: body.button } : {}), ...(body.double ? { double: !!body.double } : {}) } };
    }
    case 'computer/type': {
      if (typeof body.text !== 'string' || !body.text.length || Buffer.byteLength(body.text, 'utf8') > 4000) {
        return { ok: false, error: 'Text is missing or exceeds 4000 bytes' };
      }
      return { ok: true, body: { text: body.text } };
    }
    case 'computer/key': {
      if (typeof body.key !== 'number' || !Number.isInteger(body.key) || body.key < 0 || body.key >= 128) {
        return { ok: false, error: 'Virtual key code (0..127) is required' };
      }
      return { ok: true, body: { key: body.key } };
    }
    case 'computer/background/launch':
    case 'computer/background/quit':
    case 'computer/background/windows': {
      const app = typeof body.app === 'string' ? body.app.trim() : '';
      if (!app || app.includes('\0') || Buffer.byteLength(app, 'utf8') > 240) {
        return { ok: false, error: 'A Mac app name or bundle ID is required' };
      }
      if ((action === 'computer/background/launch' || action === 'computer/background/quit') && (app.startsWith('-') || /[\x00-\x1f\x7f/\\]/.test(app))) {
        return { ok: false, error: 'Provide an installed Mac app name or bundle ID' };
      }
      return { ok: true, body: { app } };
    }
    case 'computer/background/state':
    case 'computer/background/click':
    case 'computer/background/type': {
      if (!integerInRange(body.pid, 1, 0x7fffffff) || !integerInRange(body.window_id, 1, 0xffffffff)) {
        return { ok: false, error: 'An exact Mac process and window ID are required' };
      }
      const target = { pid: body.pid, window_id: body.window_id };
      if (action === 'computer/background/state') return { ok: true, body: target };
      const { element_token, x, y, text } = body;
      const hasToken = typeof element_token === 'string' && /^s[0-9a-f]{8}:[0-9]{1,8}$/.test(element_token);
      const hasCoordinates = integerInRange(x, 0, 20_000) && integerInRange(y, 0, 20_000);
      if (hasToken ? x !== undefined || y !== undefined : element_token !== undefined || !hasCoordinates) {
        return { ok: false, error: 'Provide either an element token or both screenshot coordinates' };
      }
      const position = hasToken ? { element_token } : { x, y };
      if (action === 'computer/background/click') return { ok: true, body: { ...target, ...position } };
      if (typeof text !== 'string' || !text.length || Buffer.byteLength(text, 'utf8') > 4000) {
        return { ok: false, error: 'Text is missing or exceeds 4000 bytes' };
      }
      return { ok: true, body: { ...target, ...position, text } };
    }
    default:
      return { ok: false, error: `Unsupported Mac action: ${action}` };
  }
}

function checkActionCapability(action: string, permissions: MacPermissions, body: Record<string, any>): { ok: true } | { ok: false; error: string } {
  switch (action) {
    case 'status':
    case 'control':
    case 'permissions':
    case 'emergency-stop':
      return { ok: true };
    case 'files.read/list':
    case 'files.read/read':
      return permissions.fileRead ? { ok: true } : { ok: false, error: 'Permission is disabled: fileRead (files.read)' };
    case 'files.write/write':
      return permissions.fileWrite ? { ok: true } : { ok: false, error: 'Permission is disabled: fileWrite (files.write)' };
    case 'shell/run':
      return permissions.shell ? { ok: true } : { ok: false, error: 'Permission is disabled: shell' };
    case 'apps/open':
      return permissions.apps ? { ok: true } : { ok: false, error: 'Permission is disabled: apps' };
    case 'computer/background/launch':
    case 'computer/background/quit':
      return permissions.apps && permissions.screenshot
        ? { ok: true } : { ok: false, error: 'Enable app launching and screen viewing in Mac access' };
    case 'browser/open':
      return permissions.browser ? { ok: true } : { ok: false, error: 'Permission is disabled: browser' };
    case 'computer/screenshot':
    case 'computer/context':
    case 'computer/ocr':
    case 'computer/background/windows':
    case 'computer/background/state':
      return permissions.screenshot ? { ok: true } : { ok: false, error: 'Permission is disabled: screenshot (computer)' };
    case 'computer/background/click':
    case 'computer/background/type': {
      const mouseNeeded = action === 'computer/background/click' || body.x !== undefined;
      const keyboardNeeded = action === 'computer/background/type';
      if (!permissions.screenshot || !permissions.input || (mouseNeeded && !permissions.mouse) || (keyboardNeeded && !permissions.keyboard)) {
        return { ok: false, error: 'Enable screen viewing and the required mouse or keyboard input in Mac access' };
      }
      return { ok: true };
    }
    case 'computer/click':
      if (!permissions.input || !permissions.mouse) {
        return { ok: false, error: 'Permission is disabled: mouse / computer.input' };
      }
      return { ok: true };
    case 'computer/type':
    case 'computer/key':
      if (!permissions.input || !permissions.keyboard) {
        return { ok: false, error: 'Permission is disabled: keyboard / computer.input' };
      }
      return { ok: true };
    default:
      return { ok: false, error: `Unsupported action: ${action}` };
  }
}

interface PendingRequest {
  id: string;
  action: string;
  jobId?: string;
  socket: WebSocket;
  clientSocket?: WebSocket;
  timer: ReturnType<typeof setTimeout>;
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  cleanupSignal?: () => void;
}

const pending = new Map<string, PendingRequest>();
let companion: WebSocket | null = null;
let companionDeviceId: string | null = null;
let companionTcc: MacTccStatus | null = null;
let companionRootsCache: string[] = [];
let sequence = 0;
let rejectedUnknownOrReplayCount = 0;

const pairExchangeAttempts: number[] = [];

export function getRelayMetrics() {
  return {
    rejectedUnknownOrReplayCount,
    inFlightCount: pending.size,
  };
}

export function startMacPairing(userId: string, deviceName = 'My Mac'): { pairingCode: string; expiresAt: number } {
  const cleanName = String(deviceName || 'My Mac').trim().slice(0, 80) || 'My Mac';
  const rawHex = crypto.randomBytes(6).toString('hex').toUpperCase();
  const formattedCode = `${rawHex.slice(0, 4)}-${rawHex.slice(4, 8)}-${rawHex.slice(8, 12)}`;
  const codeHash = sha256Hex(normalizePairingCode(formattedCode));
  const createdAt = now();
  const expiresAt = createdAt + 5 * 60 * 1000;

  db.transaction(() => {
    db.prepare('DELETE FROM mac_pairing_codes WHERE user_id = ? OR expires_at <= ?').run(userId, createdAt);
    db.prepare(
      'INSERT INTO mac_pairing_codes(code_hash, user_id, device_name, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
    ).run(codeHash, userId, cleanName, createdAt, expiresAt);
  })();

  return { pairingCode: formattedCode, expiresAt };
}

export function exchangeMacPairingCode(
  rawCode: unknown,
  deviceName = 'My Mac',
  rawRoots?: unknown,
): { deviceId: string; credential: string; enabled: boolean; permissions: MacPermissions; roots: string[] } {
  const ts = now();
  while (pairExchangeAttempts.length && pairExchangeAttempts[0] <= ts - 60_000) {
    pairExchangeAttempts.shift();
  }
  if (pairExchangeAttempts.length >= 15) {
    throw new MacRelayError('Too many pairing attempts. Try again in a minute.', 429, 'rate_limited');
  }
  pairExchangeAttempts.push(ts);

  if (typeof rawCode !== 'string' || !rawCode.trim()) {
    throw new MacRelayError('Pairing code is required', 400, 'invalid_code');
  }
  const normalized = normalizePairingCode(rawCode);
  if (normalized.length < 8 || normalized.length > 64) {
    throw new MacRelayError('Invalid or expired pairing code', 401, 'invalid_code');
  }
  const rootsResult = sanitizeRootsList(rawRoots);
  if (!rootsResult.ok) {
    throw new MacRelayError(rootsResult.error, 400, 'invalid_roots');
  }

  const codeHash = sha256Hex(normalized);
  const cleanName = String(deviceName || 'My Mac').trim().slice(0, 80) || 'My Mac';

  const result = db.transaction(() => {
    const row = db
      .prepare('SELECT * FROM mac_pairing_codes WHERE code_hash = ?')
      .get(codeHash) as { code_hash: string; user_id: string; device_name: string; expires_at: number; used_at: number | null } | undefined;

    if (!row || row.used_at !== null || row.expires_at <= ts) {
      throw new MacRelayError('Invalid or expired pairing code', 401, 'invalid_code');
    }

    db.prepare('UPDATE mac_pairing_codes SET used_at = ? WHERE code_hash = ?').run(ts, codeHash);
    // Revoke any previous device credentials for this user (credential rotation).
    db.prepare('UPDATE mac_companion_devices SET revoked_at = ?, enabled = 0 WHERE user_id = ? AND revoked_at IS NULL').run(
      ts,
      row.user_id,
    );

    const deviceId = newId('mac');
    const credential = `macd_${crypto.randomBytes(32).toString('base64url')}`;
    const tokenHash = sha256Hex(credential);
    const perms = defaultMacPermissions();
    const roots = rootsResult.roots;

    db.prepare(
      'INSERT INTO mac_companion_devices(id, user_id, device_name, token_hash, enabled, permissions, approved_roots, created_at, last_seen_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)',
    ).run(deviceId, row.user_id, cleanName || row.device_name, tokenHash, JSON.stringify(perms), JSON.stringify(roots), ts, ts);

    return { deviceId, credential, enabled: false, permissions: perms, roots };
  })();

  // If a previous socket was connected, close it cleanly so the newly paired credential connects fresh.
  if (companion) {
    const prev = companion;
    companion = null;
    companionDeviceId = null;
    closeServerWs(prev, 4001, 'Replaced by newly paired Mac credential');
  }
  cancelAllPendingRequests('Mac pairing rotated');

  return result;
}

function cancelAllPendingRequests(reason: string) {
  for (const [id, entry] of pending) {
    clearTimeout(entry.timer);
    entry.cleanupSignal?.();
    pending.delete(id);
    if (entry.socket.readyState === WebSocket.OPEN) {
      try {
        entry.socket.send(JSON.stringify({ type: 'cancel', id, reason }));
      } catch {
        // Ignore send error
      }
    }
    if (entry.clientSocket && entry.clientSocket.readyState === WebSocket.OPEN) {
      try {
        entry.clientSocket.send(JSON.stringify({ type: 'result', id, status: 503, body: { error: reason } }));
      } catch {
        // Ignore
      }
    }
    entry.reject(new MacRelayError(reason, 503, 'cancelled'));
  }
}

export function cancelMacActionsForJob(jobId: string) {
  if (!jobId) return;
  for (const [id, entry] of pending) {
    if (entry.jobId !== jobId) continue;
    clearTimeout(entry.timer);
    entry.cleanupSignal?.();
    pending.delete(id);
    if (entry.socket.readyState === WebSocket.OPEN) {
      try {
        entry.socket.send(JSON.stringify({ type: 'cancel', id, reason: 'Job cancelled' }));
      } catch {
        // Ignore
      }
    }
    entry.reject(new MacRelayError('Mac action cancelled', 499, 'cancelled'));
  }
}

export function triggerMacEmergencyStop(reason = 'Emergency stop triggered') {
  const stoppedActions = pending.size;
  db.prepare('UPDATE mac_companion_devices SET enabled = 0 WHERE revoked_at IS NULL').run();

  if (companion && companion.readyState === WebSocket.OPEN) {
    try {
      companion.send(
        JSON.stringify({
          type: 'emergency_stop',
          reason,
        }),
      );
    } catch {
      // Ignore send error
    }
  }
  cancelAllPendingRequests(reason);
  return {
    ...macRelayStatus(),
    stoppedActions,
  };
}

export function revokeMacDevice(userId?: string) {
  const ts = now();
  const stoppedActions = pending.size;
  if (userId) {
    db.prepare('UPDATE mac_companion_devices SET revoked_at = ?, enabled = 0 WHERE user_id = ? AND revoked_at IS NULL').run(ts, userId);
    db.prepare('DELETE FROM mac_pairing_codes WHERE user_id = ?').run(userId);
  } else {
    db.prepare('UPDATE mac_companion_devices SET revoked_at = ?, enabled = 0 WHERE revoked_at IS NULL').run(ts);
    db.prepare('DELETE FROM mac_pairing_codes').run();
  }
  cancelAllPendingRequests('Mac companion credential revoked');
  if (companion) {
    const ws = companion;
    companion = null;
    companionDeviceId = null;
    companionTcc = null;
    companionRootsCache = [];
    try {
      ws.send(JSON.stringify({ type: 'emergency_stop', reason: 'Device revoked' }));
    } catch {
      // Ignore
    }
    closeServerWs(ws, 4003, 'Device credential revoked');
  }
  return {
    ...macRelayStatus(),
    stoppedActions,
  };
}

export function macRelayStatus() {
  const device = getActiveDevice();
  const connected = !!device && companion?.readyState === WebSocket.OPEN && companionDeviceId === device.id;
  const permissions = parseDevicePermissions(device);
  const dbRoots = parseDeviceRoots(device);
  const roots = dbRoots.length ? dbRoots : companionRootsCache;
  return {
    connected,
    paired: !!device,
    deviceId: device?.id ?? null,
    deviceName: device?.device_name ?? null,
    enabled: device ? !!device.enabled : false,
    permissions,
    roots,
    tcc: connected ? companionTcc : null,
  };
}

export async function updateMacPermissions(update: {
  enabled?: boolean;
  permissions?: Record<string, unknown>;
  roots?: unknown;
}) {
  const device = getActiveDevice();
  if (!device) {
    throw new MacRelayError('Mac companion is not paired. Pair your Mac first.', 409, 'not_paired');
  }
  if (update.enabled !== undefined && typeof update.enabled !== 'boolean') {
    throw new MacRelayError('enabled must be a boolean', 400, 'invalid_payload');
  }
  const permValid = validatePermissionsInput(update.permissions);
  if (!permValid.ok) {
    throw new MacRelayError(permValid.error, 400, 'invalid_payload');
  }
  let nextRoots = parseDeviceRoots(device);
  if (update.roots !== undefined) {
    const rootsValid = sanitizeRootsList(update.roots);
    if (!rootsValid.ok) {
      throw new MacRelayError(rootsValid.error, 400, 'invalid_payload');
    }
    nextRoots = rootsValid.roots;
  }

  const currentPerms = parseDevicePermissions(device);
  const nextPerms = update.permissions ? normalizeMacPermissions(permValid.value, currentPerms) : currentPerms;
  const nextEnabled = update.enabled !== undefined ? update.enabled : !!device.enabled;

  db.prepare(
    'UPDATE mac_companion_devices SET enabled = ?, permissions = ?, approved_roots = ? WHERE id = ?',
  ).run(nextEnabled ? 1 : 0, JSON.stringify(nextPerms), JSON.stringify(nextRoots), device.id);

  // If disabling companion access, immediately trigger emergency stop to cancel any in-flight tasks!
  if (update.enabled === false) {
    triggerMacEmergencyStop('Mac companion disabled');
  }

  if (companion && companion.readyState === WebSocket.OPEN) {
    try {
      await sendRawRelayRequest(
        'control',
        { enabled: nextEnabled, permissions: nextPerms, roots: nextRoots },
        { timeoutMs: 5000 },
      );
    } catch {
      // Server state is already persisted; if companion is busy/disconnecting it will sync on reconnect.
    }
  }

  return macRelayStatus();
}

function sendRawRelayRequest(
  action: string,
  body: Record<string, any>,
  opts: { timeoutMs?: number; jobId?: string; signal?: AbortSignal } = {},
): Promise<any> {
  return new Promise((resolve, reject) => {
    if (!companion || companion.readyState !== WebSocket.OPEN) {
      return reject(new MacRelayError('Paired Mac is offline', 503, 'offline'));
    }
    if (opts.signal?.aborted) {
      return reject(new MacRelayError('Mac action cancelled', 499, 'cancelled'));
    }

    const id = `req-${++sequence}-${crypto.randomBytes(4).toString('hex')}`;
    const timeoutMs = opts.timeoutMs ?? 35_000;
    const activeSocket = companion;

    const timer = setTimeout(() => {
      const entry = pending.get(id);
      if (!entry) return;
      entry.cleanupSignal?.();
      pending.delete(id);
      if (activeSocket.readyState === WebSocket.OPEN) {
        try {
          activeSocket.send(JSON.stringify({ type: 'cancel', id, reason: 'Request timed out' }));
        } catch {
          // Ignore
        }
      }
      reject(new MacRelayError('Mac action timed out', 408, 'timeout'));
    }, timeoutMs);

    const onAbort = () => {
      const entry = pending.get(id);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(id);
      if (activeSocket.readyState === WebSocket.OPEN) {
        try {
          activeSocket.send(JSON.stringify({ type: 'cancel', id, reason: 'Aborted' }));
        } catch {
          // Ignore
        }
      }
      reject(new MacRelayError('Mac action cancelled', 499, 'cancelled'));
    };

    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const cleanupSignal = () => opts.signal?.removeEventListener('abort', onAbort);

    pending.set(id, {
      id,
      action,
      jobId: opts.jobId,
      socket: activeSocket,
      timer,
      resolve,
      reject,
      cleanupSignal,
    });

    try {
      activeSocket.send(JSON.stringify({ type: 'request', id, action, body }));
    } catch (err) {
      clearTimeout(timer);
      cleanupSignal();
      pending.delete(id);
      reject(new MacRelayError((err as Error).message || 'Failed to send request to Mac', 503, 'send_failed'));
    }
  });
}

export async function requestMacAction(
  action: string,
  rawBody: unknown = {},
  opts: { userId?: string; jobId?: string; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<any> {
  // 1. Validate owner authorization if userId is provided (e.g. from agent tool context)
  if (opts.userId) {
    const userRow = db.prepare('SELECT email FROM users WHERE id = ?').get(opts.userId) as { email: string } | undefined;
    if (!userRow || userRow.email.toLowerCase() !== env.ownerEmail.toLowerCase()) {
      throw new MacRelayError('Unauthorized: Mac companion actions are restricted to the owner', 403, 'forbidden');
    }
  }

  // 2. Validate action name and payload schema
  const validated = validateActionPayload(action, rawBody);
  if (!validated.ok) {
    throw new MacRelayError(validated.error, 400, 'invalid_payload');
  }

  // 3. Handle control/status/emergency-stop through unified server state + companion sync
  if (action === 'emergency-stop') {
    return triggerMacEmergencyStop('Emergency stop triggered');
  }
  if (action === 'control' || action === 'permissions') {
    return updateMacPermissions({
      enabled: validated.body.enabled,
      permissions: validated.body.permissions,
      roots: validated.body.roots,
    });
  }
  if (action === 'status') {
    const base = macRelayStatus();
    if (!base.connected) return base;
    try {
      const remote = await sendRawRelayRequest('status', {}, { timeoutMs: opts.timeoutMs ?? 4000, signal: opts.signal });
      if (remote?.tcc) companionTcc = remote.tcc;
      if (Array.isArray(remote?.roots)) companionRootsCache = remote.roots;
      return {
        ...base,
        tcc: remote?.tcc ?? base.tcc,
        cuaDriverInstalled: remote?.cuaDriverInstalled === true,
        roots: base.roots.length ? base.roots : (Array.isArray(remote?.roots) ? remote.roots : []),
      };
    } catch {
      return base;
    }
  }

  // 4. Enforce pairing, server-side enabled switch, and per-capability gates for all tool actions
  const device = getActiveDevice();
  if (!device) {
    throw new MacRelayError('Mac companion is not paired on this server.', 409, 'not_paired');
  }
  if (!device.enabled) {
    throw new MacRelayError('Mac companion is disabled.', 423, 'companion_disabled');
  }
  const permissions = parseDevicePermissions(device);
  const capCheck = checkActionCapability(action, permissions, validated.body);
  if (!capCheck.ok) {
    throw new MacRelayError(capCheck.error, 403, 'permission_disabled');
  }

  // 5. Enforce approved roots non-empty on file operations
  const roots = parseDeviceRoots(device);
  const effectiveRoots = roots.length ? roots : companionRootsCache;
  if (action.startsWith('files.')) {
    if (!effectiveRoots.length) {
      throw new MacRelayError('Path is outside approved folders (no folders approved)', 403, 'outside_roots');
    }
  }

  // 6. Send over active WebSocket relay
  return sendRawRelayRequest(action, validated.body, {
    timeoutMs: opts.timeoutMs ?? 35_000,
    jobId: opts.jobId,
    signal: opts.signal,
  });
}

function closeServerWs(ws: WebSocket, code: number, reason: string) {
  try {
    ws.close(code, reason);
    (ws as any)._closeTimer?.unref?.();
  } catch {
    // Ignore
  }
}

function rejectUpgrade(socket: Duplex, status: number, message: string) {
  const statusText = status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : 'Bad Request';
  try {
    socket.write(`HTTP/1.1 ${status} ${statusText}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${message}`);
  } catch {
    // Ignore write error
  }
  socket.destroy();
}

function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader || typeof authHeader !== 'string') return null;
  const match = authHeader.match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
}

export function attachMacRelay(server: Server) {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 2 * 1024 * 1024, // 2 MB cap
    handleProtocols: (protocols) => {
      if (protocols.size === 0) return false;
      if (protocols.has('mac-relay.v1')) return 'mac-relay.v1';
      return false;
    },
  });

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/api/mac-relay') return;

    // 1. Reject any browser Origin header on the companion WebSocket endpoint
    if (req.headers.origin) {
      rejectUpgrade(socket, 403, 'Browser origins are not allowed on /api/mac-relay');
      return;
    }

    // 2. Reject any credentials passed in URL query parameters
    for (const param of ['token', 'credential', 'key', 'secret', 'auth', 'code']) {
      if (url.searchParams.has(param)) {
        rejectUpgrade(socket, 401, 'Credentials in URL query parameters are not permitted');
        return;
      }
    }

    // 3. Reject unsupported subprotocols (including legacy token-in-subprotocol)
    const rawProtocols = req.headers['sec-websocket-protocol'];
    if (rawProtocols) {
      const list = rawProtocols.split(',').map((p) => p.trim()).filter(Boolean);
      if (list.some((p) => p !== 'mac-relay.v1')) {
        rejectUpgrade(socket, 401, 'Unsupported WebSocket subprotocol');
        return;
      }
    }

    // 4. Authenticate Authorization: Bearer <device-credential>
    const bearer = extractBearerToken(req.headers.authorization);
    const device = bearer ? getDeviceByBearerToken(bearer) : undefined;
    if (!device) {
      rejectUpgrade(socket, 401, 'Unauthorized Mac companion credential');
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      (ws as any)._closeTimeout = 200;
      // Single-active-connection replacement: cleanly close superseded socket
      if (companion && companion !== ws) {
        const previous = companion;
        companion = null;
        closeServerWs(previous, 4001, 'Replaced by new paired Mac connection');
      }

      companion = ws;
      companionDeviceId = device.id;
      db.prepare('UPDATE mac_companion_devices SET last_seen_at = ? WHERE id = ?').run(now(), device.id);

      // Push server-side state immediately upon connection
      const currentDevice = getActiveDevice();
      const syncPerms = parseDevicePermissions(currentDevice);
      const syncRoots = parseDeviceRoots(currentDevice);
      try {
        ws.send(
          JSON.stringify({
            type: 'sync',
            enabled: currentDevice ? !!currentDevice.enabled : false,
            permissions: syncPerms,
            roots: syncRoots,
          }),
        );
      } catch {
        // Ignore
      }

      // Heartbeat liveness tracking
      let isAlive = true;
      ws.on('pong', () => {
        isAlive = true;
      });
      const heartbeat = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) {
          clearInterval(heartbeat);
          return;
        }
        if (!isAlive) {
          clearInterval(heartbeat);
          ws.terminate();
          return;
        }
        isAlive = false;
        try {
          ws.ping();
        } catch {
          ws.terminate();
        }
      }, 15_000);
      heartbeat.unref?.();

      ws.on('message', (data: RawData, isBinary: boolean) => {
        if (isBinary) {
          closeServerWs(ws, 4002, 'Binary frames are not supported');
          return;
        }
        let message: any;
        try {
          message = JSON.parse(data.toString('utf8'));
        } catch {
          closeServerWs(ws, 4002, 'Invalid JSON relay message');
          return;
        }
        if (!message || typeof message !== 'object' || Array.isArray(message) || typeof message.type !== 'string') {
          closeServerWs(ws, 4002, 'Malformed relay message schema');
          return;
        }

        isAlive = true;
        db.prepare('UPDATE mac_companion_devices SET last_seen_at = ? WHERE id = ?').run(now(), device.id);

        if (message.type === 'register') {
          if (message.tcc && typeof message.tcc === 'object') {
            companionTcc = message.tcc as MacTccStatus;
          }
          if (Array.isArray(message.roots)) {
            const r = sanitizeRootsList(message.roots);
            if (r.ok && r.roots.length) {
              companionRootsCache = r.roots;
              const active = getActiveDevice();
              if (active && parseDeviceRoots(active).length === 0) {
                db.prepare('UPDATE mac_companion_devices SET approved_roots = ? WHERE id = ?').run(
                  JSON.stringify(r.roots),
                  active.id,
                );
              }
            }
          }
          const latest = getActiveDevice();
          ws.send(
            JSON.stringify({
              type: 'registered',
              enabled: latest ? !!latest.enabled : false,
              permissions: parseDevicePermissions(latest),
              roots: parseDeviceRoots(latest).length ? parseDeviceRoots(latest) : companionRootsCache,
            }),
          );
          return;
        }

        if (message.type === 'pong' || message.type === 'heartbeat') {
          return;
        }

        if (message.type === 'status') {
          if (message.tcc && typeof message.tcc === 'object') companionTcc = message.tcc as MacTccStatus;
          if (Array.isArray(message.roots)) {
            const r = sanitizeRootsList(message.roots);
            if (r.ok) companionRootsCache = r.roots;
          }
          return;
        }

        if (message.type === 'result') {
          if (
            typeof message.id !== 'string' ||
            !message.id ||
            typeof message.status !== 'number' ||
            !Number.isInteger(message.status) ||
            typeof message.body !== 'object' ||
            message.body === null ||
            Array.isArray(message.body)
          ) {
            closeServerWs(ws, 4002, 'Invalid result frame schema');
            return;
          }

          const entry = pending.get(message.id);
          if (!entry || entry.socket !== ws) {
            // Replay or unknown request ID rejection
            rejectedUnknownOrReplayCount++;
            return;
          }
          pending.delete(message.id);
          clearTimeout(entry.timer);
          entry.cleanupSignal?.();

          if (entry.clientSocket && entry.clientSocket.readyState === WebSocket.OPEN) {
            entry.clientSocket.send(JSON.stringify(message));
          }

          if (message.status >= 400) {
            entry.reject(
              new MacRelayError(
                typeof message.body?.error === 'string' ? message.body.error : 'Mac action failed',
                message.status,
                'companion_error',
              ),
            );
          } else {
            entry.resolve(message.body);
          }
          return;
        }

        closeServerWs(ws, 4002, 'Unsupported relay message type');
      });

      ws.on('close', () => {
        clearInterval(heartbeat);
        if (companion === ws) {
          companion = null;
          companionDeviceId = null;
        }
        for (const [id, entry] of pending) {
          if (entry.socket !== ws) continue;
          clearTimeout(entry.timer);
          entry.cleanupSignal?.();
          pending.delete(id);
          if (entry.clientSocket && entry.clientSocket.readyState === WebSocket.OPEN) {
            try {
              entry.clientSocket.send(
                JSON.stringify({ type: 'result', id, status: 503, body: { error: 'Mac disconnected' } }),
              );
            } catch {
              // Ignore
            }
          }
          entry.reject(new MacRelayError('Paired Mac disconnected', 503, 'disconnected'));
        }
      });
    });
  });

  // Owner-authenticated browser control WebSocket (if used)
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/api/mac-control') return;
    const origin = req.headers.origin;
    if (!origin || !isAllowedBrowserOrigin(origin)) {
      rejectUpgrade(socket, 403, 'Forbidden origin');
      return;
    }
    const user = userFromCookieHeader(req.headers.cookie);
    if (
      !user ||
      user.email.toLowerCase() !== env.ownerEmail.toLowerCase() ||
      !db.prepare('SELECT 1 FROM users WHERE id = ?').get(user.id)
    ) {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }
    wss.handleUpgrade(req, socket, head, (client) => {
      client.on('message', async (raw, isBinary) => {
        if (isBinary) {
          client.close(4002, 'Binary frames not supported');
          return;
        }
        let message: any;
        try {
          message = JSON.parse(raw.toString('utf8'));
        } catch {
          client.close(4002, 'Invalid JSON');
          return;
        }
        if (!message || typeof message !== 'object' || typeof message.action !== 'string') {
          client.send(JSON.stringify({ error: 'Unsupported action' }));
          return;
        }
        try {
          const res = await requestMacAction(message.action, message.body ?? {}, { userId: user.id });
          if (client.readyState === WebSocket.OPEN) {
            client.send(JSON.stringify({ type: 'result', status: 200, body: res }));
          }
        } catch (err: any) {
          if (client.readyState === WebSocket.OPEN) {
            client.send(
              JSON.stringify({
                error: err?.message ?? 'Mac action failed',
                status: err instanceof MacRelayError ? err.status : 500,
              }),
            );
          }
        }
      });
    });
  });
}

export function isAllowedBrowserOrigin(origin: string): boolean {
  try {
    const allowed = new Set([
      new URL(env.appUrl).origin,
      new URL(env.serverUrl).origin,
      `http://localhost:${env.port}`,
      `http://127.0.0.1:${env.port}`,
    ]);
    return allowed.has(origin);
  } catch {
    return false;
  }
}

/**
 * Strict Owner + CSRF middleware for all browser control endpoints.
 */
export const requireOwnerAndCsrf: MiddlewareHandler<AuthVars> = async (c, next) => {
  const sessionToken = getCookie(c, 'grokbot_session');
  const user = userFromToken(sessionToken);
  if (!user) {
    return c.json({ error: 'unauthenticated' }, 401);
  }
  const dbUser = db.prepare('SELECT id, email FROM users WHERE id = ?').get(user.id) as { id: string; email: string } | undefined;
  if (!dbUser || dbUser.email.toLowerCase() !== env.ownerEmail.toLowerCase()) {
    return c.json({ error: 'Owner authorization required' }, 403);
  }

  const fetchSite = c.req.header('Sec-Fetch-Site');
  if (fetchSite === 'cross-site') {
    return c.json({ error: 'Cross-site requests are not allowed' }, 403);
  }

  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    const origin = c.req.header('Origin');
    if (!origin || !isAllowedBrowserOrigin(origin)) {
      return c.json({ error: 'CSRF validation failed: valid Origin header is required' }, 403);
    }
    const contentType = c.req.header('Content-Type') ?? '';
    if (!contentType.toLowerCase().includes('application/json')) {
      return c.json({ error: 'CSRF validation failed: Content-Type must be application/json' }, 403);
    }
  }

  c.set('user', user);
  await next();
};

async function readJsonBody(c: Context): Promise<{ ok: true; data: Record<string, any> } | { ok: false; error: string }> {
  const raw = await c.req.text();
  if (!raw.trim()) return { ok: true, data: {} };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'Request body must be a JSON object' };
    }
    return { ok: true, data: parsed as Record<string, any> };
  } catch {
    return { ok: false, error: 'Malformed JSON body' };
  }
}

export const macRelayApi = new Hono<AuthVars>();

// Public to the Mac companion holding a valid single-use pairing code.
macRelayApi.post('/pair/exchange', async (c) => {
  if (c.req.header('Sec-Fetch-Site') === 'cross-site') {
    return c.json({ error: 'Cross-site requests are not allowed' }, 403);
  }
  const contentType = c.req.header('Content-Type') ?? '';
  if (!contentType.toLowerCase().includes('application/json')) {
    return c.json({ error: 'Content-Type must be application/json' }, 400);
  }
  const parsed = await readJsonBody(c);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  try {
    const exchanged = exchangeMacPairingCode(
      parsed.data.code ?? parsed.data.pairingCode,
      parsed.data.deviceName,
      parsed.data.roots,
    );
    return c.json({ ok: true, ...exchanged });
  } catch (err: any) {
    const status = err instanceof MacRelayError ? err.status : 400;
    return c.json({ error: err?.message ?? 'Pairing failed' }, status as any);
  }
});

// All browser control endpoints below require owner session + CSRF check.
macRelayApi.use('*', requireOwnerAndCsrf);

macRelayApi.get('/status', async (c) => {
  const status = await requestMacAction('status', {}, { userId: c.get('user').id });
  return c.json(status);
});

macRelayApi.post('/status', async (c) => {
  const parsed = await readJsonBody(c);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  const status = await requestMacAction('status', {}, { userId: c.get('user').id });
  return c.json(status);
});

macRelayApi.post('/pair/start', async (c) => {
  const parsed = await readJsonBody(c);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  const user = c.get('user');
  const pair = startMacPairing(user.id, parsed.data.deviceName);
  return c.json({ ok: true, ...pair });
});

macRelayApi.post('/permissions', async (c) => {
  const parsed = await readJsonBody(c);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  try {
    const status = await updateMacPermissions({
      enabled: parsed.data.enabled,
      permissions: parsed.data.permissions,
      roots: parsed.data.roots,
    });
    return c.json(status);
  } catch (err: any) {
    const status = err instanceof MacRelayError ? err.status : 400;
    return c.json({ error: err?.message ?? 'Could not update Mac permissions' }, status as any);
  }
});

macRelayApi.post('/control', async (c) => {
  const parsed = await readJsonBody(c);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  try {
    const status = await updateMacPermissions({
      enabled: parsed.data.enabled,
      permissions: parsed.data.permissions,
      roots: parsed.data.roots,
    });
    return c.json(status);
  } catch (err: any) {
    const status = err instanceof MacRelayError ? err.status : 400;
    return c.json({ error: err?.message ?? 'Could not update Mac control' }, status as any);
  }
});

macRelayApi.post('/emergency-stop', async (c) => {
  const parsed = await readJsonBody(c);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  const status = triggerMacEmergencyStop(
    typeof parsed.data.reason === 'string' && parsed.data.reason.trim()
      ? parsed.data.reason.trim()
      : 'Emergency stop triggered by owner',
  );
  return c.json({ ok: true, ...status });
});

macRelayApi.post('/revoke', async (c) => {
  const parsed = await readJsonBody(c);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  const status = revokeMacDevice(c.get('user').id);
  return c.json({ ok: true, ...status });
});
