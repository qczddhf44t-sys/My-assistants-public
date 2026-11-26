import { PDFParse } from 'pdf-parse';

const textExtensions = new Set(['.txt','.md','.csv','.json','.html','.css','.js','.ts','.tsx','.jsx','.xml','.yaml','.yml']);
const videoExtensions = new Set(['.mp4','.mov','.m4v','.webm']);
const extension = (name: string) => name.toLowerCase().match(/\.[a-z0-9]+$/)?.[0] ?? '';

export function detectUpload(name: string, claimed: string, buffer: Buffer) {
  if (buffer.subarray(0,5).toString() === '%PDF-') return {kind:'pdf' as const,mime:'application/pdf'};
  if (buffer.length>=8 && buffer.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return {kind:'image' as const,mime:'image/png'};
  if (buffer.length>=3 && buffer[0]===0xff && buffer[1]===0xd8 && buffer[2]===0xff) return {kind:'image' as const,mime:'image/jpeg'};
  if (buffer.length>=12 && buffer.subarray(0,4).toString()==='RIFF' && buffer.subarray(8,12).toString()==='WEBP') return {kind:'image' as const,mime:'image/webp'};
  if (buffer.subarray(0,4).toString()==='GIF8') return {kind:'image' as const,mime:'image/gif'};
  const ext = extension(name);
  if (
    (buffer.length >= 12 && buffer.subarray(4, 8).toString() === 'ftyp') ||
    (buffer.length >= 4 && buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) ||
    claimed.startsWith('video/') ||
    videoExtensions.has(ext)
  ) {
    const mime = ext === '.mov' ? 'video/quicktime' : ext === '.webm' ? 'video/webm' : 'video/mp4';
    return { kind: 'video' as const, mime };
  }
  if ((claimed.startsWith('text/') || textExtensions.has(ext)) && !buffer.subarray(0,4096).includes(0)) return {kind:'text' as const,mime:claimed.startsWith('text/')?claimed:'text/plain'};
  throw new Error('Accepted formats: image, video clip, PDF or text file.');
}

export async function inspectUpload(name: string, claimed: string, buffer: Buffer) {
  const detected=detectUpload(name,claimed,buffer);
  let extractedText='';
  if(detected.kind==='pdf') {
    const parser=new PDFParse({data:buffer});
    try { extractedText=(await parser.getText()).text.trim().slice(0,50_000); }
    finally { await parser.destroy(); }
  }
  if(detected.kind==='text') extractedText=buffer.toString('utf8').trim().slice(0,50_000);
  return {...detected,extractedText};
}

export function mimeForArtifact(name:string,buffer:Buffer) {
  try{return detectUpload(name,'',buffer).mime;}catch{return 'application/octet-stream';}
}
