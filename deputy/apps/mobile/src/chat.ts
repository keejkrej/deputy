import { conversationOf, type ConversationState, type SessionStreamEvent } from 'eve/client'
import { activeTurn, delivery, failure, interaction, session, turns } from 'eve/events'
import type { Answer, ChatScreenProps } from './contract'
import { conversation, validAnswers } from './conversation'
import { catchUp, SessionExpired, primary, submit, type Payload, type Phone } from './phone'

type State = Omit<ChatScreenProps, 'onSend' | 'onDecide' | 'onReconnect' | 'onSignOut'>
const disconnected: State = {
  messages: [], proposals: [], excerpts: [], changes: [], questions: [],
  ready: false, working: false, submitting: false, error: undefined,
}

// One instance per device login. Reattach from Eve's in-memory cursor after
// backgrounding. A new process asks for the same chat and replays its stream.
export class Chat {
  private readonly phone: Phone
  private readonly expire: () => void
  private state = disconnected
  private readonly listeners = new Set<() => void>()
  private request?: AbortController
  private timer?: ReturnType<typeof setTimeout>
  private id = ''
  private streamIndex = 0
  private events: SessionStreamEvent[] = []
  private snapshotAtCursor?: ConversationState
  private readonly receipts = new Map<string, string[]>()

  constructor(phone: Phone, expire: () => void) {
    this.phone = phone
    this.expire = expire
  }

  snapshot = () => this.state
  subscribe = (notify: () => void) => {
    this.listeners.add(notify)
    return () => this.listeners.delete(notify)
  }
  private update(patch: Partial<State>) {
    this.state = { ...this.state, ...patch }
    this.listeners.forEach((notify) => notify())
  }
  private fail(error: unknown) {
    const message = this.state.submitting
      ? 'Delivery uncertain. Check the chat before retrying.'
      : 'Connection lost. Your chat is saved.'
    this.disconnect()
    if (error instanceof SessionExpired) {
      this.expire()
    } else {
      this.update({ error: message })
    }
  }
  disconnect = () => {
    this.request?.abort()
    this.request = undefined
    clearTimeout(this.timer)
    this.timer = undefined
    this.update(disconnected)
  }
  connect = async () => {
    this.disconnect()
    const request = new AbortController()
    this.request = request
    const { signal } = request
    try {
      const sessionId = await primary(this.phone, signal)
      if (signal.aborted) return
      if (this.id !== sessionId) {
        this.id = sessionId
        this.streamIndex = 0
        this.events = []
        this.snapshotAtCursor = undefined
        this.receipts.clear()
      }
      await this.read(signal)
    } catch (error) {
      if (!signal.aborted) this.fail(error)
    }
  }

  private schedule(signal: AbortSignal, delay: number) {
    this.timer = setTimeout(() => { void this.read(signal) }, delay)
  }
  private async read(signal: AbortSignal) {
    this.timer = undefined
    if (signal.aborted) return
    try {
      const chunk = await catchUp(this.phone, this.id, this.streamIndex, signal, this.events.at(-1)?.meta.at)
      if (signal.aborted) return
      if (chunk.events.length || !this.snapshotAtCursor) {
        const events = this.events.concat(chunk.events)
        const snapshot = conversationOf(events)
        if (session(snapshot.view).status === 'ended') throw new Error()
        this.events = events
        this.snapshotAtCursor = snapshot
      }
      this.streamIndex = chunk.streamIndex
      if (chunk.events.length || !this.state.ready) this.publish(this.snapshotAtCursor)
      this.schedule(signal, this.state.working || this.receipts.size ? 500 : 5000)
    } catch (error) {
      if (!signal.aborted) this.fail(error)
    }
  }
  private publish(snapshot: ConversationState) {
    const { view } = snapshot
    let refused = false
    for (const [deliveryId, ids] of this.receipts) {
      const receipt = delivery(view, deliveryId)
      if (receipt?.status !== 'settled') continue
      this.receipts.delete(deliveryId)
      // Eve can settle a delivery while a policy leaves the individual
      // answer unanswered. Restore only open requests and explain the retry.
      if (!receipt.outcome || ['refused', 'failed', 'ignored'].includes(receipt.outcome) || ids.some((id) => {
        const request = interaction(view, id)
        return request?.status === 'open' && !request.answer
      })) refused = true
    }
    const live = conversation(snapshot, new Set([...this.receipts.values()].flat()))
    const waiting = live.proposals.length || live.excerpts.length || live.changes.length || live.questions.length
    const working = Boolean(this.receipts.size || activeTurn(view) && !waiting)
    const failed = !working && failure(view, turns(view).at(-1)?.turnId)
    const needsModel = failed && failed.code === 'REACTION_FAILED' &&
      failed.message === 'Choose and enable a Deputy model with an API key in the dashboard.'
    this.update({
      ...live, ready: true, working,
      error: refused ? 'Your response wasn’t applied. Review the latest chat.'
        : needsModel ? 'Enable a model with an API key in Deputy’s web dashboard, then send your message again.'
        : failed ? 'Deputy couldn’t complete the last request.' : undefined,
    })
  }
  send = (text: string) => this.post({ message: text })
  decide = (answers: readonly Answer[]) => this.post({ answers })
  private async post(payload: Payload) {
    const signal = this.request?.signal
    const current = this.snapshotAtCursor
    const { ready, submitting, working } = this.state
    if (!current || !signal || signal.aborted || !ready || submitting) return false
    if ('message' in payload) {
      if (!payload.message.trim() || working || activeTurn(current.view)) return false
    } else if (!validAnswers(payload.answers, this.state)) return false
    if (new TextEncoder().encode(JSON.stringify(payload)).length > 60 * 1024) {
      this.update({ error: 'Please shorten the message before sending.' })
      return false
    }
    this.update({ submitting: true, error: undefined })
    try {
      const deliveryId = await submit(this.phone, this.id, payload, signal)
      if (signal.aborted) return false
      this.receipts.set(deliveryId, 'answers' in payload ? payload.answers.map((a) => a.interactionId) : [])
      this.publish(this.snapshotAtCursor ?? current)
      this.update({ submitting: false })
      // Wake a sleeping reader, but never start two reads from the same cursor.
      if (this.timer !== undefined) {
        clearTimeout(this.timer)
        this.schedule(signal, 0)
      }
      return true
    } catch (error) {
      if (!signal.aborted) this.fail(error)
      return false
    }
  }
}
