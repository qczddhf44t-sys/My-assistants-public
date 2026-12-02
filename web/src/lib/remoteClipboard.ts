/** Use only the existing, user-controlled VNC session. Never reads a local clipboard. */
export interface ClipboardSession {
  clipboardPasteFrom(text: string): void;
  sendKey(keysym: number, code: string, down?: boolean): void;
}
export function validateRemoteText(text: string) {
  if (!text) throw new Error('Paste some text first.');
  if (text.includes('\0') || new TextEncoder().encode(text).length > 65536) throw new Error('Paste at most 64 KB of plain text at a time.');
}

export function pasteRemoteText(session: ClipboardSession | null, enabled: boolean, text: string, terminal = false) {
  if (!enabled || !session) throw new Error('Take control of a connected computer before pasting.');
  validateRemoteText(text);
  session.clipboardPasteFrom(text);
  // The clipboard travels on the same ordered VNC connection as the paste shortcut.
  // Do not focus the browser canvas: that can forward local keys unexpectedly.
  try {
    session.sendKey(0xffe3, 'ControlLeft', true);
    if (terminal) session.sendKey(0xffe1, 'ShiftLeft', true);
    session.sendKey(0x76, 'KeyV', true);
  } finally {
    try { session.sendKey(0x76, 'KeyV', false); }
    finally {
      try { if (terminal) session.sendKey(0xffe1, 'ShiftLeft', false); }
      finally { session.sendKey(0xffe3, 'ControlLeft', false); }
    }
  }
}
