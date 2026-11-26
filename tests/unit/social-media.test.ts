import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'social-media-test-'));
process.env.SESSION_SECRET = 'social-media-test-secret';
process.env.DB_PATH = path.join(temp, 'test.db');
process.env.NODE_ENV = 'test';

const { detectSocialPlatform, validatePublicSocialUrl } = await import('../../server/src/social-media.js');
const { detectUpload } = await import('../../server/src/uploads.js');

test('detectSocialPlatform identifies major social media platforms', () => {
  assert.equal(detectSocialPlatform('https://www.instagram.com/reel/C9abc123/'), 'instagram');
  assert.equal(detectSocialPlatform('https://www.tiktok.com/@creator/video/123456'), 'tiktok');
  assert.equal(detectSocialPlatform('https://youtube.com/shorts/abc123'), 'youtube');
  assert.equal(detectSocialPlatform('https://youtu.be/abc123'), 'youtube');
  assert.equal(detectSocialPlatform('https://x.com/user/status/1234567890'), 'x');
  assert.equal(detectSocialPlatform('https://www.reddit.com/r/programming/comments/abc/test/'), 'reddit');
  assert.equal(detectSocialPlatform('https://www.threads.net/@user/post/xyz'), 'threads');
});

test('validatePublicSocialUrl rejects private IPs, non-HTTP schemes, and embedded credentials', () => {
  assert.equal(validatePublicSocialUrl('https://www.instagram.com/reel/C9abc123/').hostname, 'www.instagram.com');
  assert.throws(() => validatePublicSocialUrl('http://127.0.0.1:8787/api/health'), /Private or loopback/);
  assert.throws(() => validatePublicSocialUrl('http://192.168.1.5/admin'), /Private or loopback/);
  assert.throws(() => validatePublicSocialUrl('http://10.0.0.1/secret'), /Private or loopback/);
  assert.throws(() => validatePublicSocialUrl('file:///etc/passwd'), /Only http: and https:/);
  assert.throws(() => validatePublicSocialUrl('https://user:pass@instagram.com/reel/123'), /embedded credentials/);
});

test('detectUpload accepts MP4 video clips for Reel / video interpretation', () => {
  const mp4Header = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
  const res = detectUpload('reel.mp4', 'video/mp4', mp4Header);
  assert.equal(res.kind, 'video');
  assert.equal(res.mime, 'video/mp4');
});
