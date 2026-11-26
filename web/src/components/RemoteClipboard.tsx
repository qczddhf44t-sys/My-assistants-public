import { useEffect, useRef, useState } from 'react';
import { pasteRemoteText, type ClipboardSession } from '../lib/remoteClipboard';
import '../styles/clipboard.css';

export function RemoteClipboard({ session, enabled }: { session: ClipboardSession | null; enabled: boolean }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [note, setNote] = useState('');
  const [reading, setReading] = useState(false);
  const [terminal, setTerminal] = useState(false);
  const active = useRef({ session, enabled });
  active.current = { session, enabled };
  const readId = useRef(0);
  useEffect(() => {
    readId.current++;
    setText(''); setNote(''); setOpen(false); setReading(false);
    return () => { readId.current++; };
  }, [session, enabled]);
  const read = async () => {
    if (!enabled || !session) return;
    const id = ++readId.current;
    setReading(true); setNote('');
    try {
      if (!navigator.clipboard?.readText) throw new Error('Clipboard reading is unavailable. Paste into the text box with ⌘V, Ctrl+V, or your phone’s Paste menu.');
      const value = await navigator.clipboard.readText();
      if (id !== readId.current || active.current.session !== session || !active.current.enabled) return;
      if (new TextEncoder().encode(value).length > 65536) throw new Error('Copy at most 64 KB of text at a time.');
      setText(value);
      if (!value) setNote('Your clipboard has no text. Images and files can use the upload control.');
    } catch (error) {
      if (id === readId.current) setNote(error instanceof Error && error.message.startsWith('Clipboard reading') ? error.message : 'Could not read your clipboard. Paste into the text box with ⌘V, Ctrl+V, or your phone’s Paste menu.');
    } finally { if (id === readId.current) setReading(false); }
  };
  const send = () => {
    try {
      pasteRemoteText(active.current.session, active.current.enabled, text, terminal);
      setText(''); setNote('Paste request sent to the focused remote app. No Enter key was sent.');
    } catch (error) { setNote((error as Error).message); }
  };
  return <div className="remote-clipboard">
    <button type="button" disabled={!enabled} aria-expanded={open} onClick={() => { setOpen(!open); setText(''); setNote(''); readId.current++; setReading(false); }}>Paste text</button>
    {!enabled && <small>Take control and connect to paste.</small>}
    {open && <div className="remote-clipboard__panel">
      <label htmlFor="remote-clipboard-text">Text to paste into the remote computer</label>
      <p>First click the destination field in the remote app. Paste your copied text here, then choose Paste into remote. Text is cleared after sending and is not saved in chat.</p>
      <textarea id="remote-clipboard-text" rows={4} value={text} onChange={e => setText(e.target.value)} maxLength={65536} placeholder="Paste here with ⌘V / Ctrl+V, or use your phone’s Paste menu…" />
      <label><input type="checkbox" checked={terminal} onChange={e => setTerminal(e.target.checked)} /> Terminal shortcut (Ctrl+Shift+V)</label>
      <div className="remote-clipboard__actions"><button type="button" disabled={reading || !enabled} onClick={() => void read()}>{reading ? 'Reading…' : 'Use my clipboard'}</button><button type="button" disabled={!enabled || !text || reading} onClick={send}>Paste into remote</button><button type="button" onClick={() => { readId.current++; setText(''); setNote(''); setReading(false); setOpen(false); }}>Close paste panel</button></div>
      <small>Text only, up to 64 KB. Some VNC servers may replace emoji or non-Latin characters. In terminals, review multiline commands before pasting: newlines can run commands.</small>
    </div>}
    {note && <span role="status">{note}</span>}
  </div>;
}
