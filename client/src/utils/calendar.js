import { parseCampusDateTime } from './campusTime.js'

function escapeCalendarText(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;')
}

function formatUtcDateTime(value) {
  return value.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
}

function foldCalendarLine(line) {
  const folded = []
  const encoder = new TextEncoder()
  let current = ''
  let currentBytes = 0
  for (const character of line) {
    const bytes = encoder.encode(character).length
    if (currentBytes + bytes > 75) {
      folded.push(current)
      current = ' '
      currentBytes = 1
    }
    current += character
    currentBytes += bytes
  }
  folded.push(current)
  return folded.join('\r\n')
}

export function createIcsCalendarContent(event, now = new Date()) {
  const start = parseCampusDateTime(event?.startTime || event?.date || '')
  if (!start) throw new Error('This event does not have a valid start time.')

  const hasExplicitEnd = typeof event?.endTime === 'string' && event.endTime.trim()
  const end = hasExplicitEnd
    ? parseCampusDateTime(event.endTime)
    : new Date(start.getTime() + 2 * 60 * 60 * 1000)
  if (!end || end <= start) throw new Error('This event does not have a valid end time.')

  const eventId = String(event.id || event._id || globalThis.crypto?.randomUUID?.() || Date.now())
    .replace(/[\r\n]/g, '')
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//FUTApulse//Campus Events//EN',
    'CALSCALE:GREGORIAN',
    'BEGIN:VEVENT',
    `UID:${escapeCalendarText(eventId)}@futapulse.com.ng`,
    `DTSTAMP:${formatUtcDateTime(now)}`,
    `DTSTART:${formatUtcDateTime(start)}`,
    `DTEND:${formatUtcDateTime(end)}`,
    `SUMMARY:${escapeCalendarText(event.title || 'FUTApulse event')}`,
    `LOCATION:${escapeCalendarText(event.venue || '')}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ]
  return `${lines.map(foldCalendarLine).join('\r\n')}\r\n`
}

export function createIcsFileName(event) {
  const safeTitle = String(event?.title || 'futapulse-event')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase()
  return `${safeTitle || 'futapulse-event'}.ics`
}
