import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32, zipStore } from '../../server/src/lib/zip-store.js';

test('crc32 matches the ZIP PKZIP value for a known string', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
});

test('zipStore writes a valid local header, central directory, and file body', () => {
  const buf = zipStore([
    { name: 'preferences.md', data: Buffer.from('# Preferences\n', 'utf8') },
    { name: 'memories/note.md', data: Buffer.from('Likes concise answers.\n', 'utf8') },
  ]);
  assert.equal(buf.readUInt32LE(0), 0x04034b50);
  const name = buf.slice(30, 30 + 'preferences.md'.length).toString('utf8');
  assert.equal(name, 'preferences.md');
  assert.ok(buf.includes(Buffer.from('Likes concise answers.')));
  assert.equal(buf.readUInt32LE(buf.length - 22), 0x06054b50);
  assert.equal(buf.readUInt16LE(buf.length - 14), 2);
});
