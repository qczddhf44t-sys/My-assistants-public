import { readWeb } from './read-web.js';

export interface CalendarEvent { id: string; title: string; start: number; end: number; location?: string; allDay: boolean; account?: string }

const unfold = (ics: string) => ics.replace(/\r?\n[ \t]/g, '');
const unescapeText = (value: string) => value.replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1').trim();

function parseDate(key: string, value: string): { time: number; allDay: boolean } | null {
  const allDay = /VALUE=DATE/i.test(key) || /^\d{8}$/.test(value);
  if (allDay) {
    const m = value.match(/^(\d{4})(\d{2})(\d{2})$/);
    return m ? { time: Date.UTC(+m[1], +m[2] - 1, +m[3]), allDay: true } : null;
  }
  const m = value.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/);
  if (!m) return null;
  const time = m[7]
    ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0))
    : new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0)).getTime();
  return { time, allDay: false };
}

export function parseIcs(ics: string): CalendarEvent[] {
  const events: CalendarEvent[] = [];
  for (const block of unfold(ics).split('BEGIN:VEVENT').slice(1)) {
    const fields = new Map<string, { key: string; value: string }>();
    for (const line of block.split(/\r?\n/)) {
      const colon = line.indexOf(':');
      if (colon < 1) continue;
      const key = line.slice(0, colon); const name = key.split(';')[0].toUpperCase();
      if (!fields.has(name)) fields.set(name, { key, value: line.slice(colon + 1) });
    }
    const startField = fields.get('DTSTART');
    if (!startField) continue;
    const start = parseDate(startField.key, startField.value);
    if (!start) continue;
    const endField = fields.get('DTEND');
    const end = endField ? parseDate(endField.key, endField.value)?.time : undefined;
    const uid = fields.get('UID')?.value ?? `${start.time}-${events.length}`;
    events.push({
      id: createSafeId(uid), title: unescapeText(fields.get('SUMMARY')?.value ?? 'Sans titre'),
      start: start.time, end: end ?? start.time + (start.allDay ? 86_400_000 : 3_600_000),
      location: fields.get('LOCATION') ? unescapeText(fields.get('LOCATION')!.value) : undefined, allDay: start.allDay,
    });
  }
  return events.sort((a, b) => a.start - b.start);
}

const createSafeId = (value: string) => Buffer.from(value).toString('base64url').slice(0, 80);

export async function fetchCalendar(url: string, from = Date.now() - 86_400_000, to = Date.now() + 7 * 86_400_000, signal?: AbortSignal) {
  const source = await readWeb(url, signal, 0, true);
  return parseIcs(source.text).filter((event) => event.end >= from && event.start <= to).slice(0, 100);
}
