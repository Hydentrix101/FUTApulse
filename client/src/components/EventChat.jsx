import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowLeft, LockKeyhole, MessageCircle, Pin, Send, Smile, Trash2, X } from 'lucide-react'
import { io } from 'socket.io-client'
import { API_BASE_URL, SOCKET_BASE_URL } from '../config/api'
import { getFacultyLogoPath } from '../utils/faculties'
import { mergeEventChatMessages } from '../utils/eventChatMessages'

const REACTION_EMOJIS = ['👍', '👎', '😂', '😢']
const CHAT_PAGE_SIZE = 40
const CHAT_RECAP_WINDOW_MS = 30 * 60_000

function getChatCategoryClass(category) {
  const allowed = ['tech', 'academic', 'social', 'religious', 'sports', 'seminars']
  return allowed.includes(String(category || '').toLowerCase())
    ? `event-chat-category-${String(category).toLowerCase()}`
    : 'event-chat-category-social'
}

function EventChat({
  event,
  sessionToken,
  currentUserId,
  profile,
  originRect,
  onClose,
  onSummaryChange,
}) {
  const eventId = String(event.id ?? event._id ?? '')
  const [messages, setMessages] = useState([])
  const [pinnedMessage, setPinnedMessage] = useState(null)
  const [summary, setSummary] = useState(event.discussionSummary || { messageCount: 0, preview: '', isPinned: false })
  const [chatWindow, setChatWindow] = useState(null)
  const [loading, setLoading] = useState(true)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [hasMore, setHasMore] = useState(false)
  const [nextCursor, setNextCursor] = useState('')
  const [loadError, setLoadError] = useState('')
  const [actionError, setActionError] = useState('')
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [activeTrayId, setActiveTrayId] = useState('')
  const [busyMessageId, setBusyMessageId] = useState('')
  const [clockNow, setClockNow] = useState(() => Date.now())
  const shellRef = useRef(null)
  const messagesEndRef = useRef(null)
  const messagesRef = useRef(messages)
  const longPressTimerRef = useRef(null)
  const previousMessageCountRef = useRef(0)

  useEffect(() => {
    messagesRef.current = messages
  }, [messages])

  const apiRequest = useCallback(async (pathname, options = {}) => {
    const headers = { ...(options.headers || {}) }
    if (sessionToken) headers.Authorization = `Bearer ${sessionToken}`
    if (options.body !== undefined) headers['Content-Type'] = 'application/json'
    const response = await fetch(`${API_BASE_URL}${pathname}`, { ...options, headers })
    const payload = await response.json()
    if (!response.ok) throw new Error(payload.error || 'The chat request could not be completed.')
    return payload
  }, [sessionToken])

  const applySummary = useCallback((nextSummary) => {
    if (!nextSummary) return
    setSummary(nextSummary)
    onSummaryChange?.(eventId, nextSummary)
  }, [eventId, onSummaryChange])

  const loadChat = useCallback(async ({ cursor = '', quiet = false } = {}) => {
    if (!quiet && !cursor) setLoading(true)
    if (cursor) setLoadingOlder(true)
    try {
      const query = new URLSearchParams({ limit: String(CHAT_PAGE_SIZE) })
      if (cursor) query.set('before', cursor)
      const payload = await apiRequest(`/api/events/${encodeURIComponent(eventId)}/chat?${query}`, { cache: 'no-store' })
      setChatWindow(payload.chatWindow || null)
      setPinnedMessage(payload.pinnedMessage || null)
      applySummary(payload.summary)
      setHasMore(Boolean(payload.hasMore))
      setNextCursor(payload.nextCursor || '')
      setLoadError('')
      setMessages((current) => {
        if (cursor) return mergeEventChatMessages(current, payload.messages || [])
        const pending = current.filter((message) => message.isOptimistic)
        return mergeEventChatMessages(payload.messages || [], pending)
      })
    } catch (error) {
      if (!quiet) setLoadError(error.message || 'Unable to load this discussion.')
    } finally {
      if (!quiet && !cursor) setLoading(false)
      if (cursor) setLoadingOlder(false)
    }
  }, [apiRequest, applySummary, eventId])

  useEffect(() => {
    const timer = window.setTimeout(() => { void loadChat() }, 0)
    return () => window.clearTimeout(timer)
  }, [loadChat])

  useEffect(() => {
    const timer = window.setInterval(() => setClockNow(Date.now()), 5000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    if (!sessionToken || !eventId) return undefined
    const socket = io(SOCKET_BASE_URL, {
      auth: { token: sessionToken },
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionAttempts: Infinity,
    })
    const joinDiscussion = () => {
      socket.emit('event-chat:join', { eventId }, (result) => {
        if (!result?.ok) setActionError(result?.error || 'Live chat updates are temporarily unavailable.')
      })
    }
    socket.on('connect', joinDiscussion)
    socket.on('event-chat:updated', () => { void loadChat({ quiet: true }) })
    socket.on('event-chat:summary', ({ eventId: incomingEventId, summary: nextSummary } = {}) => {
      if (String(incomingEventId || '') === eventId) applySummary(nextSummary)
    })
    socket.on('new_comment', ({ eventId: incomingEventId, message } = {}) => {
      if (String(incomingEventId || '') !== eventId || !message?.id) return
      setMessages((current) => {
        const isMine = Boolean(message.clientMessageId
          && current.some((item) => item.clientMessageId === message.clientMessageId && item.author?.isMine))
        return mergeEventChatMessages(current, [{
          id: String(message.id),
          clientMessageId: message.clientMessageId || undefined,
          content: String(message.text || ''),
          createdAt: message.createdAt,
          reactions: [],
          isPinned: false,
          author: {
            faculty: message.faculty || '',
            picture: message.picture || '',
            isOrganizer: message.isOrganizer === true,
            isMine,
          },
        }])
      })
    })
    socket.on('event-chat:reaction', ({ eventId: incomingEventId, messageId, reactions } = {}) => {
      if (String(incomingEventId || '') !== eventId || !messageId) return
      setMessages((current) => current.map((message) => String(message.id) === String(messageId)
        ? {
          ...message,
          reactions: (Array.isArray(reactions) ? reactions : []).map((reaction) => ({
            ...reaction,
            selected: message.reactions.some((currentReaction) => currentReaction.emoji === reaction.emoji
              && currentReaction.selected),
          })),
        }
        : message))
    })
    socket.on('event-chat:deleted', ({ eventId: incomingEventId, messageId } = {}) => {
      if (String(incomingEventId || '') !== eventId || !messageId) return
      setMessages((current) => current.filter((message) => String(message.id) !== String(messageId)))
      setPinnedMessage((current) => current && String(current.id) === String(messageId) ? null : current)
    })
    socket.on('event-chat:pinned', ({ eventId: incomingEventId, messageId, pinned, message } = {}) => {
      if (String(incomingEventId || '') !== eventId) return
      const currentTarget = messagesRef.current.find((item) => String(item.id) === String(messageId)) || null
      const target = message ? {
        ...message,
        reactions: currentTarget?.reactions || [],
        author: { ...message.author, isMine: currentTarget?.author?.isMine === true },
      } : currentTarget
      setPinnedMessage(pinned ? target : null)
      setMessages((current) => current.map((message) => ({
        ...message,
        isPinned: pinned === true && String(message.id) === String(messageId),
      })))
    })
    socket.on('connect_error', (error) => {
      if (error.message !== 'Authentication required.' && error.message !== 'Session is no longer valid.') {
        console.warn('Live event chat updates are temporarily unavailable.', error.message)
      }
    })
    if (socket.connected) joinDiscussion()
    const refresh = window.setInterval(() => {
      if (!document.hidden) void loadChat({ quiet: true })
    }, 20_000)
    return () => {
      window.clearInterval(refresh)
      socket.emit('leave_event_chat')
      socket.removeAllListeners()
      socket.disconnect()
    }
  }, [applySummary, eventId, loadChat, sessionToken])

  useEffect(() => {
    const shell = shellRef.current
    if (!shell || !originRect || typeof shell.animate !== 'function') return
    const targetRect = shell.getBoundingClientRect()
    const top = Math.max(0, ((originRect.top - targetRect.top) / targetRect.height) * 100)
    const left = Math.max(0, ((originRect.left - targetRect.left) / targetRect.width) * 100)
    const bottom = Math.max(0, 100 - ((originRect.bottom - targetRect.top) / targetRect.height) * 100)
    const right = Math.max(0, 100 - ((originRect.right - targetRect.left) / targetRect.width) * 100)
    shell.animate([
      { clipPath: `inset(${top}% ${right}% ${bottom}% ${left}% round 22px)`, opacity: 0.88 },
      { clipPath: 'inset(0% 0% 0% 0% round 0px)', opacity: 1 },
    ], { duration: 420, easing: 'cubic-bezier(.2,.8,.2,1)' })
  }, [originRect])

  useEffect(() => {
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const handleKeyDown = (keyEvent) => {
      if (keyEvent.key === 'Escape') {
        keyEvent.preventDefault()
        onClose()
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.body.style.overflow = previousOverflow
      document.removeEventListener('keydown', handleKeyDown)
      window.clearTimeout(longPressTimerRef.current)
    }
  }, [onClose])

  useEffect(() => {
    if (messages.length > previousMessageCountRef.current) {
      messagesEndRef.current?.scrollIntoView({ behavior: previousMessageCountRef.current ? 'smooth' : 'auto' })
    }
    previousMessageCountRef.current = messages.length
  }, [messages.length])

  const isOrganizer = Boolean(currentUserId && String(event.createdByUserId || '') === String(currentUserId))
  const eventEndAt = Date.parse(chatWindow?.endsAt || event.effectiveEndTime || event.endTime || '')
  const serverReadOnlyAt = Date.parse(chatWindow?.readOnlyAt || '')
  const recapEndAt = Number.isFinite(serverReadOnlyAt)
    ? serverReadOnlyAt
    : Number.isFinite(eventEndAt) ? eventEndAt + CHAT_RECAP_WINDOW_MS : NaN
  const organizerOnly = Number.isFinite(eventEndAt) && clockNow >= eventEndAt && clockNow < recapEndAt
  const readOnly = Boolean(chatWindow?.readOnly) || !Number.isFinite(recapEndAt) || clockNow >= recapEndAt
  const canPost = Boolean(sessionToken)
    && !readOnly
    && (!organizerOnly || isOrganizer)
    && chatWindow?.canPost !== false
  const statusLabel = readOnly
    ? 'Read only'
    : organizerOnly
      ? 'Organizer recap window'
      : 'Discussion open'
  const categoryClass = getChatCategoryClass(event.category)
  const trimmedDraft = draft.trim()
  const sortedMessages = messages

  const sendMessage = async (submitEvent) => {
    submitEvent.preventDefault()
    if (!trimmedDraft || sending || !canPost) return
    setSending(true)
    setActionError('')
    const clientMessageId = globalThis.crypto?.randomUUID?.()
      || `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const optimisticMessage = {
      id: `optimistic-${clientMessageId}`,
      clientMessageId,
      content: trimmedDraft,
      createdAt: new Date().toISOString(),
      author: {
        faculty: profile?.faculty || '',
        picture: profile?.picture || '',
        isOrganizer,
        isMine: true,
      },
      reactions: [],
      isPinned: false,
      isOptimistic: true,
    }
    setMessages((current) => mergeEventChatMessages(current, [optimisticMessage]))
    try {
      const payload = await apiRequest(`/api/events/${encodeURIComponent(eventId)}/chat`, {
        method: 'POST',
        body: JSON.stringify({ content: trimmedDraft, clientMessageId }),
      })
      const confirmedMessage = payload.message
        ? { ...payload.message, clientMessageId, author: { ...payload.message.author, isMine: true } }
        : { ...optimisticMessage, id: payload.messageId || optimisticMessage.id, isOptimistic: false }
      setMessages((current) => mergeEventChatMessages(current, [confirmedMessage]))
      setDraft('')
      setChatWindow(payload.chatWindow || null)
      applySummary(payload.summary)
      await loadChat({ quiet: true })
    } catch (error) {
      setMessages((current) => current.filter((message) => message.clientMessageId !== clientMessageId))
      setActionError(error.message || 'Unable to send your message.')
      await loadChat({ quiet: true })
    } finally {
      setSending(false)
    }
  }

  const loadOlderMessages = async () => {
    if (!hasMore || !nextCursor || loadingOlder) return
    await loadChat({ cursor: nextCursor, quiet: true })
  }

  const reactToMessage = async (message) => {
    const selected = activeTrayId === message.id
    if (!selected) {
      setActiveTrayId(message.id)
      return
    }
    setActiveTrayId('')
  }

  const sendReaction = async (message, emoji) => {
    setBusyMessageId(message.id)
    setActionError('')
    try {
      await apiRequest(`/api/events/${encodeURIComponent(eventId)}/chat/${encodeURIComponent(message.id)}/reactions`, {
        method: 'POST',
        body: JSON.stringify({ emoji }),
      })
      setActiveTrayId('')
      await loadChat({ quiet: true })
    } catch (error) {
      setActionError(error.message || 'Unable to update this reaction.')
    } finally {
      setBusyMessageId('')
    }
  }

  const setPinned = async (message, pinned) => {
    setBusyMessageId(message.id)
    setActionError('')
    try {
      await apiRequest(`/api/events/${encodeURIComponent(eventId)}/chat/${encodeURIComponent(message.id)}/pin`, {
        method: 'PATCH',
        body: JSON.stringify({ pinned }),
      })
      await loadChat({ quiet: true })
    } catch (error) {
      setActionError(error.message || 'Unable to update the pinned message.')
    } finally {
      setBusyMessageId('')
    }
  }

  const deleteMessage = async (message) => {
    if (!window.confirm('Delete this message from the event discussion?')) return
    setBusyMessageId(message.id)
    setActionError('')
    try {
      const payload = await apiRequest(`/api/events/${encodeURIComponent(eventId)}/chat/${encodeURIComponent(message.id)}`, {
        method: 'DELETE',
      })
      applySummary(payload.summary)
      await loadChat({ quiet: true })
    } catch (error) {
      setActionError(error.message || 'Unable to delete this message.')
    } finally {
      setBusyMessageId('')
    }
  }

  const loadProfilePicture = (message) => message.author.picture || getFacultyLogoPath(message.author.faculty || profile?.faculty || 'SEET')

  return (
    <div className={`event-chat-backdrop ${categoryClass}`} role="presentation" onMouseDown={(mouseEvent) => {
      if (mouseEvent.target === mouseEvent.currentTarget) onClose()
    }}>
      <section ref={shellRef} className="event-chat-shell" role="dialog" aria-modal="true" aria-label={`${event.title} discussion`}>
        <header className="event-chat-header">
          <button type="button" className="event-chat-back" onClick={onClose} aria-label="Back to event">
            <ArrowLeft size={20} aria-hidden="true" />
          </button>
          <div className="event-chat-heading">
            <h1>{event.title}</h1>
            <span className={`event-chat-status ${readOnly ? 'is-readonly' : ''}`}>
              <span aria-hidden="true" />{statusLabel} · {summary.messageCount || 0} messages
            </span>
          </div>
          <span className="event-chat-header-icon" aria-hidden="true"><MessageCircle size={19} /></span>
        </header>

        {pinnedMessage && (
          <aside className="event-chat-pinned-banner" aria-label="Pinned message">
            <Pin size={15} aria-hidden="true" />
            <div>
              <strong>Pinned by organizer</strong>
              <p>{pinnedMessage.content}</p>
            </div>
          </aside>
        )}

        <div className="event-chat-message-list" role="log" aria-live="polite" aria-relevant="additions text">
          {hasMore && (
            <button type="button" className="event-chat-load-older" disabled={loadingOlder} onClick={() => { void loadOlderMessages() }}>
              {loadingOlder ? 'Loading earlier messages…' : 'Load earlier messages'}
            </button>
          )}
          {loading && <p className="event-chat-state">Loading the discussion…</p>}
          {!loading && loadError && (
            <div className="event-chat-error" role="alert">
              <p>{loadError}</p>
              <button type="button" onClick={() => { void loadChat() }}>Try again</button>
            </div>
          )}
          {!loading && !loadError && sortedMessages.length === 0 && (
            <div className="event-chat-empty">
              <span><MessageCircle size={22} aria-hidden="true" /></span>
              <strong>Start the event conversation</strong>
              <p>Ask a question, share an update, or join the vibe.</p>
            </div>
          )}
          {!loading && sortedMessages.map((message) => (
            <article key={message.id} className={`event-chat-message ${message.author.isMine ? 'is-mine' : 'is-incoming'}`}>
              <div className="event-chat-message-author">
                <img
                  src={loadProfilePicture(message)}
                  alt=""
                  loading="lazy"
                  onError={(imageEvent) => {
                    imageEvent.currentTarget.onerror = null
                    imageEvent.currentTarget.src = getFacultyLogoPath(message.author.faculty || 'SEET')
                  }}
                />
                <span>{message.author.isOrganizer ? 'Organizer' : message.author.faculty || 'FUTA'}</span>
              </div>
              <div className="event-chat-message-content">
                <div
                  className="event-chat-bubble"
                  onContextMenu={(contextEvent) => {
                    if (!canPost) return
                    contextEvent.preventDefault()
                    setActiveTrayId(message.id)
                  }}
                  onPointerDown={(pointerEvent) => {
                    if (!canPost) return
                    window.clearTimeout(longPressTimerRef.current)
                    longPressTimerRef.current = window.setTimeout(() => setActiveTrayId(message.id), 460)
                    pointerEvent.currentTarget.setPointerCapture?.(pointerEvent.pointerId)
                  }}
                  onPointerUp={() => window.clearTimeout(longPressTimerRef.current)}
                  onPointerCancel={() => window.clearTimeout(longPressTimerRef.current)}
                >
                  <p>{message.content}</p>
                  <time dateTime={message.createdAt}>{new Date(message.createdAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</time>
                </div>
                {message.reactions.length > 0 && (
                  <div className="event-chat-reaction-pills">
                    {message.reactions.map(({ emoji, count, selected }) => (
                      <button
                        key={emoji}
                        type="button"
                        className={selected ? 'is-selected' : ''}
                        disabled={!canPost || busyMessageId === message.id}
                        aria-label={`${emoji} ${count} reactions${selected ? ', your reaction' : ''}`}
                        onClick={() => { void sendReaction(message, emoji) }}
                      >
                        <span>{emoji}</span>{count}
                      </button>
                    ))}
                  </div>
                )}
                {activeTrayId === message.id && (
                  <div className="event-chat-reaction-tray" role="group" aria-label="Choose a reaction">
                    {REACTION_EMOJIS.map((emoji) => (
                      <button key={emoji} type="button" disabled={!canPost || busyMessageId === message.id} onClick={() => { void sendReaction(message, emoji) }}>
                        {emoji}
                      </button>
                    ))}
                    <button type="button" className="event-chat-reaction-close" aria-label="Close reaction picker" onClick={() => setActiveTrayId('')}><X size={14} /></button>
                  </div>
                )}
                <div className="event-chat-message-tools">
                  <button type="button" disabled={!canPost || busyMessageId === message.id} onClick={() => { void reactToMessage(message) }}>
                    <Smile size={13} aria-hidden="true" /> React
                  </button>
                  {isOrganizer && (
                    <>
                      <button type="button" disabled={busyMessageId === message.id} onClick={() => { void setPinned(message, !message.isPinned) }}>
                        <Pin size={13} aria-hidden="true" />{message.isPinned ? 'Unpin' : 'Pin'}
                      </button>
                      <button type="button" className="event-chat-delete-tool" disabled={busyMessageId === message.id} onClick={() => { void deleteMessage(message) }}>
                        <Trash2 size={13} aria-hidden="true" /> Delete
                      </button>
                    </>
                  )}
                </div>
              </div>
            </article>
          ))}
          <div ref={messagesEndRef} />
        </div>

        {actionError && <p className="event-chat-action-error" role="alert">{actionError}</p>}

        <footer className="event-chat-composer-wrap">
          {canPost ? (
            <form className="event-chat-composer" onSubmit={(submitEvent) => { void sendMessage(submitEvent) }}>
              <textarea
                value={draft}
                maxLength={1000}
                rows={1}
                placeholder={organizerOnly ? 'Share a final organizer update…' : 'Ask a question or join the vibe…'}
                aria-label="Write a message"
                onChange={(changeEvent) => setDraft(changeEvent.target.value)}
              />
              <span className="event-chat-character-count">{draft.length}/1000</span>
              <button type="submit" disabled={!trimmedDraft || sending} aria-label="Send message">
                <Send size={17} aria-hidden="true" />
              </button>
            </form>
          ) : (
            <div className="event-chat-readonly-note" role="status">
              <LockKeyhole size={17} aria-hidden="true" />
              <span>{!sessionToken
                ? 'Sign in to join this discussion.'
                : readOnly
                  ? 'This discussion is read-only. Messages remain available to view.'
                  : 'Only the organizer can post during the 30-minute recap window.'}</span>
            </div>
          )}
          {!sessionToken && <a className="event-chat-signin" href="/?auth=login">Sign in</a>}
        </footer>
      </section>
    </div>
  )
}

export default EventChat
