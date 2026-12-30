import { ArrowDown, ArrowUp, LogOut, RefreshCw } from 'lucide-react-native'
import { useRef, useState } from 'react'
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import { KeyboardScreen } from './KeyboardScreen'
import type { ChatLine, ChatScreenProps } from '../contract'
import { Review } from './Review'
import { messageTime, reviewSummary } from './presentation'
import { shared, useColors } from './theme'

function Message({ line }: { line: ChatLine }) {
  const colors = useColors()
  const mine = line.role === 'user'
  const status = line.role === 'status'
  const time = messageTime(line.createdAt)
  return (
    <View style={[styles.message, mine && styles.mine]}>
      <View style={mine && [styles.bubble, { backgroundColor: colors.ink }]}>
        <Text selectable textBreakStrategy="simple" style={[
          status ? shared.small : shared.body, { color: mine ? colors.inverse : status ? colors.secondary : colors.ink },
        ]}>{line.text}</Text>
      </View>
      {!!time && <Text style={[styles.time, { color: colors.secondary }]}>{time}</Text>}
    </View>
  )
}

function History({ messages, ready }: Pick<ChatScreenProps, 'messages' | 'ready'>) {
  const colors = useColors()
  const list = useRef<FlatList<ChatLine>>(null)
  const pinned = useRef(true)
  const [away, setAway] = useState(false)
  const follow = () => {
    if (pinned.current) list.current?.scrollToEnd({ animated: false })
  }
  return (
    <View style={shared.screen}>
      <FlatList
        ref={list} data={messages} keyExtractor={(item) => item.id} renderItem={({ item }) => <Message line={item} />}
        contentContainerStyle={styles.history} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag"
        onContentSizeChange={follow} onLayout={follow} scrollEventThrottle={32}
        onScroll={({ nativeEvent: { contentOffset, contentSize, layoutMeasurement } }) => {
          const bottom = contentSize.height - contentOffset.y - layoutMeasurement.height < 72
          if (pinned.current !== bottom) {
            pinned.current = bottom
            setAway(!bottom)
          }
        }}
        ListEmptyComponent={ready ? (
          <View style={styles.empty}>
            <Text style={[shared.title, { color: colors.ink }]}>What should we work on?</Text>
            <Text style={[shared.small, styles.emptyHint, { color: colors.secondary }]}>
              I’ll ask before starting a T3 thread or sending a follow-up.
            </Text>
          </View>
        ) : undefined}
      />
      {away && (
        <Pressable accessibilityLabel="Jump to latest message" accessibilityRole="button"
          onPress={() => { pinned.current = true; setAway(false); follow() }}
          style={({ pressed }) => [shared.iconButton, styles.jump, { backgroundColor: colors.panel, borderColor: colors.line }, pressed && shared.pressed]}>
          <ArrowDown color={colors.ink} size={20} />
        </Pressable>
      )}
    </View>
  )
}

function Composer({ disabled, onSend }: { disabled: boolean; onSend: ChatScreenProps['onSend'] }) {
  const colors = useColors()
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const lock = useRef(false)
  const blocked = disabled || sending || !draft.trim()
  const send = async () => {
    if (blocked || lock.current) return
    lock.current = true
    setSending(true)
    try {
      if (await onSend(draft)) setDraft((current) => current === draft ? '' : current)
    } finally {
      lock.current = false
      setSending(false)
    }
  }
  return (
    <View style={[styles.composer, { backgroundColor: colors.panel, borderColor: colors.line }]}>
      <TextInput accessibilityLabel="Message Deputy" autoComplete="off" importantForAutofill="no"
        multiline submitBehavior="newline" placeholder="Message Deputy…" placeholderTextColor={colors.secondary}
        value={draft} onChangeText={setDraft} style={[shared.body, styles.input, { color: colors.ink }]} />
      <Pressable accessibilityLabel="Send message" accessibilityRole="button" accessibilityState={{ disabled: blocked }}
        disabled={blocked} onPress={() => void send()}
        style={({ pressed }) => [shared.iconButton, { backgroundColor: colors.ink }, blocked && shared.disabled, pressed && shared.pressed]}>
        {sending ? <ActivityIndicator color={colors.inverse} /> : <ArrowUp color={colors.inverse} size={22} />}
      </Pressable>
    </View>
  )
}

export function ChatScreen(props: ChatScreenProps) {
  const colors = useColors()
  const summary = reviewSummary(props)
  const busy = props.submitting || props.working || !props.ready
  const state = props.submitting ? 'Sending…' : !props.ready ? 'Connecting…' : props.working ? 'Working…' : ''
  return (
    <KeyboardScreen>
      <View style={shared.header}>
        <Text accessibilityRole="header" style={[shared.heading, styles.brand, { color: colors.ink }]}>deputy</Text>
        <View style={shared.screen} />
        {!!state && !props.error && <View style={shared.row}>
          <ActivityIndicator size="small" color={colors.secondary} />
          <Text accessibilityLiveRegion="polite" style={[shared.small, { color: colors.secondary }]}>{state}</Text>
        </View>}
        <Pressable accessibilityLabel="Sign out of Deputy" accessibilityRole="button" onPress={props.onSignOut}
          style={({ pressed }) => [shared.iconButton, pressed && shared.pressed]}>
          <LogOut size={20} color={colors.secondary} />
        </Pressable>
      </View>
      <History messages={props.messages} ready={props.ready} />
      <View style={styles.footer}>
        {!!props.error && (props.ready ? (
          <Text accessibilityLiveRegion="polite" style={[shared.small, { color: colors.danger }]}>{props.error}</Text>
        ) : <Pressable accessibilityRole="button" onPress={props.onReconnect}
          style={({ pressed }) => [shared.row, styles.retry, pressed && shared.pressed]}>
          <Text accessibilityLiveRegion="polite" style={[shared.small, shared.screen, { color: colors.danger }]}>{props.error}</Text>
          <RefreshCw size={16} color={colors.ink} />
          <Text style={[shared.small, { color: colors.ink }]}>Reconnect</Text>
        </Pressable>)}
        <Review {...props} summary={summary} />
        <Composer disabled={busy || !!summary} onSend={props.onSend} />
      </View>
    </KeyboardScreen>
  )
}

const styles = StyleSheet.create({
  brand: { fontSize: 23, letterSpacing: -0.9 },
  history: { flexGrow: 1, paddingHorizontal: 16, paddingTop: 16, paddingBottom: 8, gap: 18 },
  message: { alignSelf: 'flex-start', alignItems: 'flex-start', gap: 4, maxWidth: '98%' },
  mine: { alignSelf: 'flex-end', alignItems: 'flex-end', maxWidth: '89%' },
  bubble: { borderRadius: 19, borderBottomRightRadius: 5, paddingVertical: 9, paddingHorizontal: 14 },
  time: { fontSize: 12, marginHorizontal: 1 },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 8, paddingVertical: 22 },
  emptyHint: { maxWidth: 268, textAlign: 'center' },
  jump: { position: 'absolute', right: 16, bottom: 8, borderWidth: 1 },
  footer: { paddingHorizontal: 12, paddingVertical: 8, gap: 8 },
  retry: { minHeight: 48, paddingHorizontal: 6 },
  composer: { flexDirection: 'row', alignItems: 'flex-end', gap: 8, borderWidth: 1, borderRadius: 28, padding: 4 },
  input: { flex: 1, paddingVertical: 10, paddingHorizontal: 12, minHeight: 48, maxHeight: 132, textAlignVertical: 'center' },
})
