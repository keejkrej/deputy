import assert from 'node:assert/strict'
import test from 'node:test'
import {
  accessLabel, decisionsFor, draftKey, modelRoute, type T3Request,
} from '../src/contract'
import { excerptDetails, messageTime, proposalDetails, reviewSummary } from '../src/ui/presentation'
import { excerpt } from './stream'

const brief = 'First line\n' + 'x'.repeat(15_980) + '\nLast line'
const launch = {
  machine: 'host-a', title: 'Review build', environmentId: 'target', projectId: 'project', message: brief,
  itemId: 'itm_1', worktree: true, taskKind: 'complex', runtimeMode: 'full-access',
  modelSelection: { instanceId: 'plan', model: 'model', options: { effort: 'high', ultracode: true } },
} as const
const followUp = {
  machine: 'host-b', tool: 't3_thread_send', args: { threadId: 'test-thread', message: 'Continue\nwith tests.' },
} as const
const proposals: T3Request[] = [{ id: 'a', input: launch }, { id: 'b', input: followUp }]

test('the mobile approval contains the complete multiline task, destination, model, access and thread identity', () => {
  const start = proposalDetails(proposals[0])
  assert.equal(start.message, brief)
  assert.equal(start.host, 'host-a · target')
  assert.equal(start.title, 'Start thread · Review build')
  assert.equal(start.itemId, 'itm_1')
  assert.match(start.target, /project · New worktree from default branch/)
  assert.match(accessLabel(start.runtimeMode), /Full access.*without further approval/)
  assert.match(modelRoute(launch), /model on plan.*complex.*high.*Ultracode on/)
  const continuation = proposalDetails(proposals[1])
  assert.equal(continuation.target, 'Thread test-thread')
  assert.equal(continuation.message, followUp.args.message)
  assert.equal(continuation.host, 'host-b')
  assert.match(accessLabel(continuation.runtimeMode), /Supervised/)
  assert.equal(modelRoute(followUp), 'Existing thread model')
  const scratch = { machine: 'host', title: 'Scratch task', scratch: true, message: 'Summarize' }
  assert.equal(proposalDetails({ id: 'c', input: scratch }).target, 'Scratch')
})

test('the review button accounts for independent questions and preferences while T3 feedback applies to skips only', () => {
  const changes = [{ id: 'preference', input: { action: 'save' as const, text: 'Keep responses short.' } }]
  const questions = [{ id: 'prompt', text: 'Which day?', options: [], allowText: true }]
  const excerpts = [{ id: 'excerpt', input: excerpt, ambiguous: false }]
  assert.equal(reviewSummary({ proposals, excerpts, changes, questions }), '2 T3 actions · 1 Hub excerpt · 1 preference · 1 question')
  assert.equal(reviewSummary({ proposals: [], excerpts: [], changes: [], questions: [] }), '')
  assert.deepEqual(decisionsFor(proposals, new Set(['b']), 'Please narrow the scope.'), [
    { interactionId: 'a', optionId: 'deny', text: 'Please narrow the scope.' },
    { interactionId: 'b', optionId: 'approve' },
  ])
  assert.equal(decisionsFor(proposals, new Set(['preference']), ''), undefined)
  assert.notEqual(draftKey(proposals), draftKey([proposals[0], {
    id: 'b', input: { ...followUp, args: { ...followUp.args, threadId: 'changed' } },
  }]))
})

test('one excerpt identifies source, area, date, exact size, clipping and model without a candidate handle', () => {
  const details = excerptDetails({ id: 'excerpt', input: excerpt, ambiguous: false })
  assert.equal(details.source, 'IMAP Inbox')
  assert.equal(details.area, 'Research')
  assert.match(details.date, /2026/)
  const nextSecond = excerptDetails({ id: 'other', input: { ...excerpt, at: '2026-03-16T12:15:01Z' }, ambiguous: false })
  assert.notEqual(details.date, nextSecond.date)
  assert.equal(details.size, '1 message · 1600 characters · Clipped')
  assert.equal(details.model, 'OpenAI · gpt-6.3-astra')
  assert.ok(!JSON.stringify(details).includes(excerpt.candidate))
  const alternate = excerptDetails({ id: 'other', ambiguous: false, input: {
    ...excerpt, source: 'WhatsApp', area: 'work', messageCount: 2, characterCount: 90, clipped: false,
    provider: 'anthropic', model: 'claude-opus-5-6',
  } })
  assert.equal(alternate.source, 'WhatsApp')
  assert.equal(alternate.area, 'Work')
  assert.equal(alternate.size, '2 messages · 90 characters · Full text')
  assert.equal(alternate.model, 'Anthropic · claude-opus-5-6')
})

test('timestamps distinguish previous dates and omit unavailable metadata', () => {
  const current = new Date(2026, 6, 18, 11, 45)
  const older = new Date(2025, 6, 18, 10, 4)
  assert.equal(messageTime(), '')
  assert.equal(messageTime('invalid', current), '')
  assert.equal(messageTime(current.toISOString(), current), current.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }))
  assert.match(messageTime(older.toISOString(), current), / · /)
})
