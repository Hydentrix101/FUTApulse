export function escapeCsvCell(value) {
  const text = String(value ?? '')
  const safeText = /^\s*[=+\-@]/.test(text) ? `'${text}` : text
  return `"${safeText.replace(/"/g, '""')}"`
}
