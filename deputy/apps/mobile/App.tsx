import * as SecureStore from 'expo-secure-store'
import { StatusBar } from 'expo-status-bar'
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { ActivityIndicator, Alert, AppState, StyleSheet, View } from 'react-native'
import { SafeAreaProvider } from 'react-native-safe-area-context'
import { Chat } from './src/chat'
import { SignIn } from './src/SignIn'
import { origin, restorePhone, revoke, type Phone } from './src/phone'
import { ChatScreen } from './src/ui/ChatScreen'
import { useColors } from './src/ui/theme'

const storageKey = 'dev.deputy.chat.phone.v1'

function Conversation({ phone, unlink }: { phone: Phone; unlink: (revoked: boolean) => void }) {
  const chat = useMemo(() => new Chat(phone, () => unlink(true)), [phone, unlink])
  const state = useSyncExternalStore(chat.subscribe, chat.snapshot)
  const [active, setActive] = useState(AppState.currentState === 'active')
  const colors = useColors()

  useEffect(() => {
    const change = (visible: boolean) => {
      setActive(visible)
      if (visible) void chat.connect()
      else chat.disconnect()
    }
    change(AppState.currentState === 'active')
    const listener = AppState.addEventListener('change', (next) => change(next === 'active'))
    return () => { listener.remove(); chat.disconnect() }
  }, [chat])

  const signOut = () => Alert.alert('Sign out of Deputy?', 'Your chat stays saved. Your browser stays signed in.', [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Sign out', style: 'destructive', onPress: () => { chat.disconnect(); unlink(false) } },
  ])
  return (
    <>
      <ChatScreen {...state} onSend={chat.send} onDecide={chat.decide}
        onReconnect={chat.connect} onSignOut={signOut} />
      {!active && <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.background }]} />}
    </>
  )
}

function Device() {
  const [phone, setPhone] = useState<Phone | null>()
  const [notice, setNotice] = useState<string>()
  const colors = useColors()

  useEffect(() => {
    let live = true
    async function restore() {
      try {
        const saved = await SecureStore.getItemAsync(storageKey)
        const stored = saved ? restorePhone(JSON.parse(saved)) : undefined
        if (saved && !stored) await SecureStore.deleteItemAsync(storageKey)
        if (live) setPhone(stored ?? null)
      } catch {
        if (live) {
          setNotice('Couldn’t open secure storage. Unlock your phone and try again.')
          setPhone(null)
        }
      }
    }
    void restore()
    return () => { live = false }
  }, [])

  const save = async (value: Phone) => {
    try {
      await SecureStore.setItemAsync(storageKey, JSON.stringify({ ...value, origin }), {
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      })
    } catch {
      await revoke(value)
      throw new Error()
    }
    setNotice(undefined)
    setPhone(value)
  }

  const unlink = useCallback(async (revoked: boolean) => {
    if (!phone) return
    setPhone(undefined)
    const request = revoked ? true : revoke(phone)
    try {
      await SecureStore.deleteItemAsync(storageKey)
    } catch {
      // Even if device storage is locked, still attempt server revocation.
      if (!await request) {
        setNotice('Couldn’t finish signing out. Revoke this session in your dashboard.')
        setPhone(null)
        return
      }
    }
    setNotice(!await request ? 'Signed out here. Revoke the session in your dashboard when online.'
      : revoked ? 'Your session expired. Please sign in again.' : undefined)
    setPhone(null)
  }, [phone])

  if (phone === undefined) return (
    <ActivityIndicator style={{ flex: 1, backgroundColor: colors.background }} color={colors.ink} />
  )
  return phone ? <Conversation phone={phone} unlink={unlink} /> : <SignIn notice={notice} save={save} />
}

export default function App() {
  return <SafeAreaProvider><StatusBar style="auto" /><Device /></SafeAreaProvider>
}
