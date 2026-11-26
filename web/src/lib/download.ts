/** Authenticated same-origin downloads, shared by backups, exports and desktop files. */
export async function downloadFile(href: string, fallbackName = 'download') {
  const url = new URL(href, location.href);
  if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) throw new Error('This file is not an assistant download.');
  const response = await fetch(url.href, { credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
  if (!response.ok) throw new Error(response.status === 401 ? 'Your sign-in expired. Sign in again and retry the download.' : `Could not prepare the download (${response.status}). Please retry.`);
  const type = (response.headers.get('content-type') ?? '').toLowerCase();
  if (!response.headers.get('content-disposition')?.toLowerCase().startsWith('attachment') && (type.includes('application/json') || type.includes('text/html'))) throw new Error('The server returned a page instead of a file. Sign in again or retry.');
  const blob = await response.blob();
  if (!blob.size) throw new Error('The server returned an empty file. Please retry.');
  const disposition = response.headers.get('content-disposition') ?? '';
  const match = disposition.match(/filename="([^"]+)"/i);
  const name = (match?.[1] ?? fallbackName).split(/[\\/]/).pop()?.split('').filter(c => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127).join('') || 'download';
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a'); link.href = objectUrl; link.download = name;
  document.body.appendChild(link);
  try { link.click(); } finally { link.remove(); setTimeout(() => URL.revokeObjectURL(objectUrl), 60000); }
}
