import type { ExcerptRequest as Excerpt, PreferenceChange, T3Request } from '../../web/app/_components/pilot-decisions'
export {
  accessLabel, decisionsFor, draftKey, feedbackLimit, modelRoute, preferenceLabels, proposalResult,
} from '../../web/app/_components/pilot-decisions'
export type { PreferenceChange, T3Request }

export interface Answer {
  interactionId: string
  optionId?: string
  text?: string
}

export interface ChatLine {
  id: string
  role: 'user' | 'assistant' | 'status'
  text: string
  createdAt?: string
}

export interface MemoryRequest {
  id: string
  input: PreferenceChange
}

export type ExcerptRequest = Excerpt & { readonly ambiguous: boolean }

export interface Prompt {
  id: string
  text: string
  options: readonly { id: string; label: string; danger?: boolean }[]
  allowText: boolean
}

export interface ChatScreenProps {
  messages: readonly ChatLine[]
  proposals: readonly T3Request[]
  excerpts: readonly ExcerptRequest[]
  changes: readonly MemoryRequest[]
  questions: readonly Prompt[]
  working: boolean
  submitting: boolean
  ready: boolean
  error?: string
  onSend(text: string): Promise<boolean>
  onDecide(answers: readonly Answer[]): Promise<boolean>
  onReconnect(): void
  onSignOut(): void
}
