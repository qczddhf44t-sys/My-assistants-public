import path from 'node:path';
import { env } from './env.js';
import { desktopRequest } from './providers/computer.js';

export const MAX_DESKTOP_STAGE_BYTES = 25_000_000;

export interface StagedDesktopFile {
  ok: true;
  filename: string;
  desktop_path: string;
  relative_path: string;
  size: number;
}

export function normalizeDesktopDestination(filename: string, destination?: string): string {
  const raw = (destination?.trim() || `library/${path.basename(filename)}`).replace(/\\/g, '/');
  const parts = raw.split('/');
  if (!raw || raw.startsWith('/') || parts.some((p) => !p || p === '.' || p === '..')) {
    throw new Error('Use a relative path inside your desktop workspace (for example "library/portrait.png").');
  }
  const safeParts = parts.map((p) => p.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120));
  if (safeParts.some((p) => !p || p.startsWith('.'))) {
    throw new Error('Use a visible filename inside your desktop workspace.');
  }
  return safeParts.join('/');
}

export async function stageFileToDesktop(
  botId: string,
  filename: string,
  content: Buffer,
  destination?: string,
): Promise<StagedDesktopFile> {
  if (env.computerProvider !== 'self-hosted') {
    throw new Error('Staging Library files onto the desktop requires the self-hosted Linux desktop.');
  }
  if (content.length > MAX_DESKTOP_STAGE_BYTES) {
    throw new Error(`File exceeds the ${MAX_DESKTOP_STAGE_BYTES / 1_000_000} MB desktop transfer limit.`);
  }
  const relPath = normalizeDesktopDestination(filename, destination);
  const res = await desktopRequest<{ ok: boolean; path: string; relative_path: string; size?: number }>(
    botId,
    'stage_file',
    { name: relPath, base64: content.toString('base64') },
  );
  return {
    ok: true,
    filename: path.basename(filename),
    desktop_path: res.path,
    relative_path: res.relative_path,
    size: res.size ?? content.length,
  };
}

export function syncArtifactToDesktopBestEffort(botId: string, filename: string, content: Buffer): void {
  if (env.computerProvider !== 'self-hosted' || !env.desktopToken || content.length > MAX_DESKTOP_STAGE_BYTES) return;
  void stageFileToDesktop(botId, filename, content).catch(() => {});
}
