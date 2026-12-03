export function getRegistrationAnswerType(field) {
  if (field.answerType) return field.answerType
  return field.type === 'select' ? 'options' : field.type || 'text'
}

export function getProfileRegistrationAnswer(field, profile) {
  const question = String(field.question ?? field.label ?? '').toLowerCase()
  const profileValue = question.includes('department')
    ? profile?.department
    : question.includes('level')
      ? profile?.level
      : question.includes('faculty')
        ? profile?.faculty
        : ''
  if (profileValue === undefined || profileValue === null || profileValue === '') return ''
  const answer = String(profileValue)
  if (getRegistrationAnswerType(field) === 'options') {
    const normalize = (value) => String(value).trim().toLowerCase()
    const levelKey = (value) => normalize(value).replace(/\s*l$/, '')
    return (field.options || []).find((option) => normalize(option) === normalize(answer)
      || (question.includes('level') && levelKey(option) === levelKey(answer))) || ''
  }
  if (getRegistrationAnswerType(field) === 'number') {
    const numericAnswer = question.includes('level') ? answer.match(/^\s*(\d+(?:\.\d+)?)\s*L?\s*$/i)?.[1] : answer
    if (!Number.isFinite(Number(numericAnswer))) return ''
    return String(numericAnswer)
  }
  return answer
}

export function getInitialRegistrationAnswers(fields, profile) {
  return Object.fromEntries(fields.map((field) => [field.id, getProfileRegistrationAnswer(field, profile)]))
}
