#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const repo = path.resolve(import.meta.dirname, '..');
const outDir = path.join(repo, 'web/public/icons');
fs.mkdirSync(outDir, { recursive: true });

if (process.platform !== 'darwin') {
  console.error('Icon rendering uses the macOS Swift renderer in desktop/shared/render-icons.swift.');
  process.exit(1);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-icons-'));
const bin = path.join(tmp, 'render-icons');
const compile = spawnSync('swiftc', ['-O', '-framework', 'AppKit', path.join(repo, 'desktop/shared/render-icons.swift'), '-o', bin], { stdio: 'inherit' });
if (compile.status !== 0) process.exit(compile.status ?? 1);
const run = spawnSync(bin, ['--out', tmp], { stdio: 'inherit' });
if (run.status !== 0) process.exit(run.status ?? 1);

for (const file of ['icon-192.png', 'icon-512.png', 'icon-maskable-192.png', 'icon-maskable-512.png', 'apple-touch-icon.png']) {
  fs.copyFileSync(path.join(tmp, file), path.join(outDir, file));
}
const iosIcon = path.join(repo, 'desktop/ios/MyAssistant/Assets.xcassets/AppIcon.appiconset/icon-1024.png');
if (fs.existsSync(path.dirname(iosIcon))) {
  fs.copyFileSync(path.join(tmp, 'icon-1024.png'), iosIcon);
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log('Wrote PWA icons to', outDir);
