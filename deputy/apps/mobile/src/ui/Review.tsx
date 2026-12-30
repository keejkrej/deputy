import { Check, ChevronRight, ListChecks, X } from 'lucide-react-native'
import { useEffect, useRef, useState } from 'react'
import { Keyboard, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { SafeAreaProvider } from 'react-native-safe-area-context'
import { KeyboardScreen } from './KeyboardScreen'
import {
  accessLabel, decisionsFor, draftKey, feedbackLimit, modelRoute, preferenceLabels,
  type Answer, type ChatScreenProps, type ExcerptRequest, type MemoryRequest, type Prompt, type T3Request,
} from '../contract'
import { excerptDetails, proposalDetails } from './presentation'
import { shared, useColors } from './theme'

type Decide = (answers: readonly Answer[]) => void

function Button({ title, onPress, disabled, primary, danger }: {
  title: string; onPress(): void; disabled: boolean; primary?: boolean; danger?: boolean
}) {
  const colors = useColors()
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled} onPress={onPress}
      style={({ pressed }) => [styles.button, {
        backgroundColor: primary ? colors.ink : colors.panel, borderColor: primary ? colors.ink : colors.line,
      }, pressed && shared.pressed, disabled && shared.disabled]}>
      <Text style={[shared.title, { color: danger ? colors.danger : primary ? colors.inverse : colors.ink }]}>{title}</Text>
    </Pressable>
  )
}

function Field({ label, value, warning }: { label: string; value: string; warning?: boolean }) {
  const colors = useColors()
  return (
    <View style={styles.field}>
      <Text style={[shared.small, styles.label, { color: colors.secondary }]}>{label}</Text>
      <Text selectable textBreakStrategy="simple" style={[shared.small, shared.screen, { color: warning ? colors.warning : colors.ink }]}>{value}</Text>
    </View>
  )
}

function Proposal({ request, checked, disabled, toggle }: {
  request: T3Request; checked: boolean; disabled: boolean; toggle(): void
}) {
  const colors = useColors()
  const details = proposalDetails(request)
  return (
    <View style={[styles.proposal, { borderColor: colors.line }]}>
      <Pressable accessibilityRole="checkbox" accessibilityState={{ checked, disabled }}
        accessibilityLabel={details.followUp ? details.title + ' · ' + details.target : details.title}
        disabled={disabled} onPress={toggle} style={({ pressed }) => [shared.row, styles.choice, pressed && shared.pressed]}>
        <View style={[styles.check, { backgroundColor: checked ? colors.ink : colors.panel, borderColor: checked ? colors.ink : colors.secondary }]}>
          {checked && <Check size={17} strokeWidth={2.75} color={colors.inverse} />}
        </View>
        <Text style={[shared.title, shared.screen, { color: colors.ink }]}>{details.title}</Text>
      </Pressable>
      <Field label="Host" value={details.host} />
      <Field label={details.followUp ? 'Target' : 'Project'} value={details.target} />
      {!!details.itemId && <Field label="Work item" value={details.itemId} />}
      {!!details.clientRequestId && <Field label="Request" value={details.clientRequestId} />}
      <Field label="Model" value={modelRoute(request.input)} />
      <Field label="Access" value={accessLabel(details.runtimeMode)} warning={details.runtimeMode !== 'approval-required'} />
      <Text selectable textBreakStrategy="simple" style={[shared.body, styles.brief, { color: colors.ink, backgroundColor: colors.inset }]}>
        {details.message}
      </Text>
    </View>
  )
}

function Excerpt({ request, disabled, decide }: {
  request: ExcerptRequest; disabled: boolean; decide: Decide
}) {
  const colors = useColors()
  const details = excerptDetails(request)
  return (
    <View style={[styles.card, styles.padded, { backgroundColor: colors.panel, borderColor: colors.line }]}>
      <Text accessibilityRole="header" style={[shared.title, { color: colors.ink }]}>Share one Hub excerpt?</Text>
      <Field label="Source" value={details.source} />
      <Field label="Area" value={details.area} />
      <Field label="Date" value={details.date} />
      <Field label="Size" value={details.size} />
      <Field label="Model" value={details.model} />
      {request.ambiguous ? <Text style={[shared.small, { color: colors.warning }]}>
        Multiple excerpts have these details. Skip them and ask Deputy for one specific exchange.
      </Text> : <Text style={[shared.small, { color: colors.secondary }]}>
        Deputy will send this excerpt to the model above. It stays in this chat and may be sent to models you choose later.
      </Text>}
      <View style={shared.wrap}>
        <Button title="Skip" disabled={disabled} onPress={() => decide([{ interactionId: request.id, optionId: 'deny' }])} />
        <Button title="Allow excerpt" primary disabled={disabled || request.ambiguous}
          onPress={() => decide([{ interactionId: request.id, optionId: 'approve' }])} />
      </View>
    </View>
  )
}

function Preference({ change: { id, input }, disabled, decide }: {
  change: MemoryRequest; disabled: boolean; decide: Decide
}) {
  const colors = useColors()
  const label = preferenceLabels[input.action]
  return (
    <View style={[styles.card, styles.padded, { backgroundColor: colors.panel, borderColor: colors.line }]}>
      <Text accessibilityRole="header" style={[shared.title, { color: colors.ink }]}>{label}</Text>
      {input.previous && <Field label="Current" value={input.previous} />}
      {input.previous ? <Field label="Proposed" value={input.text} /> :
        <Text selectable style={[shared.body, { color: colors.ink }]}>{input.text}</Text>}
      <Text style={[shared.small, { color: colors.secondary }]}>Saved only in Deputy. Earlier conversations stay in your chat history.</Text>
      <View style={shared.wrap}>
        <Button title="Skip" disabled={disabled} onPress={() => decide([{ interactionId: id, optionId: 'deny' }])} />
        <Button title={label} primary={input.action !== 'forget'} danger={input.action === 'forget'} disabled={disabled}
          onPress={() => decide([{ interactionId: id, optionId: 'approve' }])} />
      </View>
    </View>
  )
}

function Question({ prompt, reply, edit, disabled, decide }: {
  prompt: Prompt; reply: string; edit(text: string): void; disabled: boolean; decide: Decide
}) {
  const colors = useColors()
  return (
    <View style={[styles.card, styles.padded, { backgroundColor: colors.panel, borderColor: colors.line }]}>
      <Text selectable style={[shared.body, { color: colors.ink }]}>{prompt.text}</Text>
      <View style={shared.wrap}>
        {prompt.options.map((option) => (
          <Button key={option.id} title={option.label} disabled={disabled} danger={option.danger}
            onPress={() => decide([{ interactionId: prompt.id, optionId: option.id }])} />
        ))}
      </View>
      {prompt.allowText && <>
        <TextInput accessibilityLabel="Answer Deputy" autoComplete="off" importantForAutofill="no"
          multiline submitBehavior="newline" value={reply} onChangeText={edit} editable={!disabled}
          style={[shared.body, styles.input, { borderColor: colors.line, color: colors.ink }]} />
        <Button title="Send answer" primary disabled={disabled || !reply.trim()}
          onPress={() => decide([{ interactionId: prompt.id, text: reply.trim() }])} />
      </>}
    </View>
  )
}

const emptyDraft = (key: string) => ({ key, selected: new Set<string>(), feedback: '' })

// Keep drafts outside Modal. Android Back closes the review without sending
// anything. A changed target or brief invalidates the entire T3 selection.
export function Review(props: ChatScreenProps & { summary: string }) {
  const { proposals, excerpts, questions, changes, ready, submitting, onDecide, summary, error } = props
  const colors = useColors()
  const [visible, setVisible] = useState(false)
  const [sending, setSending] = useState(false)
  const lock = useRef(false)
  const key = draftKey(proposals)
  const [draft, setDraft] = useState(() => emptyDraft(key))
  const [replies, setReplies] = useState<Record<string, string>>({})
  const { selected, feedback } = draft.key === key ? draft : emptyDraft(key)
  // A disconnect or an optimistic answer can briefly hide open requests.
  // Only discard the draft once the authoritative, connected set changes.
  useEffect(() => {
    if (!ready || submitting) return
    setDraft((current) => current.key === key ? current : emptyDraft(key))
    if (!summary) {
      setVisible(false)
      setReplies({})
    }
  }, [key, ready, submitting, summary])
  if (!summary) return null
  const disabled = !ready || submitting || sending
  const approve = decisionsFor(proposals, selected, feedback)
  const skip = decisionsFor(proposals, new Set(), feedback)

  async function decide(answers: readonly Answer[]) {
    if (disabled || lock.current || !answers.length) return
    lock.current = true
    setSending(true)
    try {
      if (await onDecide(answers)) {
        Keyboard.dismiss()
        // A second tap must never land on a different excerpt after a
        // submitted card disappears. Reopen to review the next request.
        if (excerpts.length) setVisible(false)
      }
    } finally {
      lock.current = false
      setSending(false)
    }
  }

  return <>
    <Pressable accessibilityRole="button" accessibilityLabel={'Review ' + summary}
      onPress={() => { Keyboard.dismiss(); setVisible(true) }}
      style={({ pressed }) => [shared.row, styles.open, { backgroundColor: colors.ink }, pressed && shared.pressed]}>
      <ListChecks size={20} color={colors.inverse} />
      <Text accessibilityLiveRegion="polite" style={[shared.title, shared.screen, { color: colors.inverse }]}>Review {summary}</Text>
      <ChevronRight size={20} color={colors.inverse} />
    </Pressable>
    <Modal visible={visible} animationType="slide" onRequestClose={() => setVisible(false)}>
      <SafeAreaProvider>
        <KeyboardScreen>
          <View style={shared.header}>
            <Text accessibilityRole="header" style={[shared.heading, shared.screen, { color: colors.ink }]}>Review actions</Text>
            <Pressable accessibilityLabel="Close review" accessibilityRole="button" onPress={() => setVisible(false)}
              style={({ pressed }) => [shared.iconButton, pressed && shared.pressed]}>
              <X size={22} color={colors.ink} />
            </Pressable>
          </View>
          {(error || disabled) && <Text accessibilityLiveRegion="polite" style={[shared.small, styles.notice, { color: error ? colors.danger : colors.secondary }]}>
            {error || (!ready ? 'Waiting for Deputy to reconnect…' : 'Sending your decision…')}
          </Text>}
          <ScrollView keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" contentContainerStyle={styles.list}>
            {!!proposals.length && <View style={[styles.card, { backgroundColor: colors.panel, borderColor: colors.line }]}>
              <View style={[shared.row, styles.count]}>
                <Text accessibilityRole="header" style={[shared.title, shared.screen, { color: colors.ink }]}>T3 Code</Text>
                <Text accessibilityLiveRegion="polite" style={[shared.small, { color: colors.secondary }]}>
                  {selected.size} of {proposals.length} selected
                </Text>
              </View>
              {proposals.map((request) => <Proposal key={request.id} request={request} checked={selected.has(request.id)}
                disabled={disabled} toggle={() => {
                  const next = new Set(selected)
                  if (next.has(request.id)) next.delete(request.id)
                  else next.add(request.id)
                  setDraft({ key, selected: next, feedback })
                }} />)}
              <View style={[styles.padded, styles.footer, { borderColor: colors.line }]}>
                <Text style={[shared.small, { color: colors.secondary }]}>Approving sends the selected T3 actions and skips the other T3 actions.</Text>
                <TextInput accessibilityLabel="Feedback for skipped actions" autoComplete="off" importantForAutofill="no"
                  multiline submitBehavior="newline" placeholder="Feedback on skips (optional)" placeholderTextColor={colors.secondary}
                  value={feedback} editable={!disabled} maxLength={feedbackLimit}
                  onChangeText={(text) => setDraft({ key, selected, feedback: text })}
                  style={[shared.body, styles.input, { borderColor: colors.line, color: colors.ink }]} />
                {!!feedback && <Text style={[shared.small, { color: colors.secondary }]}>For skipped actions only · {feedback.length}/{feedbackLimit}</Text>}
                {(!approve || !skip) && <Text accessibilityRole="alert" style={[shared.small, { color: colors.danger }]}>
                  These actions are out of date or the response is too large. Shorten the feedback or reconnect.
                </Text>}
                <View style={shared.wrap}>
                  <Button title="Skip all" disabled={disabled || !skip} onPress={() => skip && void decide(skip)} />
                  <Button title={selected.size ? 'Approve ' + selected.size + (selected.size === 1 ? ' task' : ' tasks') : 'Approve selected'}
                    primary disabled={disabled || !selected.size || !approve}
                    onPress={() => approve && selected.size && void decide(approve)} />
                </View>
              </View>
            </View>}
            {excerpts.map((request) => <Excerpt key={request.id} request={request} disabled={disabled} decide={decide} />)}
            {changes.map((change) => <Preference key={change.id} change={change} disabled={disabled} decide={decide} />)}
            {questions.map((prompt) => <Question key={prompt.id} prompt={prompt} disabled={disabled} decide={decide}
              reply={replies[prompt.id] ?? ''} edit={(text) => setReplies((current) => ({ ...current, [prompt.id]: text }))} />)}
          </ScrollView>
        </KeyboardScreen>
      </SafeAreaProvider>
    </Modal>
  </>
}

const styles = StyleSheet.create({
  open: { borderRadius: 16, minHeight: 52, paddingHorizontal: 14, paddingVertical: 10, gap: 12 },
  list: { paddingHorizontal: 12, paddingVertical: 8, gap: 12 },
  notice: { paddingHorizontal: 18, paddingVertical: 6 },
  card: { borderWidth: 1, borderRadius: 16 },
  padded: { padding: 14, gap: 12 },
  count: { paddingHorizontal: 14, paddingVertical: 12 },
  proposal: { paddingHorizontal: 14, paddingBottom: 14, gap: 5, borderTopWidth: 1 },
  choice: { minHeight: 52, gap: 10, paddingVertical: 9 },
  check: { width: 22, height: 22, borderWidth: 1.5, borderRadius: 6, alignItems: 'center', justifyContent: 'center' },
  field: { flexDirection: 'row', gap: 10 },
  label: { width: 66 },
  brief: { marginTop: 6, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 9 },
  footer: { borderTopWidth: 1 },
  input: { borderWidth: 1, borderRadius: 10, minHeight: 48, maxHeight: 144, paddingHorizontal: 12, paddingVertical: 10 },
  button: { minHeight: 48, maxWidth: '100%', borderWidth: 1, borderRadius: 12, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12, paddingVertical: 10 },
})
