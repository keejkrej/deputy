import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { Chat } from '../src/chat'
import { decisionsFor } from '../src/contract'
import { catchUp, deploymentOrigin, exchange, SessionExpired, primary, readPhone, redirectUri, restorePhone, revoke } from '../src/phone'
import { excerpt, launch, opening, pending, stream } from './stream'

const phone = { token: 'dpm1_' + 't'.repeat(43), expiresAt: '2099-01-01T00:00:00Z' }
const sessionId = 'wrun_fixture'
const origin = 'https://deputy.example'
const path = '/eve/v1/session/' + sessionId

test('requires a fixed HTTPS origin and binds stored sessions to that deployment', () => {
  for (const invalid of [undefined, '', 'http://example.org', origin + '/', origin + '/chat',
    'https://user@example.org', origin + '?query', origin + '#fragment']) {
    assert.throws(() => deploymentOrigin(invalid))
  }
  assert.equal(deploymentOrigin(origin), origin)
  assert.equal(restorePhone(phone), undefined)
  assert.equal(restorePhone({ ...phone, origin: 'https://other.example' }), undefined)
  assert.deepEqual(restorePhone({ ...phone, origin }), phone)
})

test('exchanges a bound Railway return and signs out without ambient credentials or redirects', async (t) => {
  const code = 'a'.repeat(43)
  const codeVerifier = 'u'.repeat(128)
  const state = 'c'.repeat(32)
  const callback = redirectUri + '?code=' + code + '&state=' + state
  let requests = 0
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests++
    assert.equal(init.redirect, 'error')
    assert.equal(init.credentials, 'omit')
    assert.equal(init.method, 'POST')
    if (url === origin + '/api/phone/exchange') {
      assert.deepEqual(init.headers, { 'Content-Type': 'application/json', Accept: 'application/json' })
      assert.deepEqual(JSON.parse(String(init.body)), { code, codeVerifier })
      return Response.json({ ...phone, unrelated: 'discard' })
    }
    assert.equal(url, origin + '/api/phone/sign-out')
    assert.equal(init.body, undefined)
    assert.deepEqual(init.headers, { Authorization: 'Bearer ' + phone.token, Accept: 'application/json' })
    return new Response(null, { status: 204 })
  })
  for (const unsafe of [
    'incomplete', callback + '&state=' + state, callback + '#fragment',
    callback + '&code=' + code, callback.replace('callback?', 'callback/extra?'),
    callback.replace('oauth', 'other'), callback.replace('dev.deputy.chat', 'https'),
    callback.replace(state, 'd'.repeat(32)), callback.replace(code, 'short'),
  ]) await assert.rejects(() => exchange(unsafe, state, codeVerifier), SessionExpired)
  await assert.rejects(() => exchange(callback, state, 'short'), SessionExpired)
  assert.equal(readPhone({ ...phone, expiresAt: '1999-01-01T00:00:00Z' }), undefined)
  assert.equal(readPhone({ ...phone, token: 'unscoped' }), undefined)
  assert.deepEqual(await exchange(callback, state, codeVerifier), phone)
  assert.equal(await revoke(phone), true)
  assert.equal(requests, 2)
})

test('does not follow a session ID into another route', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ sessionId: '../other' }))
  await assert.rejects(primary(phone))
})

test('sign-out reports offline revocation and treats an already expired credential as gone', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline') })
  assert.equal(await revoke(phone), false)
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 401 }))
  assert.equal(await revoke(phone), true)
})

test('a short stream cannot unlock the composer or commit a partial cursor', async (t) => {
  const { chat, reads } = fixture(t, [opening])
  const partial = t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/primary')) return Response.json({ sessionId })
    const response = stream([opening])
    response.headers.set('x-eve-stream-tail-index', '6')
    return response
  })
  await chat.connect()
  assert.equal(chat.snapshot().ready, false)
  assert.equal(await chat.send('No'), false)
  partial.mock.restore()
  await chat.connect()
  assert.deepEqual(reads, [0])
  assert.equal(chat.snapshot().ready, true)
})

test('the inner read timeout fails even if the transport returns cleanly on abort', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const foreground = new AbortController()
  let started!: () => void
  const reading = new Promise<void>((resolve) => { started = resolve })
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const response = stream([opening])
    const body = new ReadableStream({
      start(controller) {
        init.signal?.addEventListener('abort', () => controller.close())
        started()
      },
    })
    response.headers.set('x-eve-stream-tail-index', '-1')
    return new Response(body, { headers: response.headers })
  })
  const result = catchUp(phone, sessionId, 0, foreground.signal)
  await reading
  t.mock.timers.tick(20_001)
  await assert.rejects(result)
  assert.equal(foreground.signal.aborted, false)
})

test('a malformed last line cannot re-enable a cached approval after reconnect', async (t) => {
  const history = pending()
  const { chat, reads } = fixture(t, history)
  await chat.connect()
  const answers = decisionsFor(chat.snapshot().proposals, new Set(['ask-0']), '')!
  const broken = t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/primary')) return Response.json({ sessionId })
    const headers = stream(history).headers
    headers.set('x-eve-stream-tail-index', String(history.length))
    return new Response('{"at":', { headers })
  })
  await chat.connect()
  assert.equal(chat.snapshot().ready, false)
  assert.equal(chat.snapshot().proposals.length, 0)
  assert.equal(await chat.decide(answers), false)
  broken.mock.restore()
  await chat.connect()
  assert.deepEqual(reads, [0, history.length])
  assert.equal(chat.snapshot().ready, true)
})

function fixture(t: TestContext, lines: object[][]) {
  const posts: unknown[] = []
  const reads: number[] = []
  let revoked = false
  const chat = new Chat(phone, () => { revoked = true })
  t.after(() => chat.disconnect())
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const target = new URL(url)
    assert.equal(target.origin, origin)
    assert.equal(init.credentials, 'omit')
    assert.equal(init.redirect, 'error')
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + phone.token)
    if (target.pathname === '/eve/v1/chat/primary') {
      assert.equal(init.method, 'POST')
      assert.equal(init.body, undefined)
      return Response.json({ sessionId })
    }
    if (target.pathname === path + '/stream') {
      assert.equal(target.searchParams.get('includeTailIndex'), '1')
      assert.equal(target.searchParams.get('follow'), 'false')
      const index = Number(target.searchParams.get('startIndex') ?? '0')
      reads.push(index)
      return stream(lines, index, init.signal)
    }
    assert.equal(target.pathname, path)
    assert.equal(target.search, '')
    assert.equal(init.method, 'POST')
    assert.equal(new Headers(init.headers).get('accept'), 'application/json')
    posts.push(JSON.parse(String(init.body)))
    return Response.json({ sessionId, deliveryId: 'accepted' }, { status: 202 })
  })
  return { chat, posts, reads, revoked: () => revoked }
}

test('replays the primary chat, selects exactly one launch and forbids repeat taps', { timeout: 5000 }, async (t) => {
  const { chat, posts, reads } = fixture(t, pending())
  await chat.connect()
  const { proposals, messages, ready } = chat.snapshot()
  assert.equal(ready, true)
  assert.equal(messages[0]?.text, 'Plan my day')
  assert.equal(messages[0]?.createdAt, '2026-01-02T03:04:05.000Z')
  assert.deepEqual(proposals.map((entry) => entry.input), [launch(1), launch(2)])
  assert.deepEqual(reads, [0])
  assert.deepEqual(posts, [])
  assert.equal(await chat.send('approve both'), false)
  const answers = decisionsFor(proposals, new Set(['ask-1']), 'Prefer the second')!
  assert.equal(await chat.decide(answers.slice(0, 1)), false)
  assert.deepEqual(await Promise.all([chat.decide(answers), chat.decide(answers)]), [true, false])
  assert.equal(await chat.decide(answers), false)
  assert.deepEqual(posts, [{ answers: [
    { interactionId: 'ask-0', optionId: 'deny', text: 'Prefer the second' },
    { interactionId: 'ask-1', optionId: 'approve' },
  ] }])
})

test('a malformed approval can only be skipped, preference decisions remain separate', { timeout: 5000 }, async (t) => {
  const { chat, posts } = fixture(t, pending([
    { ...launch(1), unreviewed: true }, { action: 'save', text: 'Prefer short answers' },
  ]))
  await chat.connect()
  const { questions, proposals, changes } = chat.snapshot()
  assert.equal(proposals.length, 0)
  assert.equal(changes[0]?.input.text, 'Prefer short answers')
  assert.deepEqual(questions[0]?.options, [{ id: 'deny', label: 'Skip' }])
  assert.equal(await chat.decide([{ interactionId: 'ask-0', optionId: 'approve' }]), false)
  const answers = [{ interactionId: 'ask-1', optionId: 'approve' }]
  assert.equal(await chat.decide(answers), true)
  assert.deepEqual(posts, [{ answers }])
})

test('a Hub excerpt needs a standalone decision and never joins T3, memory or another excerpt', async (t) => {
  const { chat, posts } = fixture(t, pending([
    excerpt, { ...excerpt, candidate: 'a'.repeat(32), at: '2026-03-16T12:15:01Z' }, launch(1), { action: 'save', text: 'Be concise' },
  ]))
  await chat.connect()
  const state = chat.snapshot()
  assert.equal(state.excerpts.length, 2)
  assert.equal(state.proposals.length, 1)
  assert.equal(state.changes.length, 1)
  assert.equal(state.questions.length, 0)
  assert.ok(!JSON.stringify(state).includes(excerpt.candidate))
  const allow = { interactionId: 'ask-0', optionId: 'approve' }
  for (const id of ['ask-1', 'ask-2', 'ask-3']) {
    assert.equal(await chat.decide([allow, { interactionId: id, optionId: 'deny' }]), false)
  }
  assert.equal(await chat.decide([{ ...allow, text: 'Every excerpt' }]), false)
  assert.equal(await chat.decide([{ ...allow, interactionId: 'old-id' }]), false)
  assert.equal(await chat.send('Read it'), false)
  assert.deepEqual(posts, [])
  assert.equal(await chat.decide([allow]), true)
  assert.equal(await chat.decide([allow]), false)
  assert.deepEqual(posts, [{ answers: [allow] }])
  assert.deepEqual(chat.snapshot().excerpts.map((request) => request.id), ['ask-1'])
})

test('indistinguishable excerpts stay blocked after skipping a sibling', async (t) => {
  const { chat, posts } = fixture(t, pending([
    excerpt, { ...excerpt, candidate: 'a'.repeat(32), at: '2026-03-16T12:15:00.200Z' },
  ]))
  await chat.connect()
  assert.deepEqual(chat.snapshot().excerpts.map((item) => item.ambiguous), [true, true])
  const skip = { interactionId: 'ask-0', optionId: 'deny' }
  assert.equal(await chat.decide([{ ...skip, optionId: 'approve' }]), false)
  assert.equal(await chat.decide([skip]), true)
  assert.deepEqual(chat.snapshot().excerpts.map((item) => item.ambiguous), [true])
  assert.equal(await chat.decide([{ interactionId: 'ask-1', optionId: 'approve' }]), false)
  assert.deepEqual(posts, [{ answers: [skip] }])
})

for (const outcome of ['awaiting-input', 'ignored']) {
  test('an unanswered excerpt is restored with notice after ' + outcome, { timeout: 5000 }, async (t) => {
    const lines: object[][] = pending([excerpt])
    const { chat, posts } = fixture(t, lines)
    await chat.connect()
    const allow = { interactionId: 'ask-0', optionId: 'approve' }
    assert.equal(await chat.decide([allow]), true)
    assert.deepEqual(chat.snapshot().excerpts, [])
    const scope = { turnId: 'turn_0' }
    const deliveryId = 'accepted'
    lines.push([
      { type: 'delivery.admitted', scope, data: { deliveryId } },
      { type: 'response.submitted', scope, data: {
        deliveryId, interactionId: allow.interactionId, responseId: 'reply', value: { optionId: 'approve' },
      } },
      { type: 'response.settled', scope, data: { responseId: 'reply', outcome: 'refused' } },
      { type: 'delivery.settled', scope, data: { deliveryId, outcome } },
    ])
    await chat.connect()
    assert.match(chat.snapshot().error ?? '', /wasn’t applied/)
    assert.equal(chat.snapshot().excerpts.length, 1)
    assert.deepEqual(posts, [{ answers: [allow] }])
  })
}

test('malformed Hub requests reveal no text and can only be skipped', async (t) => {
  const { chat, posts } = fixture(t, pending([
    { ...excerpt, text: 'untrusted text' }, { ...excerpt, model: 'unknown' }, { ...excerpt, characterCount: 1601 },
  ]))
  await chat.connect()
  const state = chat.snapshot()
  assert.equal(state.excerpts.length, 0)
  assert.equal(state.questions.length, 3)
  assert.doesNotMatch(JSON.stringify(state), /untrusted text|Ignore this summary|candidate/)
  for (const question of state.questions) {
    assert.equal(question.allowText, false)
    assert.deepEqual(question.options, [{ id: 'deny', label: 'Skip' }])
    assert.equal(await chat.decide([{ interactionId: question.id, optionId: 'approve' }]), false)
  }
  const skip = { interactionId: 'ask-0', optionId: 'deny' }
  assert.equal(await chat.decide([skip]), true)
  assert.deepEqual(posts, [{ answers: [skip] }])
})

test('a Hub tool cannot downgrade to a generic free-form question', async (t) => {
  const lines = pending([excerpt])
  const changed: object[][] = JSON.parse(JSON.stringify(lines).replace(
    '"kind":"approval"', '"kind":"question","allowFreeform":true',
  ))
  const { chat, posts } = fixture(t, changed)
  await chat.connect()
  const { questions, excerpts } = chat.snapshot()
  assert.equal(excerpts.length, 0)
  assert.deepEqual(questions, [{
    id: 'ask-0', text: 'Open Deputy on the web to review this request.', options: [], allowText: false,
  }])
  assert.equal(await chat.decide([{ interactionId: 'ask-0', optionId: 'approve' }]), false)
  assert.equal(await chat.decide([{ interactionId: 'ask-0', text: 'approve' }]), false)
  assert.deepEqual(posts, [])
})

test('disconnecting drops pending Hub permissions until a complete authenticated replay', async (t) => {
  const { chat, posts } = fixture(t, pending([excerpt]))
  await chat.connect()
  assert.equal(chat.snapshot().working, false)
  assert.equal(chat.snapshot().excerpts.length, 1)
  chat.disconnect()
  assert.deepEqual(chat.snapshot().excerpts, [])
  assert.equal(await chat.decide([{ interactionId: 'ask-0', optionId: 'approve' }]), false)
  await chat.connect()
  const skip = { interactionId: 'ask-0', optionId: 'deny' }
  assert.equal(await chat.decide([skip]), true)
  assert.equal(await chat.decide([{ ...skip, optionId: 'approve' }]), false)
  assert.deepEqual(posts, [{ answers: [skip] }])
})

test('backgrounding detaches, rechecks the primary and resumes at its committed cursor', { timeout: 5000 }, async (t) => {
  const lines = pending()
  const { chat, reads, posts } = fixture(t, lines)
  await chat.connect()
  chat.disconnect()
  assert.equal(chat.snapshot().ready, false)
  assert.deepEqual(chat.snapshot().messages, [])
  assert.equal(await chat.send('offline'), false)
  await chat.connect()
  assert.deepEqual(reads, [0, lines.length])
  assert.equal(chat.snapshot().proposals.length, 2)
  assert.deepEqual(posts, [])
})

test('ordinary text uses the attached session, never creates a new chat', { timeout: 5000 }, async (t) => {
  const { chat, posts } = fixture(t, [opening])
  await chat.connect()
  assert.equal(await chat.send('  '), false)
  assert.equal(await chat.send('🙂'.repeat(20_000)), false)
  assert.equal(await chat.send('What should I review?'), true)
  assert.deepEqual(posts, [{ message: 'What should I review?' }])
})

for (const configured of [false, true]) {
  test(configured ? 'redacts unexpected model errors' : 'points an owner without a model to the web dashboard', async (t) => {
    const error = {
      code: 'REACTION_FAILED',
      message: configured ? 'private provider diagnostic' : 'Choose and enable a Deputy model with an API key in the dashboard.',
    }
    const scope = { turnId: 'turn_0' }
    const lines = [...pending().slice(0, 2), [
      { type: 'turn.settled', scope, data: { ...scope, outcome: 'failed', error } },
      { type: 'delivery.settled', data: { ...scope, deliveryId: 'delivery-1', outcome: 'failed' } },
    ]]
    const { chat } = fixture(t, lines)
    await chat.connect()
    assert.equal(chat.snapshot().ready, true)
    assert.match(chat.snapshot().error ?? '', configured ? /couldn’t complete/ : /Enable a model .*web dashboard/)
    assert.doesNotMatch(JSON.stringify(chat.snapshot()), /private provider/)
  })
}

test('an uncertain submission is never replayed on next foreground', { timeout: 5000 }, async (t) => {
  const { chat, posts } = fixture(t, [opening])
  await chat.connect()
  let attempts = 0
  const offline = t.mock.method(globalThis, 'fetch', async () => {
    attempts++
    throw new Error('The peer closed the connection')
  })
  assert.equal(await chat.send('Check this'), false)
  assert.match(chat.snapshot().error ?? '', /Delivery uncertain/)
  offline.mock.restore()
  await chat.connect()
  assert.equal(attempts, 1)
  assert.equal(chat.snapshot().ready, true)
  assert.deepEqual(posts, [])
})

test('revocation detaches without displaying raw server errors', { timeout: 5000 }, async (t) => {
  const { chat, revoked } = fixture(t, [opening])
  await chat.connect()
  t.mock.method(globalThis, 'fetch', async () => new Response('private response', { status: 403 }))
  assert.equal(await chat.send('Test'), false)
  assert.equal(revoked(), true)
  assert.equal(chat.snapshot().ready, false)
  assert.doesNotMatch(JSON.stringify(chat.snapshot()), /private response/)
})

test('revocation between bounded reads clears history before any later turn can arrive', { timeout: 5000 }, async (t) => {
  const { chat, posts, revoked } = fixture(t, pending())
  await chat.connect()
  assert.equal(chat.snapshot().messages.length, 1)
  const stop = new Promise<void>((resolve) => {
    chat.subscribe(() => { if (!chat.snapshot().ready) resolve() })
  })
  const approved = decisionsFor(chat.snapshot().proposals, new Set(['ask-0']), '')!
  assert.equal(await chat.decide(approved), true)
  let requests = 0
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests++
    assert.equal(new URL(url).searchParams.get('follow'), 'false')
    assert.equal(init.method ?? 'GET', 'GET')
    return new Response('revoked', { status: 403 })
  })
  await stop
  assert.equal(revoked(), true)
  assert.deepEqual(chat.snapshot().messages, [])
  assert.equal(await chat.decide(approved), false)
  assert.equal(requests, 1)
  assert.equal(posts.length, 1)
})
