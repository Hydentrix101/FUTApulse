import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CalendarDays, ChevronLeft, ChevronRight, ClipboardList, Clock3, Sparkles } from 'lucide-react'
import { formatCampusDateTime, getCampusDateTimeParts, parseCampusDateTime } from '../utils/campusTime'

const MAX_LOCAL_DRAFT_CHARACTERS = 3_500_000
const MAX_EVENT_BANNERS = 5

function readStored(key, fallback) {
  try {
    const value = JSON.parse(localStorage.getItem(key) || 'null')
    return value ?? fallback
  } catch {
    return fallback
  }
}

function safeSetStored(key, value) {
  try {
    localStorage.setItem(key, value)
    return true
  } catch (error) {
    console.warn('Could not save the event draft in browser storage.', error)
    return false
  }
}

function createClientRequestId() {
  return globalThis.crypto?.randomUUID?.()
    || `event-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function createEmptyEvent() {
  return { id: '', title: '', category: '', activity: '', date: '', startClock: '', endDateTime: '', endClock: '', endTimeEnabled: false, venue: '', venueLandmark: '', meetingUrl: '', infoUrl: '', audience: [], audienceLabel: '', status: 'Draft', banner: '', bannerImages: [], requiresRegistration: false, requiresCustomRegistration: false, registrationFields: [], turnoutCount: 0, turnoutBreakdown: [] }
}

function createRegistrationField(index) {
  return {
    id: globalThis.crypto?.randomUUID?.() || `registration-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    question: `Question ${index + 1}`,
    answerType: 'text',
    options: [],
    required: true,
  }
}

function normalizeRegistrationForm(event) {
  const requiresRegistration = event.requiresRegistration ?? (event.requiresCustomRegistration === true)
  return {
    ...event,
    requiresRegistration,
    requiresCustomRegistration: requiresRegistration,
    registrationFields: (Array.isArray(event.registrationFields) ? event.registrationFields : []).map((field) => ({
      ...field,
      question: field.question ?? field.label ?? '',
      answerType: field.answerType ?? (field.type === 'select' ? 'options' : field.type || 'text'),
      options: Array.isArray(field.options) ? field.options : [],
      required: field.required !== false,
    })),
  }
}

function parseRegistrationOptions(value) {
  return (typeof value === 'string' ? value : '').split(',').map((option) => option.trim()).filter(Boolean)
}

function getRegistrationConfigurationError(form, optionsTextById = {}) {
  const fields = Array.isArray(form.registrationFields) ? form.registrationFields : []
  if (form.requiresRegistration && !fields.length) {
    return 'Add at least one field to the custom registration form.'
  }
  const ids = new Set()
  for (const field of fields) {
    if (typeof field.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(field.id) || ids.has(field.id)) {
      return 'Each registration field needs a unique identifier.'
    }
    ids.add(field.id)
    if (typeof field.question !== 'string' || !field.question.trim()) return 'Enter a prompt for every registration question.'
    if (field.question.trim().length > 120) return 'Question prompts must be no longer than 120 characters.'
    if (!['text', 'options', 'number'].includes(field.answerType)) return 'Choose a supported answer type for every question.'
    const options = field.answerType === 'options'
      ? parseRegistrationOptions(optionsTextById[field.id] ?? (Array.isArray(field.options) ? field.options.join(', ') : ''))
      : []
    if (field.answerType === 'options' && options.length < 2) {
      return `Add at least two comma-separated options for "${field.question.trim()}".`
    }
    if (options.length > 30 || options.some((option) => option.length > 120)) {
      return `Use no more than 30 options of 120 characters each for "${field.question.trim()}".`
    }
    if (new Set(options.map((option) => option.toLowerCase())).size !== options.length) {
      return `Options for "${field.question.trim()}" must be unique.`
    }
  }
  return ''
}

function getEventId(event) {
  return event.id ?? event._id
}
function toLocalDateAndTime(value) {
  return getCampusDateTimeParts(value) || { date: '', time: '' }
}

function formatDateForEntry(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value || '')
  return match ? `${match[3]}/${match[2]}/${match[1]}` : ''
}

function EventDateField({ id, label, value, onChange, required = false }) {
  const [dateText, setDateText] = useState(() => formatDateForEntry(value))
  const entryRef = useRef(null)
  const pickerRef = useRef(null)

  const updateDateText = (rawValue) => {
    const digits = rawValue.replace(/\D/g, '').slice(0, 8)
    const formatted = digits.length > 4
      ? `${digits.slice(0, 2)}/${digits.slice(2, 4)}/${digits.slice(4)}`
      : digits.length > 2 ? `${digits.slice(0, 2)}/${digits.slice(2)}` : digits
    setDateText(formatted)
    if (digits.length !== 8) {
      onChange('')
      return
    }
    const day = Number(digits.slice(0, 2))
    const month = Number(digits.slice(2, 4))
    const year = Number(digits.slice(4, 8))
    const parsed = new Date(year, month - 1, day)
    if (parsed.getFullYear() === year && parsed.getMonth() === month - 1 && parsed.getDate() === day) {
      onChange(`${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`)
    } else {
      onChange('')
    }
  }

  return (
    <div className="event-date-control">
      <input
        id={id}
        ref={entryRef}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        value={dateText}
        onChange={(event) => updateDateText(event.target.value)}
        placeholder="DD/MM/YYYY"
        aria-label={label}
        aria-describedby={`${id}-hint`}
        required={required}
      />
      <button type="button" aria-label={`Choose ${label.toLowerCase()} from calendar`} onClick={() => {
        const focusEntry = () => entryRef.current?.focus({ preventScroll: false })
        try {
          if (typeof pickerRef.current?.showPicker === 'function') pickerRef.current.showPicker()
          else focusEntry()
        } catch {
          focusEntry()
        }
      }}><CalendarDays size={17} aria-hidden="true" /></button>
      <input
        ref={pickerRef}
        className="event-date-native-picker"
        type="date"
        tabIndex={-1}
        aria-hidden="true"
        value={value || ''}
        onChange={(event) => {
          setDateText(formatDateForEntry(event.target.value))
          onChange(event.target.value)
        }}
      />
      <span id={`${id}-hint`} className="event-date-hint">Enter day, month, year or choose from calendar</span>
    </div>
  )
}

function TimeWheelPicker({ label, value, onChange }) {
  const [open, setOpen] = useState(false)
  const [hour, setHour] = useState('00')
  const [minute, setMinute] = useState('00')
  const hoursRef = useRef(null)
  const minutesRef = useRef(null)
  const previousFocusRef = useRef(null)
  const initialSelectionRef = useRef({ hour: '00', minute: '00' })
  const hours = useMemo(() => Array.from({ length: 24 }, (_, index) => String(index).padStart(2, '0')), [])
  const minutes = useMemo(() => Array.from({ length: 60 }, (_, index) => String(index).padStart(2, '0')), [])
  const openPicker = () => {
    const valueMatch = /^((?:[01]\d|2[0-3])):([0-5]\d)$/.exec(value || '')
    const selectedHour = valueMatch?.[1] || '00'
    const selectedMinute = valueMatch?.[2] || '00'
    initialSelectionRef.current = { hour: selectedHour, minute: selectedMinute }
    previousFocusRef.current = document.activeElement
    setHour(selectedHour)
    setMinute(selectedMinute)
    setOpen(true)
  }

  useEffect(() => {
    if (!open) return undefined
    const previousOverflow = document.body.style.overflow
    let frameId = 0
    const closeOnEscape = (event) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.body.style.overflow = 'hidden'
    window.addEventListener('keydown', closeOnEscape)
    frameId = requestAnimationFrame(() => {
      if (hoursRef.current) hoursRef.current.scrollTop = Number(initialSelectionRef.current.hour) * 44
      if (minutesRef.current) minutesRef.current.scrollTop = Number(initialSelectionRef.current.minute) * 44
      hoursRef.current?.focus({ preventScroll: true })
    })
    return () => {
      cancelAnimationFrame(frameId)
      window.removeEventListener('keydown', closeOnEscape)
      document.body.style.overflow = previousOverflow
      if (previousFocusRef.current instanceof HTMLElement && previousFocusRef.current.isConnected) {
        previousFocusRef.current.focus({ preventScroll: true })
      }
    }
  }, [open])

  const updateFromScroll = (items, setSelected) => (event) => {
    const index = Math.min(items.length - 1, Math.max(0, Math.round(event.currentTarget.scrollTop / 44)))
    setSelected(items[index])
  }
  const onWheelKeyDown = (items, setSelected, selected) => (event) => {
    const currentIndex = items.indexOf(selected)
    const nextIndex = event.key === 'ArrowDown' ? Math.min(items.length - 1, currentIndex + 1)
      : event.key === 'ArrowUp' ? Math.max(0, currentIndex - 1) : -1
    if (nextIndex < 0) return
    event.preventDefault()
    setSelected(items[nextIndex])
    event.currentTarget.scrollTo({ top: nextIndex * 44, behavior: 'smooth' })
  }

  return (
    <>
      <label className="event-time-label">{label}</label>
      <button type="button" className="event-time-trigger" aria-haspopup="dialog" aria-label={`${label}: ${value || 'Select time'}`} onClick={openPicker}>
        <Clock3 size={17} aria-hidden="true" />
        <span>{value || 'Select time'}</span>
        <small>24-hour time</small>
      </button>
      {open && (
        <div className="time-picker-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setOpen(false) }}>
          <section className="time-picker-dialog" role="dialog" aria-modal="true" aria-labelledby="time-picker-title">
            <span className="explore-eyebrow">SET EVENT TIME</span>
            <h2 id="time-picker-title">{label}</h2>
            <div className="time-wheel-group">
              {[{ label: 'Hours', items: hours, selected: hour, setSelected: setHour, ref: hoursRef },
                { label: 'Minutes', items: minutes, selected: minute, setSelected: setMinute, ref: minutesRef }].map((wheel) => (
                <div key={wheel.label} className="time-wheel-column">
                  <span className="time-wheel-caption">{wheel.label}</span>
                  <div
                    className="time-wheel-scroll"
                    ref={wheel.ref}
                    role="listbox"
                    aria-label={`${wheel.label} selection`}
                    aria-activedescendant={`${wheel.label}-${wheel.selected}`}
                    tabIndex={0}
                    onScroll={updateFromScroll(wheel.items, wheel.setSelected)}
                    onKeyDown={onWheelKeyDown(wheel.items, wheel.setSelected, wheel.selected)}
                  >
                    {wheel.items.map((item, index) => (
                      <div key={item} id={`${wheel.label}-${item}`} className={`time-wheel-option ${wheel.selected === item ? 'is-selected' : ''}`} role="option" aria-selected={wheel.selected === item} onClick={() => { wheel.setSelected(item); wheel.ref.current?.scrollTo({ top: index * 44, behavior: 'smooth' }) }}>
                        {item}
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
            <div className="time-picker-actions">
              <button type="button" className="profile-edit-pill" onClick={() => setOpen(false)}>Cancel</button>
              <button type="button" className="setup-submit" onClick={() => { onChange(`${hour}:${minute}`); setOpen(false) }}>Done</button>
            </div>
          </section>
        </div>
      )}
    </>
  )
}

function EventEditor({
  categories = [],
  event,
  saving,
  compressBanner,
  bannerInput,
  owner,
  duplicateState,
  onClearDuplicates,
  onOpenDuplicate,
  onClose,
  onSave,
}) {
  const draftKey = `futapulse-event-editor-draft:${owner}:${event.id || 'new'}`
  const publishedAtOpen = ['Published', 'Live'].includes(event.status)
  const [activeScreen, setActiveScreen] = useState('event')
  const isRegistrationScreen = activeScreen === 'registration'
  const [form, setForm] = useState(() => {
    const savedDraft = publishedAtOpen ? null : readStored(draftKey, null)
    const start = toLocalDateAndTime(event.startTime || event.date || '')
    const end = toLocalDateAndTime(event.endTime || '')
    const initial = normalizeRegistrationForm({
      ...createEmptyEvent(),
      ...event,
      clientRequestId: event.clientRequestId || savedDraft?.clientRequestId || (!event.id ? createClientRequestId() : ''),
      audience: Array.isArray(event.audience) ? event.audience : String(event.audience || '').split(',').filter(Boolean),
      bannerImages: Array.isArray(event.bannerImages) && event.bannerImages.length
        ? event.bannerImages
        : event.banner ? [event.banner] : [],
      date: start.date,
      startClock: start.time,
      endDateTime: end.date,
      endClock: end.time,
      endTimeEnabled: Boolean(end.date || end.time),
    })
    if (publishedAtOpen) return initial
    return savedDraft && typeof savedDraft === 'object'
      ? normalizeRegistrationForm({
        ...initial,
        ...savedDraft,
        requiresRegistration: savedDraft.requiresRegistration ?? savedDraft.requiresCustomRegistration ?? initial.requiresRegistration,
        requiresCustomRegistration: savedDraft.requiresRegistration ?? savedDraft.requiresCustomRegistration ?? initial.requiresRegistration,
        id: event.id || '',
        revision: event.revision,
        clientRequestId: initial.clientRequestId,
      })
      : initial
  })
  const [registrationOptionsText, setRegistrationOptionsText] = useState(() =>
    Object.fromEntries((form.registrationFields || []).map((field) => [
      field.id,
      Array.isArray(field.options) ? field.options.join(', ') : '',
    ])))
  const registrationLauncherRef = useRef(null)
  const registrationScreenTitleRef = useRef(null)
  const wasRegistrationScreenRef = useRef(false)
  useEffect(() => {
    if (isRegistrationScreen) registrationScreenTitleRef.current?.focus()
    else if (wasRegistrationScreenRef.current) registrationLauncherRef.current?.focus()
    wasRegistrationScreenRef.current = isRegistrationScreen
  }, [isRegistrationScreen])
  const [banner, setBanner] = useState(() => event.bannerImages?.[0] || event.banner || '')
  const formRef = useRef(form)
  const bannerRef = useRef(banner)
  useEffect(() => { formRef.current = form }, [form])
  useEffect(() => { bannerRef.current = banner }, [banner])
  const [error, setError] = useState('')
  const [draftSaved, setDraftSaved] = useState(false)
  const [bannerProcessing, setBannerProcessing] = useState(false)
  const hasEditedRef = useRef(Boolean(event.id || form.title || form.category || form.activity || form.date || form.venue || form.meetingUrl || form.infoUrl || form.banner))
  const persistLocalDraft = useCallback((draftForm = formRef.current, draftBanner = bannerRef.current) => {
    if (publishedAtOpen || !hasEditedRef.current) return false
    const snapshot = {
      ...draftForm,
      status: 'Draft',
      banner: draftBanner || draftForm.banner || '',
      bannerImages: Array.isArray(draftForm.bannerImages) ? draftForm.bannerImages : (draftBanner ? [draftBanner] : []),
    }
    const serialized = JSON.stringify(snapshot)
    if (serialized.length > MAX_LOCAL_DRAFT_CHARACTERS) {
      setDraftSaved(false)
      setError('This draft is too large to save on this device. Use a smaller banner image.')
      return false
    }
    const saved = safeSetStored(draftKey, serialized)
    setDraftSaved(saved)
    if (saved) {
      setError('')
    } else {
      setError('This draft could not be autosaved on this device. Check available browser storage.')
    }
    return saved
  }, [draftKey, publishedAtOpen])
  const update = (field, value) => {
    onClearDuplicates?.()
    hasEditedRef.current = true
    const next = { ...formRef.current, [field]: value }
    formRef.current = next
    setForm(next)
  }
  const updateRegistrationField = (fieldId, changes) => {
    const fields = (formRef.current.registrationFields || []).map((field) =>
      field.id === fieldId ? { ...field, ...changes } : field)
    update('registrationFields', fields)
  }
  const addRegistrationField = () => {
    const fields = formRef.current.registrationFields || []
    const field = createRegistrationField(fields.length)
    setRegistrationOptionsText((current) => ({ ...current, [field.id]: '' }))
    update('registrationFields', [...fields, field])
  }
  const removeRegistrationField = (fieldId) => {
    update('registrationFields', (formRef.current.registrationFields || []).filter((field) => field.id !== fieldId))
    setRegistrationOptionsText((current) => {
      const next = { ...current }
      delete next[fieldId]
      return next
    })
  }
  const setRegistrationEnabled = (enabled) => {
    if (enabled && !(formRef.current.registrationFields || []).length) addRegistrationField()
    update('requiresRegistration', enabled)
    update('requiresCustomRegistration', enabled)
  }
  const renderRegistrationFields = () => (
    <div className="registration-builder-fields">
      {(form.registrationFields || []).map((field, index) => (
        <fieldset className="registration-builder-field" key={field.id}>
          <legend>Question {index + 1}</legend>
          <div className="registration-question-header">
            <label htmlFor={`registration-question-${field.id}`}>Question prompt</label>
            <input
              id={`registration-question-${field.id}`}
              type="text"
              maxLength={120}
              value={field.question || ''}
              onChange={(eventChange) => updateRegistrationField(field.id, { question: eventChange.target.value })}
              placeholder="e.g. Department"
              required
            />
          </div>
          <div className="registration-answer-config">
            <label htmlFor={`registration-type-${field.id}`}>Answer style</label>
            <select
              id={`registration-type-${field.id}`}
              value={field.answerType}
              onChange={(eventChange) => {
                const answerType = eventChange.target.value
                updateRegistrationField(field.id, { answerType, options: answerType === 'options' ? field.options || [] : [] })
                if (answerType !== 'options') {
                  setRegistrationOptionsText((current) => ({ ...current, [field.id]: '' }))
                }
              }}
            >
              <option value="text">Text</option>
              <option value="number">Number</option>
              <option value="options">Options (dropdown)</option>
            </select>
            {field.answerType === 'options' && (
              <div className="registration-options-builder">
                <label htmlFor={`registration-options-${field.id}`}>Selectable options</label>
                <input
                  id={`registration-options-${field.id}`}
                  type="text"
                  value={registrationOptionsText[field.id] ?? (Array.isArray(field.options) ? field.options.join(', ') : '')}
                  onChange={(eventChange) => {
                    const value = eventChange.target.value
                    setRegistrationOptionsText((current) => ({ ...current, [field.id]: value }))
                    updateRegistrationField(field.id, { options: parseRegistrationOptions(value) })
                  }}
                  maxLength={3650}
                  placeholder="e.g. 100L, 200L, 300L"
                  aria-describedby={`registration-options-hint-${field.id}`}
                  required
                />
                <small id={`registration-options-hint-${field.id}`} className="registration-builder-hint">Separate choices with commas. Add at least two unique options.</small>
              </div>
            )}
            <div className="registration-question-actions">
              <label className="registration-builder-required" htmlFor={`registration-required-${field.id}`}>
                <input
                  id={`registration-required-${field.id}`}
                  type="checkbox"
                  checked={field.required !== false}
                  onChange={(eventChange) => updateRegistrationField(field.id, { required: eventChange.target.checked })}
                />
                Required question
              </label>
              <button type="button" className="registration-builder-remove" onClick={() => removeRegistrationField(field.id)}>
                Remove question
              </button>
            </div>
          </div>
        </fieldset>
      ))}
      <button type="button" className="registration-builder-add" onClick={addRegistrationField}>＋ Add question</button>
    </div>
  )
  const updateBannerImages = (images) => {
    const nextImages = images.slice(0, MAX_EVENT_BANNERS)
    const primaryBanner = nextImages[0] || ''
    hasEditedRef.current = true
    bannerRef.current = primaryBanner
    setBanner(primaryBanner)
    const next = { ...formRef.current, banner: primaryBanner, bannerImages: nextImages }
    formRef.current = next
    setForm(next)
  }
  const saveDraftOnBlur = (event) => {
    if (event.relatedTarget?.type === 'submit') return
    persistLocalDraft(formRef.current, bannerRef.current)
  }
  const createSavePayload = (status, allowSimilar = false, sourceForm = form) => {
    const startDateTime = sourceForm.date && sourceForm.startClock ? `${sourceForm.date}T${sourceForm.startClock}` : ''
    const endDateTime = sourceForm.endDateTime && sourceForm.endClock ? `${sourceForm.endDateTime}T${sourceForm.endClock}` : ''
    const registrationFields = (sourceForm.registrationFields || []).map((field) => {
      const options = field.answerType === 'options'
        ? parseRegistrationOptions(registrationOptionsText[field.id] ?? (Array.isArray(field.options) ? field.options.join(', ') : ''))
        : []
      return {
        ...field,
        question: field.question,
        answerType: field.answerType,
        label: field.question,
        type: field.answerType === 'options' ? 'select' : field.answerType,
        options,
      }
    })
    const requiresRegistration = sourceForm.requiresRegistration === true
    return {
      ...sourceForm,
      requiresRegistration,
      requiresCustomRegistration: requiresRegistration,
      registrationFields,
      date: startDateTime,
      endDateTime,
      status,
      allowSimilar,
    }
  }

  useEffect(() => {
    if (publishedAtOpen || saving) return undefined
    const snapshot = { ...form, status: 'Draft', banner: banner || form.banner || '', bannerImages: form.bannerImages || [] }
    if (!hasEditedRef.current) return undefined
    const localSaved = () => {
      try {
        const serialized = JSON.stringify(snapshot)
        if (serialized.length > MAX_LOCAL_DRAFT_CHARACTERS) {
          setDraftSaved(false)
          setError('This draft is too large to save on this device. Use a smaller banner image.')
          return
        }
        const saved = safeSetStored(draftKey, serialized)
        setDraftSaved(saved)
        if (saved) {
          setError('')
        } else {
          setError('This draft could not be autosaved on this device. Check available browser storage.')
        }
      } catch (saveError) {
        console.error('Unable to autosave this event draft locally.', saveError)
        setDraftSaved(false)
        setError('This draft could not be autosaved on this device. Check available browser storage.')
      }
    }
    const localSaveTimer = window.setTimeout(localSaved, 250)
    return () => {
      window.clearTimeout(localSaveTimer)
    }
  }, [draftKey, form, banner, publishedAtOpen, saving])

  useEffect(() => {
    const flushDraft = () => { persistLocalDraft(formRef.current, bannerRef.current) }
    window.addEventListener('pagehide', flushDraft)
    document.addEventListener('visibilitychange', flushDraft)
    return () => {
      window.removeEventListener('pagehide', flushDraft)
      document.removeEventListener('visibilitychange', flushDraft)
    }
  }, [draftKey, publishedAtOpen, persistLocalDraft])

  const closeEditor = () => {
    if (!publishedAtOpen && hasEditedRef.current) {
      persistLocalDraft(formRef.current, bannerRef.current)
    }
    onClose()
  }

  const submit = async (eventSubmit) => {
    eventSubmit.preventDefault()
    setError('')
    try {
      const registrationError = getRegistrationConfigurationError(formRef.current, registrationOptionsText)
      if (registrationError) throw new Error(registrationError)
      if (bannerProcessing) throw new Error('Wait for the event banners to finish preparing before publishing.')
      const status = eventSubmit.nativeEvent.submitter?.dataset.status || 'Published'
      const submitForm = formRef.current
      const submitBanner = bannerRef.current || banner
      const startDateTime = submitForm.date && submitForm.startClock ? `${submitForm.date}T${submitForm.startClock}` : ''
      const endDateTime = submitForm.endDateTime && submitForm.endClock ? `${submitForm.endDateTime}T${submitForm.endClock}` : ''
      if (status === 'Published' && !startDateTime) throw new Error('Choose the event start date and time.')
      if (status === 'Published' && submitForm.endTimeEnabled && (!submitForm.endDateTime || !submitForm.endClock)) {
        throw new Error('Choose both the end date and time, or turn off the end-time option.')
      }
      if (status === 'Published' && endDateTime && parseCampusDateTime(endDateTime)?.getTime() <= parseCampusDateTime(startDateTime)?.getTime()) {
        throw new Error('The event end time must be later than the start time.')
      }
      persistLocalDraft({ ...submitForm, status: 'Draft', banner: submitBanner, bannerImages: submitForm.bannerImages || [] }, submitBanner)
      const saved = await onSave({ ...submitForm, date: startDateTime, endDateTime, status, allowSimilar: false }, submitBanner)
      if (saved) {
        localStorage.removeItem(draftKey)
        setDraftSaved(false)
      }
    } catch (saveError) {
      setError(saveError.message || 'Unable to save event.')
    }
  }

  const saveDraft = async () => {
    if (bannerProcessing) {
      setError('Wait for the event banners to finish preparing before saving the draft.')
      return
    }
    try {
      const registrationError = getRegistrationConfigurationError(formRef.current, registrationOptionsText)
      if (registrationError) throw new Error(registrationError)
      const draftForm = formRef.current
      const draftBanner = bannerRef.current || banner
      persistLocalDraft({ ...draftForm, status: 'Draft', banner: draftBanner, bannerImages: draftForm.bannerImages || [] }, draftBanner)
      const saved = await onSave(createSavePayload('Draft', false, draftForm), draftBanner)
      if (saved) {
        localStorage.removeItem(draftKey)
        setDraftSaved(false)
      }
    } catch (saveError) {
      setError(saveError.message || 'Unable to save event draft.')
    }
  }

  return (
    <div className="event-studio-view">
      <section className="event-studio-shell" role="dialog" aria-modal="true" aria-labelledby="event-editor-title">
        <header className="event-studio-header">
          <button
            type="button"
            className="event-studio-back"
            aria-label={isRegistrationScreen ? 'Back to Event Studio' : 'Close Event Studio'}
            onClick={() => {
              if (isRegistrationScreen) setActiveScreen('event')
              else void closeEditor()
            }}
          >
            <ChevronLeft size={22} /> <span>{isRegistrationScreen ? 'Event Studio' : 'Back'}</span>
          </button>
          <div>
            <span className="eyebrow-label">
              {isRegistrationScreen ? 'ATTENDEE FORM' : form.id ? 'EDITING EVENT' : 'NEW CAMPUS EVENT'}
            </span>
            <h2 id="event-editor-title">{isRegistrationScreen ? 'Registration Form' : 'Event Studio'}</h2>
          </div>
        </header>
        <form className="profile-form event-studio-form" onSubmit={submit} onBlur={saveDraftOnBlur}>
          {isRegistrationScreen ? (
            <div
              className="event-studio-content registration-studio-content"
              onKeyDown={(keyboardEvent) => {
                if (keyboardEvent.key === 'Enter'
                  && keyboardEvent.target instanceof HTMLInputElement
                  && keyboardEvent.target.type === 'text') {
                  keyboardEvent.preventDefault()
                }
              }}
            >
              <section className="registration-builder registration-builder-screen" aria-labelledby="registration-builder-title">
                <div className="registration-builder-heading registration-builder-screen-heading">
                  <div>
                    <h3 id="registration-builder-title" ref={registrationScreenTitleRef} tabIndex={-1}>
                      {form.title ? `${form.title} Registration Form` : 'Registration Form Builder'}
                    </h3>
                    <p>Design the questions attendees complete before their RSVP is confirmed. Your changes are included when you save or publish the event.</p>
                  </div>
                  <ClipboardList size={22} aria-hidden="true" />
                </div>
                {renderRegistrationFields()}
              </section>
            </div>
          ) : (
          <div className="event-studio-content">
          <section className="event-studio-section">
            <div className="event-studio-section-heading"><span>01</span><div><h3>Event details</h3><p>Give students the essentials and a clear reason to attend.</p></div></div>
            <label htmlFor="event-title">Event title</label><input id="event-title" value={form.title} onChange={(eventChange) => update('title', eventChange.target.value)} placeholder="Name your event" required />
            <label htmlFor="event-category">Category</label><select id="event-category" value={form.category} onChange={(eventChange) => update('category', eventChange.target.value)} required><option value="">Select category</option>{categories.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select>
            <label htmlFor="event-activity">Event activity</label><textarea id="event-activity" rows={3} value={form.activity} onChange={(eventChange) => update('activity', eventChange.target.value)} placeholder="What should students expect?" required />
          </section>
          <section className="event-studio-section">
            <div className="event-studio-section-heading"><span>02</span><div><h3>Schedule</h3><p>Start time is required. Add an end time or let this event end at 11:59 PM WAT.</p></div></div>
            <label htmlFor="event-date">Start date</label><EventDateField id="event-date" label="Start date" value={form.date} onChange={(value) => update('date', value)} required={form.status !== 'Draft'} />
            <TimeWheelPicker label="Start time" value={form.startClock} onChange={(value) => update('startClock', value)} />
            <label className="event-end-time-toggle" htmlFor="event-end-time-enabled">
              <input id="event-end-time-enabled" type="checkbox" checked={form.endTimeEnabled === true} onChange={(eventChange) => {
                update('endTimeEnabled', eventChange.target.checked)
                if (!eventChange.target.checked) {
                  update('endDateTime', '')
                  update('endClock', '')
                }
              }} />
              <span><strong>Add an end time</strong><small>Without one, the event ends at 11:59 PM WAT on its start date.</small></span>
            </label>
            {form.endTimeEnabled && <>
              <label htmlFor="event-end-date">End date</label><EventDateField id="event-end-date" label="End date" value={form.endDateTime} onChange={(value) => update('endDateTime', value)} />
              <TimeWheelPicker label="End time" value={form.endClock} onChange={(value) => update('endClock', value)} />
            </>}
          </section>
          <section className="event-studio-section">
            <div className="event-studio-section-heading"><span>03</span><div><h3>Location &amp; links</h3><p>Help students find the event and any useful online details.</p></div></div>
          <label htmlFor="event-venue">Venue</label><input id="event-venue" value={form.venue} onChange={(eventChange) => update('venue', eventChange.target.value)} maxLength={120} placeholder="e.g. LT1 / SEET Complex" required />
          <label htmlFor="event-landmark">Landmark &amp; directions <span className="optional-field-label">Optional</span></label><textarea id="event-landmark" rows={2} value={form.venueLandmark} onChange={(eventChange) => update('venueLandmark', eventChange.target.value)} maxLength={240} placeholder="Add a nearby landmark or directions students can follow" />
          {form.category === 'seminars' && <><label htmlFor="event-meeting-url">Online seminar link (optional)</label><input id="event-meeting-url" type="url" inputMode="url" autoComplete="url" maxLength={2048} value={form.meetingUrl || ''} onChange={(eventChange) => update('meetingUrl', eventChange.target.value)} placeholder="https://meet.google.com/..." /><small className="profile-edit-limit">Students can open this link from the full event card.</small></>}
          <label htmlFor="event-info-url">More event info <span className="optional-field-label">Optional</span></label><input id="event-info-url" type="url" inputMode="url" autoComplete="url" maxLength={2048} value={form.infoUrl || ''} onChange={(eventChange) => update('infoUrl', eventChange.target.value)} placeholder="https://..." /><small className="profile-edit-limit">Add a page with registration, updates, or more details. Students can open it from the event card.</small>
          </section>
          <section className="event-studio-section">
            <div className="event-studio-section-heading"><span>04</span><div><h3>Attendee registration</h3><p>Optionally collect custom details when students RSVP.</p></div></div>
            <div className="registration-builder-heading">
              <div>
                <h3>Custom event registration</h3>
                <p>Give attendees a dedicated form to complete when they RSVP.</p>
              </div>
            </div>
            <label className="registration-builder-toggle" htmlFor="event-requires-registration">
              <input
                id="event-requires-registration"
                type="checkbox"
                checked={form.requiresRegistration === true}
                onChange={(eventChange) => setRegistrationEnabled(eventChange.target.checked)}
              />
              <span>Require custom event registration?</span>
            </label>
            {form.requiresRegistration && (
              <div className="registration-builder-launch">
                <div>
                  <strong>{(form.registrationFields || []).length} {(form.registrationFields || []).length === 1 ? 'question' : 'questions'}</strong>
                  <span>Your form is saved with the event when you save or publish it.</span>
                </div>
                <button ref={registrationLauncherRef} type="button" className="registration-builder-open" onClick={() => setActiveScreen('registration')}>
                  <ClipboardList size={17} aria-hidden="true" />
                  <span>{(form.registrationFields || []).length ? 'Edit registration form' : 'Build registration form'}</span>
                  <ChevronRight size={17} aria-hidden="true" />
                </button>
              </div>
            )}
          </section>
          <section className="event-studio-section">
            <div className="event-studio-section-heading"><span>05</span><div><h3>Audience &amp; media</h3><p>Choose who can see this event and add optional banners.</p></div></div>
          <label htmlFor="event-banner">Event banner (optional)</label>
          <input ref={bannerInput} id="event-banner" type="file" accept="image/*" multiple hidden onChange={async (eventChange) => {
            const files = Array.from(eventChange.target.files || [])
            eventChange.target.value = ''
            if (!files.length) return
            if ((formRef.current.bannerImages?.length || 0) + files.length > MAX_EVENT_BANNERS) {
              setError(`Choose no more than ${MAX_EVENT_BANNERS} event banners.`)
              return
            }
            if (files.some((file) => file.size > 3 * 1024 * 1024)) {
              setError('Each event banner must be smaller than 3 MB.')
              return
            }
            setBannerProcessing(true)
            try {
              const dataUrls = await Promise.all(files.map((file) => compressBanner ? compressBanner(file) : new Promise((resolve, reject) => {
                const reader = new FileReader()
                reader.onload = () => resolve(reader.result)
                reader.onerror = () => reject(new Error('Unable to read the event banner.'))
                reader.readAsDataURL(file)
              })))
              updateBannerImages([...(formRef.current.bannerImages || []), ...dataUrls])
              setError('')
            } catch (readError) { setError(readError.message) }
            finally { setBannerProcessing(false) }
          }} />
          <button
            type="button"
            className={`event-banner-upload ${(form.bannerImages?.length || banner || form.banner) ? 'has-banner' : ''}`}
            disabled={bannerProcessing}
            aria-label={(form.bannerImages?.length || banner || form.banner) ? 'Add event banners' : 'Upload images'}
            onClick={() => bannerInput.current?.click()}
          >
            {form.bannerImages?.length || banner || form.banner
              ? <><strong>Event banners ({form.bannerImages?.length || 1}/{MAX_EVENT_BANNERS})</strong><span className="event-banner-action-label">Add more images</span></>
              : <><Sparkles size={24} /><strong>Event banners</strong><span>Optional · choose up to 5 images, each under 3 MB</span><b>Upload images</b></>}
          </button>
          {(form.bannerImages || []).length > 0 && (
            <div className="event-banner-image-list">
              {form.bannerImages.map((image, index) => (
                <div className="event-banner-image-item" key={`${index}-${image.slice(0, 32)}`}>
                  <img src={image} alt={`Event banner ${index + 1}`} />
                  <button type="button" className="event-banner-clear" aria-label={`Remove event banner ${index + 1}`} onClick={() => updateBannerImages(formRef.current.bannerImages.filter((_, imageIndex) => imageIndex !== index))}>Remove</button>
                </div>
              ))}
            </div>
          )}
          <fieldset className="audience-levels"><legend>Intended audience levels</legend>{[['all', 'All levels'], ['100', '100'], ['200', '200'], ['300', '300'], ['400', '400'], ['500', '500']].map(([value, label]) => <label key={value}><input type="checkbox" checked={form.audience.includes(value)} onChange={(eventChange) => update('audience', eventChange.target.checked ? [...form.audience.filter((level) => level !== 'all' && value !== 'all'), value] : form.audience.filter((level) => level !== value))} /> {label}</label>)}</fieldset>
          <label htmlFor="event-audience-label">Custom audience badge <span className="optional-field-label">Optional</span></label>
          <input id="event-audience-label" value={form.audienceLabel || ''} onChange={(eventChange) => update('audienceLabel', eventChange.target.value)} maxLength={48} placeholder="e.g. FUTA Freshers" aria-describedby="event-audience-label-help" />
          <small id="event-audience-label-help" className="profile-edit-limit">This text appears as the event card’s audience badge. All students can view every event.</small>
          </section>
          {draftSaved && !publishedAtOpen && <p className="event-draft-status" role="status">Recovery copy saved on this device. Choose Save draft to store it to your account.</p>}
          {duplicateState?.matches?.length > 0 && (
            <section className={`event-duplicate-notice ${duplicateState.code === 'DUPLICATE_EVENT' ? 'is-blocked' : 'is-advisory'}`} role="alert">
              <strong>{duplicateState.code === 'DUPLICATE_EVENT' ? 'This event is already posted.' : 'A similar event was found.'}</strong>
              <p>{duplicateState.code === 'DUPLICATE_EVENT'
                ? 'The title, category, venue, start and end times, and event description match an existing post. Review it below before continuing.'
                : 'Review these close matches before confirming that your event is different.'}</p>
              <div className="event-duplicate-matches">
                {duplicateState.matches.map(({ event: match, score }) => (
                <button key={getEventId(match)} type="button" className="event-duplicate-match" disabled={saving || bannerProcessing} onClick={() => onOpenDuplicate?.(match)}>
                    <span><strong>{match.title}</strong><small>{match.category} · {match.venue}</small><small>{formatCampusDateTime(match.date || match.startTime)}{match.endTime ? ` – ${formatCampusDateTime(match.endTime)}` : ''}</small><small>{match.activity}</small></span>
                    <b>{score}%</b>
                  </button>
                ))}
              </div>
              {duplicateState.code === 'POSSIBLE_DUPLICATE' && (
                <button type="button" className="setup-submit event-duplicate-confirm" disabled={saving || bannerProcessing} onClick={async () => {
                  const latestForm = formRef.current
                  const saved = await onSave(createSavePayload('Published', true, latestForm), bannerRef.current || banner)
                  if (saved) {
                    localStorage.removeItem(draftKey)
                    setDraftSaved(false)
                  }
                }}>
                  This is a different event — continue publishing
                </button>
              )}
            </section>
          )}
          {error && <p className="form-error" role="alert">{error}</p>}
          </div>
          )}
          {isRegistrationScreen ? (
            <div className="event-form-actions registration-studio-actions">
              <button type="button" className="setup-submit" onClick={() => setActiveScreen('event')}>
                Done — back to Event Studio <ChevronRight size={17} aria-hidden="true" />
              </button>
            </div>
          ) : (
            <div className={`event-form-actions ${publishedAtOpen ? 'is-published' : ''}`}>
              {!publishedAtOpen && <button type="button" className="event-draft-btn" disabled={saving || bannerProcessing} onClick={saveDraft}>Save draft</button>}
              <button className="setup-submit" type="submit" data-status="Published" disabled={saving || bannerProcessing}>
                {bannerProcessing ? 'Preparing banners…' : form.id ? 'Publish Changes' : 'Publish Event'} <span>→</span>
              </button>
            </div>
          )}
        </form>
      </section>
    </div>
  )
}

export default EventEditor
