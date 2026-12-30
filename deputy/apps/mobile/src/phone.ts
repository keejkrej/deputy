import type { SessionStreamEvent } from 'eve/client'
import type { Fact, Progress, StoredLine } from 'eve/events'
import type { Answer } from './contract'

// Neither the browser callback nor messages may select where a credential goes.
export function deploymentOrigin(value: string | undefined) {
  if (!value || !value.startsWith('https://') || new URL(value).origin !== value)
    throw new Error('Set EXPO_PUBLIC_DEPUTY_ORIGIN to your Deputy HTTPS origin without a trailing slash.')
  return value
}
export const origin = deploymentOrigin(process.env.EXPO_PUBLIC_DEPUTY_ORIGIN)
export const authorizationEndpoint = origin + '/api/phone/authorize'
export const redirectUri = 'dev.deputy.chat://oauth/callback'
export type Phone = { token: string; expiresAt: string }

export function readPhone(value: unknown): Phone | undefined {
  if (!value || typeof value !== 'object') return
  const { token, expiresAt } = value as Partial<Phone>
  if (typeof token !== 'string' || !/^dpm1_[A-Za-z0-9_-]{43}$/.test(token) ||
      typeof expiresAt !== 'string' || !(Date.parse(expiresAt) > Date.now())) return
  return { token, expiresAt }
}

// A build pointed at a different deployment must never replay the old session there.
export function restorePhone(value: unknown) {
  if (!value || typeof value !== 'object' || !('origin' in value) || value.origin !== origin) return
  return readPhone(value)
}

export class SessionExpired extends Error {}

async function bounded<T>(signal: AbortSignal | undefined, send: (signal: AbortSignal) => Promise<T>) {
  const request = new AbortController()
  const abort = () => request.abort()
  if (signal?.aborted) abort()
  signal?.addEventListener('abort', abort)
  const timeout = setTimeout(abort, 20_000)
  try {
    const result = await send(request.signal)
    // Eve can end an iterator cleanly on cancellation. A timed-out read
    // is never a successful refresh, even if it yielded some events.
    if (request.signal.aborted) throw new Error('Request interrupted')
    return result
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener('abort', abort)
  }
}

function post(path: string, phone?: Phone, body?: object, signal?: AbortSignal) {
  return bounded(signal, async (signal) => {
    const response = await fetch(origin + path, {
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal,
      headers: {
        Accept: 'application/json',
        ...(phone && { Authorization: 'Bearer ' + phone.token }),
        ...(body && { 'Content-Type': 'application/json' }),
      },
      ...(body && { body: JSON.stringify(body) }),
    })
    if (response.status === 401 || response.status === 403) throw new SessionExpired()
    if (response.status === 204) return
    if (![200, 202].includes(response.status) || response.redirected) throw new Error()
    return await response.json() as unknown
  })
}

export async function exchange(callback: string, state: string, codeVerifier: string): Promise<Phone> {
  const validState = /^[a-f0-9]{32}$/.test(state)
  const validVerifier = /^[a-zA-Z0-9._~-]{43,128}$/.test(codeVerifier)
  if (!validState || !validVerifier || !callback.startsWith(redirectUri + '?')) throw new SessionExpired()
  const code = new URL(callback).searchParams.get('code')
  // Only accept the exact URL for this in-memory request, with no duplicate
  // parameters, fragments, credentials or other data supplied by another app.
  if (!code || !/^[a-zA-Z0-9_-]{43}$/.test(code) ||
      (callback !== redirectUri + '?code=' + code + '&state=' + state &&
       callback !== redirectUri + '?state=' + state + '&code=' + code)) throw new SessionExpired()
  const phone = readPhone(await post('/api/phone/exchange', undefined, { code, codeVerifier }))
  if (!phone) throw new Error()
  return phone
}

export async function revoke(phone: Phone) {
  try {
    return await post('/api/phone/sign-out', phone) === undefined
  } catch (error) {
    return error instanceof SessionExpired
  }
}

export async function primary(phone: Phone, signal?: AbortSignal) {
  if (!readPhone(phone)) throw new SessionExpired()
  const value = await post('/eve/v1/chat/primary', phone, undefined, signal)
  const id = (value as { sessionId?: unknown } | undefined)?.sessionId
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(id)) throw new Error()
  return id
}

export type Payload = { message: string } | { answers: readonly Answer[] }

// The SDK's send/respond helpers start following without another authorization
// boundary. Only ask for a JSON receipt. Never retry a write automatically.
export async function submit(phone: Phone, id: string, payload: Payload, signal: AbortSignal) {
  const receipt = await post('/eve/v1/session/' + id, phone, payload, signal)
  const data = receipt as { sessionId?: unknown; deliveryId?: unknown } | undefined
  if (data?.sessionId !== id || !data.deliveryId || typeof data.deliveryId !== 'string') throw new Error()
  return data.deliveryId
}

// Eve's tolerant streaming reader may skip an invalid final record. An
// approval UI must know it consumed every committed line, including the last
// one that might have closed a previously open request. Validate the entire
// bounded v27 response before handing the events to Eve's conversationOf.
export function catchUp(phone: Phone, id: string, streamIndex: number, signal: AbortSignal, lastAt = '') {
  return bounded(signal, async (signal) => {
    const url = origin + '/eve/v1/session/' + id + '/stream?includeTailIndex=1&follow=false&startIndex=' + streamIndex
    const response = await fetch(url, {
      credentials: 'omit', redirect: 'error', cache: 'no-store', signal,
      headers: { Authorization: 'Bearer ' + phone.token },
    })
    if (response.status === 401 || response.status === 403) throw new SessionExpired()
    const end = response.headers.get('x-eve-stream-tail-index')
    if (response.status !== 200 || response.redirected || response.headers.get('x-eve-stream-version') !== '27' ||
        !end || !/^(?:-1|\d{1,15})$/.test(end)) throw new Error('Invalid chat stream')
    const events: SessionStreamEvent[] = []
    let line = streamIndex
    let at = lastAt
    for (const raw of (await response.text()).split('\n')) {
      if (!raw.trim()) continue
      const record = JSON.parse(raw) as StoredLine<Fact, Progress> | { $eve: unknown }
      if (record && typeof record === 'object' && '$eve' in record) {
        // A transport keepalive is not a stored line and has no cursor.
        if (record.$eve === 'heartbeat' && Object.keys(record).length === 1) continue
        throw new Error('Unexpected stream control')
      }
      if (!record || typeof record !== 'object' || ('facts' in record) === ('progress' in record)) throw new Error()
      if ('facts' in record) {
        if (typeof record.at !== 'string' || !Number.isFinite(Date.parse(record.at))) throw new Error()
        at = record.at
      }
      const parts = 'facts' in record ? record.facts : [record.progress]
      if (!Array.isArray(parts) || !parts.length) throw new Error()
      for (const [index, part] of parts.entries()) {
        if (!part || typeof part.type !== 'string' || !part.data || typeof part.data !== 'object') throw new Error()
        events.push({ ...part, meta: { position: { line, index }, at, endOfLine: index === parts.length - 1 } })
      }
      line++
    }
    if (line !== Number(end) + 1) throw new Error('Incomplete chat stream')
    return { events, streamIndex: line }
  })
}
