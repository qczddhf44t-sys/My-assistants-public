import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { saveArtifact } from './artifacts.js';
import { syncArtifactToDesktopBestEffort } from './desktop-files.js';
import type { MediaAttachment } from './types.js';
import { detectUpload } from './uploads.js';

export const MAX_IMAGE_BYTES = 5_000_000;
export const MAX_VIDEO_BYTES = 50_000_000;

export function decodeMediaBase64(value: string, limit: number) {
  const base64 = value.replace(/^data:image\/(?:png|jpeg|gif|webp);base64,/i, '');
  if (base64.length > 4 * Math.ceil(limit / 3) || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64) || base64.length % 4 === 1) {
    throw new Error('Invalid or oversized media data');
  }
  const bytes = Buffer.from(base64, 'base64');
  if (!bytes.length || bytes.length > limit) throw new Error('Invalid or oversized media data');
  return bytes;
}

export function saveMediaAttachment(botId: string, label: string, bytes: Buffer, imageOnly = false): MediaAttachment {
  const detected = detectUpload(label, '', bytes);
  const isImage = detected.kind === 'image';
  const isMp4 = bytes.length >= 12 && bytes.subarray(4, 8).toString() === 'ftyp';
  const isWebm = bytes.length >= 4 && bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  if (!isImage && (imageOnly || !(isMp4 || isWebm))) throw new Error('Use an image or an MP4/WebM video');
  const mime = isImage ? detected.mime : isWebm ? 'video/webm' : 'video/mp4';
  const ext = mime.split('/')[1];
  const filename = `${label.replace(/\.[a-z0-9]+$/i, '').slice(0, 100)}.${ext}`;
  const saved = saveArtifact(botId, filename, bytes, isImage ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES);
  syncArtifactToDesktopBestEffort(botId, saved.name, bytes);
  return { name: saved.name, url: saved.url, mime };
}

export function readGeneratedImage(home: string, result: { savedPath?: string; result?: string }) {
  if (typeof result.savedPath === 'string') {
    try {
      const root = realpathSync(path.join(home, 'generated_images'));
      const file = realpathSync(result.savedPath);
      if (!file.startsWith(`${root}${path.sep}`)) throw new Error('Image path is outside the account output directory');
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size > MAX_IMAGE_BYTES) throw new Error('Invalid or oversized image file');
        const bytes = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < bytes.length) {
          const count = readSync(fd, bytes, offset, bytes.length - offset, null);
          if (!count) throw new Error('Image file changed while reading');
          offset += count;
        }
        return bytes;
      } finally { closeSync(fd); }
    } catch (error) {
      if (typeof result.result !== 'string') throw error;
    }
  }
  if (typeof result.result === 'string') return decodeMediaBase64(result.result, MAX_IMAGE_BYTES);
  throw new Error('Image result has no readable file');
}
