import type { ChatScreenProps, ExcerptRequest, T3Request } from '../contract'

// The message clock comes from Eve. Reopening an older conversation should
// never assign today's date to an undated event.
export function messageTime(createdAt?: string, now = new Date()) {
  if (!createdAt) return ''
  const date = new Date(createdAt)
  if (!Number.isFinite(date.getTime())) return ''
  const time = date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  if (date.toDateString() === now.toDateString()) return time
  const day = date.toLocaleDateString(undefined, {
    day: 'numeric', month: 'short', ...(date.getFullYear() !== now.getFullYear() && { year: 'numeric' }),
  })
  return day + ' · ' + time
}

export function reviewSummary({ proposals, excerpts, changes, questions }: Pick<ChatScreenProps, 'proposals' | 'excerpts' | 'changes' | 'questions'>) {
  const count = (n: number, label: string) => n ? n + ' ' + label + (n === 1 ? '' : 's') : ''
  return [
    count(proposals.length, 'T3 action'), count(excerpts.length, 'Hub excerpt'),
    count(changes.length, 'preference'), count(questions.length, 'question'),
  ].filter(Boolean).join(' · ')
}

export function excerptDetails({ input }: ExcerptRequest) {
  const { source, area, at, messageCount, characterCount, clipped, provider, model } = input
  const date = new Date(at).toLocaleString(undefined, {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'short',
  })
  const size = messageCount + (messageCount === 1 ? ' message' : ' messages') + ' · ' +
    characterCount + (characterCount === 1 ? ' character' : ' characters') + (clipped ? ' · Clipped' : ' · Full text')
  return {
    source, date, size,
    area: { work: 'Work', research: 'Research', projects: 'Projects', personal: 'Personal' }[area],
    model: (provider === 'openai' ? 'OpenAI' : 'Anthropic') + ' · ' + model,
  }
}

export function proposalDetails({ input }: T3Request) {
  const followUp = 'args' in input
  const { message, runtimeMode = 'approval-required' } = followUp ? input.args : input
  const target = followUp ? 'Thread ' + input.args.threadId :
    input.scratch ? 'Scratch' : input.projectId + (input.worktree ? ' · New worktree from default branch' : ' · Project workspace setting')
  return {
    title: followUp ? 'Send follow-up' : 'Start thread · ' + input.title,
    host: input.machine + (input.environmentId ? ' · ' + input.environmentId : ''),
    target, message, runtimeMode, followUp,
    itemId: followUp ? undefined : input.itemId,
    clientRequestId: followUp ? input.args.clientRequestId : undefined,
  }
}
