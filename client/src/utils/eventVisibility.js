import { getEffectiveEventEndTime } from './campusTime'

const RECAP_DISPLAY_WINDOW_MS = 30 * 60_000

export function isPublicRecapVisible(event, now = Date.now()) {
  const endAt = getEffectiveEventEndTime(event)?.getTime() ?? NaN
  const publishedAt = Date.parse(event?.recapPublishedAt || '')
  return ['Published', 'Live'].includes(event?.status)
    && Number.isFinite(endAt)
    && endAt <= now
    && Array.isArray(event?.recapPhotos)
    && event.recapPhotos.length > 0
    && Number.isFinite(publishedAt)
    && publishedAt <= now
    && now - publishedAt <= RECAP_DISPLAY_WINDOW_MS
}
