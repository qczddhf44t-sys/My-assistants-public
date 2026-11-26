import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const mobile = readFileSync(join(root, 'web/src/styles/mobile.css'), 'utf8');
const repairs = readFileSync(join(root, 'web/src/styles/repairs.css'), 'utf8');
const chat = readFileSync(join(root, 'web/src/styles/chat.css'), 'utf8');
const chatView = readFileSync(join(root, 'web/src/components/ChatView.tsx'), 'utf8');
const ios = readFileSync(join(root, 'desktop/ios/MyAssistant/AssistantViewController.swift'), 'utf8');

test('phone header stays on one row and pins the overflow button', () => {
  assert.match(mobile, /\.chat\.chat--phone\s*>\s*\.chat__header--phone[\s\S]*?flex-wrap:\s*nowrap/);
  assert.match(mobile, /grid-template-columns:\s*44px minmax\(0, 1fr\) 44px/);
  assert.match(mobile, /\.chat__ident\s*\{[^}]*min-width:\s*0/);
  assert.match(mobile, /\.chat__ident-name-text\s*\{[^}]*text-overflow:\s*ellipsis/);
  assert.match(mobile, /\.chat__overflow-anchor\s*\{[^}]*justify-self:\s*end/);
  assert.match(chatView, /chat__ident-name-text/);
  assert.match(repairs, /\.chat__header:not\(\.chat__header--phone\)\{flex-wrap:wrap\}/);
  assert.doesNotMatch(repairs, /@container \(max-width:600px\)\s*\{\s*\.chat__header\{flex-wrap:wrap\}/);
});

test('bubbles size to their text and only break long tokens', () => {
  assert.match(chat, /\.bubble-wrap\s*\{[^}]*width:\s*fit-content/);
  assert.match(chat, /\.bubble\s*\{[\s\S]*?width:\s*fit-content/);
  assert.match(chat, /\.bubble\s*\{[\s\S]*?overflow-wrap:\s*break-word/);
  assert.match(chat, /\.bubble\s*\{[\s\S]*?word-break:\s*normal/);
  assert.match(chat, /\.bubble\s*\{[\s\S]*?min-width:\s*auto/);
  assert.doesNotMatch(chat, /\.bubble\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(mobile, /\.chat(?:\.chat)?--phone \.bubble-wrap \{[^}]*max-width:\s*85%/);
});

test('iOS wrapper hides the keyboard form accessory bar', () => {
  assert.match(ios, /InputAccessoryHider/);
  assert.match(ios, /inputAccessoryView/);
  assert.match(ios, /leadingBarButtonGroups = \[\]/);
  assert.match(ios, /webCacheVersion = "14"/);
});
