import { useEffect, useRef, useState } from 'react';
import { validateRemoteText } from '../lib/remoteClipboard';
import '../styles/clipboard.css';

export function RemoteClipboard({ paste, enabled }: { paste: (text: string, terminal: boolean) => Promise<void>; enabled: boolean }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [note, setNote] = useState('');
  const [reading, setReading] = useState(false);
  const [terminal, setTerminal] = useState(false);
  const [sending, setSending] = useState(false);
  const readId = useRef(0);
  useEffect(() => {
    readId.current++;
    setText(''); setNote(''); setOpen(false); setReading(false); setSending(false);
    return () => { readId.current++; };
  }, [enabled, paste]);
  const read = async () => {
    if (!enabled) return;
    const id = ++readId.current;
    setReading(true); setNote('');
    try {
      if (!navigator.clipboard?.readText) throw new Error('Clipboard reading is unavailable. Paste into the text box with ⌘V, Ctrl+V, or your phone’s Paste menu.');
      const value = await navigator.clipboard.readText();
      if (id !== readId.current) return;
      if (value) validateRemoteText(value);
      setText(value);
      if (!value) setNote('Your clipboard has no text.');
    } catch (error) {
      if (id === readId.current) setNote(error instanceof Error && error.message.startsWith('Paste at most') ? error.message : 'Paste into the text box with ⌘V, Ctrl+V, or your phone’s Paste menu.');
    } finally { if (id === readId.current) setReading(false); }
  };
  const send = async () => {
    const id = readId.current;
    setSending(true);
    try {
      await paste(text, terminal);
      if (id === readId.current) { setText(''); setNote('Paste sent to the focused remote app.'); }
    } catch (error) {
      if (id === readId.current) setNote((error as Error).message);
    } finally { if (id === readId.current) setSending(false); }
  };
  return <div className="remote-clipboard">
    <button type="button" disabled={!enabled} aria-expanded={open} onClick={() => { setOpen(!open); setText(''); setNote(''); readId.current++; setReading(false); if (open) setSending(false); else void read(); }}>Paste text</button>
    {open && <div className="remote-clipboard__panel">
      <label htmlFor="remote-clipboard-text">Text to paste into the remote computer</label>
      <p>First click the destination field in the remote app. Paste your copied text here, then choose Paste into remote. Text is cleared after sending and is not saved in chat.</p>
      <textarea id="remote-clipboard-text" rows={4} value={text} onChange={e => setText(e.target.value)} maxLength={65536} placeholder="Paste here with ⌘V / Ctrl+V, or use your phone’s Paste menu…" />
      <label><input type="checkbox" checked={terminal} onChange={e => setTerminal(e.target.checked)} /> Terminal shortcut (Ctrl+Shift+V)</label>
      <div className="remote-clipboard__actions"><button type="button" disabled={reading || !enabled} onClick={() => void read()}>{reading ? 'Reading…' : 'Use my clipboard'}</button><button type="button" disabled={!enabled || !text || reading || sending} onClick={() => void send()}>{sending ? 'Pasting…' : 'Paste into remote'}</button><button type="button" onClick={() => { readId.current++; setText(''); setNote(''); setReading(false); setSending(false); setOpen(false); }}>Close paste panel</button></div>
      <small>Text only, up to 64 KB. Review multiline terminal commands before pasting.</small>
      {note && <span role="status">{note}</span>}
    </div>}
  </div>;
}
