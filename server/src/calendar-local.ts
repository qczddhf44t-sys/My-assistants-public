import { db, now } from './db.js';
import { saveArtifact } from './artifacts.js';
import type { CalendarEvent } from './calendar.js';

export interface LocalCalendarInput {
  title: string;
  start: number;
  end?: number;
  location?: string;
  notes?: string;
  allDay?: boolean;
}

function icsDate(ms: number, allDay = false): string {
  const d = new Date(ms);
  if (allDay) return d.toISOString().slice(0, 10).replace(/-/g, '');
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function icsEscape(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
}

export function buildEventIcs(opts: { uid: string; title: string; start: number; end: number; location?: string; notes?: string; allDay?: boolean }): string {
  const stamp = icsDate(Date.now());
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Personal Assistant//Calendar//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${opts.uid}`,
    `DTSTAMP:${stamp}`,
    opts.allDay ? `DTSTART;VALUE=DATE:${icsDate(opts.start, true)}` : `DTSTART:${icsDate(opts.start)}`,
    opts.allDay ? `DTEND;VALUE=DATE:${icsDate(opts.end, true)}` : `DTEND:${icsDate(opts.end)}`,
    `SUMMARY:${icsEscape(opts.title)}`,
  ];
  if (opts.location) lines.push(`LOCATION:${icsEscape(opts.location)}`);
  if (opts.notes) lines.push(`DESCRIPTION:${icsEscape(opts.notes)}`);
  lines.push('END:VEVENT', 'END:VCALENDAR', '');
  return lines.join('\r\n');
}

export function createLocalCalendarEvent(userId: string, botId: string, input: LocalCalendarInput) {
  const title = String(input.title ?? '').trim().slice(0, 200);
  if (!title) throw new Error('Give the event a title.');
  const start = Number(input.start);
  if (!Number.isFinite(start) || start < 1) throw new Error('Give a start time for the event.');
  const end = Number.isFinite(Number(input.end)) && Number(input.end) > start
    ? Number(input.end)
    : start + (input.allDay ? 86_400_000 : 3_600_000);
  const id = `evt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const uid = `${id}@assistant.local`;
  const ics = buildEventIcs({ uid, title, start, end, location: input.location, notes: input.notes, allDay: !!input.allDay });
  const filename = `${title.replace(/[^\w.-]+/g, '-').slice(0, 40) || 'event'}-${id.slice(-6)}.ics`;
  const saved = saveArtifact(botId, filename, ics);
  db.prepare(`INSERT INTO local_calendar_events(id,user_id,bot_id,title,start_at,end_at,location,notes,ics_uid,artifact_name,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, userId, botId, title, start, end, String(input.location ?? '').slice(0, 300), String(input.notes ?? '').slice(0, 4000), uid, saved.name, now());
  return {
    id,
    title,
    start,
    end,
    location: input.location ?? '',
    artifact: saved.name,
    note: 'Your ICS calendar URL is read-only, so this event was saved on the server and as a downloadable .ics file you can import into your calendar.',
  };
}

export function localAgendaForUser(userId: string, from: number, to: number): CalendarEvent[] {
  const rows = db.prepare('SELECT id, title, start_at, end_at, location FROM local_calendar_events WHERE user_id=? AND end_at>=? AND start_at<=? ORDER BY start_at LIMIT 100')
    .all(userId, from, to) as any[];
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    start: r.start_at,
    end: r.end_at,
    location: r.location || undefined,
    allDay: (r.end_at - r.start_at) >= 86_400_000 - 1000 && new Date(r.start_at).getUTCHours() === 0,
  }));
}
