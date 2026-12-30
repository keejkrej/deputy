import { isAnswer, type ConversationState } from 'eve/client'
import { interactions, turn, type Interaction } from 'eve/events'
import { excerptKey, isPilotApproval, proposalResult, readProposal } from '../../web/app/_components/pilot-decisions'
import type { Answer, ChatLine, ChatScreenProps, ExcerptRequest, MemoryRequest, Prompt, T3Request } from './contract'

// Keep the full stream in Eve. Only show chat text, human questions and
// validated decisions here. Tool traces can contain private third-party data.
export function conversation(snapshot: ConversationState, submitted: ReadonlySet<string>) {
  const messages: ChatLine[] = []
  const proposals: T3Request[] = []
  const excerpts: Omit<ExcerptRequest, 'ambiguous'>[] = []
  const byDetails = new Map<string, string>()
  const ambiguous = new Set<string>()
  const changes: MemoryRequest[] = []
  const questions: Prompt[] = []
  const pending = new Map(interactions(snapshot.view)
    .filter((ask) => ask.status === 'open' && !ask.answer && !submitted.has(ask.interactionId))
    .map((ask) => [ask.interactionId, ask]))
  for (const message of snapshot.messages) {
    const item = message.metadata?.turnId ? turn(snapshot.view, message.metadata.turnId) : undefined
    const createdAt = message.role === 'user' ? item?.startedAt : item?.endedAt
    let text = ''
    for (const part of message.parts) {
      if (part.type === 'text') text += (text ? '\n\n' : '') + part.text
      if (!isPilotApproval(part) || !part.interaction) continue
      const { interactionId: id } = part.interaction
      const input = readProposal(part)
      // Include settled siblings. Skipping one of two indistinguishable
      // excerpts cannot make it safe to share the other.
      if (input && 'candidate' in input) {
        const key = JSON.stringify([part.interaction.turnId, excerptKey(input)])
        const first = byDetails.get(key)
        if (first && first !== id) {
          ambiguous.add(first)
          ambiguous.add(id)
        } else byDetails.set(key, id)
      }
      const ask = pending.get(id)
      if (ask && part.state === 'approval' && input && ask.call?.callId === part.callId) {
        if ('candidate' in input) {
          const { candidate: _opaque, ...details } = input
          excerpts.push({ id, input: details })
        } else if ('action' in input) changes.push({ id, input })
        else proposals.push({ id, input })
        pending.delete(id)
      } else if (part.interaction.status === 'settled' || part.interaction.answer) {
        const label = part.name === 'hub_excerpt' ? 'Hub excerpt' : input && 'title' in input ? input.title :
          part.name === 't3_call' ? 'Follow-up' : part.name === 'thread_launch' ? 'Thread' : 'Preference'
        messages.push({ id: 'decision-' + id, role: 'status', text: label + ' · ' + proposalResult(part), createdAt })
      }
    }
    if (text.trim()) messages.push({ id: message.id, role: message.role, text, createdAt })
  }
  for (const ask of pending.values()) questions.push(prompt(ask))
  return {
    messages, proposals, changes, questions,
    excerpts: excerpts.map((entry) => ({ ...entry, ambiguous: ambiguous.has(entry.id) })),
  }
}

function prompt({ interactionId: id, request, call }: Interaction): Prompt {
  if (request.kind === 'question' && call?.name !== 'hub_excerpt' && call?.name !== 'hub_recent') {
    return {
      id, text: request.prompt, allowText: request.allowFreeform === true || !request.options?.length,
      options: (request.options ?? []).map(({ id, label, description, style }) =>
        ({ id, label: description ? label + ' · ' + description : label, danger: style === 'danger' })),
    }
  }
  // Never downgrade an unverifiable approval into a generic "yes" prompt.
  const skip = request.kind === 'approval' && request.options?.some((choice) => choice.id === 'deny')
  return {
    id, text: 'Open Deputy on the web to review this request.',
    options: skip ? [{ id: 'deny', label: 'Skip' }] : [], allowText: false,
  }
}

export function validAnswers(answers: readonly Answer[], live: Pick<ChatScreenProps, 'proposals' | 'excerpts' | 'changes' | 'questions'>) {
  if (!answers.length || answers.length > 64 ||
      new Set(answers.map((answer) => answer.interactionId)).size !== answers.length) return false
  const t3 = new Set(live.proposals.map(({ id }) => id))
  return answers.every((answer) => {
    const { interactionId, optionId, text } = answer
    if (!isAnswer(answer) || (text && text.length > 4096)) return false
    const choice = optionId === 'approve' || optionId === 'deny'
    if (t3.has(interactionId)) {
      return choice && answers.length === t3.size && (!text || optionId === 'deny')
    }
    if (answers.length > 1) return false
    const excerpt = live.excerpts.find((request) => request.id === interactionId)
    if (excerpt) return choice && text === undefined && (!excerpt.ambiguous || optionId === 'deny')
    if (live.changes.some((change) => change.id === interactionId)) return choice
    const ask = live.questions.find((ask) => ask.id === interactionId)
    if (!ask) return false
    return optionId ? !text && ask.options.some((option) => option.id === optionId)
      : ask.allowText && Boolean(text?.trim())
  })
}
