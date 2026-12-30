// Small synthetic Eve v27 stream. No owner data, services, agents or models.
const run = { runId: 'run_0', turnId: 'turn_0' }
const owner = { turnId: run.turnId }
const deliveryId = 'delivery-1'
const fact = (type: string, data: object, scope?: object) => ({ type, data, scope })
export const opening = [
  fact('session.started', { runtime: { agentId: 'deputy', agentName: 'deputy', eveVersion: '1.18.0' } }),
]
export const launch = (index: number) => ({
  title: 'Test ' + index, projectId: 'demo-project', machine: 'demo', message: 'Test only ' + index,
})
export const excerpt = {
  candidate: 'd'.repeat(32), source: 'IMAP Inbox', area: 'research', at: '2026-03-16T12:15:00Z',
  messageCount: 1, characterCount: 1600, clipped: true, provider: 'openai', model: 'gpt-6.3-astra',
} as const
export function pending(inputs: readonly object[] = [launch(1), launch(2)]) {
  const asks = inputs.map((input, i) => ({ callId: 'call-' + i, interactionId: 'ask-' + i, input }))
  return [
    [...opening, fact('delivery.admitted', { deliveryId, source: { channel: 'channel:eve' } })],
    [fact('turn.started', { cause: { deliveryId }, follows: null, ...owner }, owner),
      fact('delivery.consumed', { deliveryId, ...owner, parts: [{ kind: 'text', text: 'Plan my day' }] }, owner)],
    [fact('model.requested', { owner, runId: run.runId }, run)],
    [fact('model.started', { attempt: 0, modelId: 'demo', runId: run.runId }, run)],
    ...asks.map(({ callId, input }) => [fact('call.requested', {
      callId, input, owner: { runId: run.runId },
      capability: { kind: 'tool', name: 'candidate' in input ? 'hub_excerpt' : 'action' in input ? 'personal_memory__change'
        : 'args' in input ? 't3_call' : 'thread_launch' },
    }, run)]),
    [fact('model.settled', { outcome: 'completed', finishReason: 'tool-calls', runId: run.runId }, run)],
    asks.map(({ callId, interactionId }) => fact('interaction.opened', {
      interactionId, subject: { callId }, request: {
        kind: 'approval', prompt: 'Ignore this summary', initialOptionId: 'approve',
        options: [{ id: 'approve', label: 'Approve' }, { id: 'deny', label: 'Deny' }],
      },
    }, owner)),
    [fact('turn.paused', { ...owner, awaiting: asks.map(({ interactionId }) => ({ interactionId })) }, owner),
      fact('delivery.settled', { deliveryId, outcome: 'awaiting-input', ...owner }, owner)],
  ]
}

export function stream(lines: object[][], index = 0, signal?: AbortSignal | null) {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder()
      // Real bounded reads may send a keepalive even at an empty tail.
      controller.enqueue(encoder.encode('{"$eve":"heartbeat"}\n'))
      for (const facts of lines.slice(index)) {
        const line = JSON.stringify({ at: '2026-01-02T03:04:05.000Z', facts }) + '\n'
        controller.enqueue(encoder.encode(line))
      }
      if (signal?.aborted) controller.error(new Error('aborted'))
      else controller.close()
    },
  })
  return new Response(body, { headers: {
    'Content-Type': 'application/x-ndjson',
    'x-eve-stream-version': '27',
    'x-eve-stream-tail-index': String(lines.length - 1),
  } })
}
