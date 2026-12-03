export function mergeEventChatMessages(existing, incoming) {
  const merged = [...existing]
  for (const message of incoming) {
    const index = merged.findIndex((current) => current.id === message.id
      || (message.clientMessageId && current.clientMessageId === message.clientMessageId))
    if (index < 0) {
      merged.push({ ...message, isOptimistic: false })
      continue
    }
    const current = merged[index]
    merged[index] = {
      ...current,
      ...message,
      author: {
        ...current.author,
        ...message.author,
        isMine: typeof message.author?.isMine === 'boolean' ? message.author.isMine : Boolean(current.author?.isMine),
      },
      isOptimistic: Boolean(message.isOptimistic),
    }
  }
  return merged.sort((first, second) => new Date(first.createdAt) - new Date(second.createdAt))
}
