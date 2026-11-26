import { useState } from 'react';
import { downloadFile } from '../lib/download';
export function DownloadButton({ href, filename, children, primary = false }: { href: string; filename: string; children: string; primary?: boolean }) {
  const [busy, setBusy] = useState(false); const [note, setNote] = useState(''); const [failed, setFailed] = useState(false);
  return <div className="download-control"><button type="button" className={`cfg-btn cfg-btn--${primary ? 'primary' : 'secondary'}`} disabled={busy} onClick={async () => {
    setBusy(true); setNote(''); setFailed(false);
    try { await downloadFile(href, filename); setNote('File prepared. Choose where to save it if prompted.'); }
    catch (e) { setFailed(true); setNote((e as Error).message); }
    finally { setBusy(false); }
  }}>{busy ? 'Preparing download…' : children}</button>{note && <span role={failed ? 'alert' : 'status'} className={failed ? 'cfg-error' : 'cfg-field__hint'}>{note}</span>}</div>;
}
