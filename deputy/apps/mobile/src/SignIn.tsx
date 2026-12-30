import { ArrowUpRight } from 'lucide-react-native'
import { useRef, useState } from 'react'
import { ActivityIndicator, Image, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import type { Phone } from './phone'
import { signIn } from './sign-in'
import { shared, useColors } from './ui/theme'

export function SignIn({ save, notice }: { save: (phone: Phone) => Promise<void>; notice?: string }) {
  const colors = useColors()
  const [error, setError] = useState(notice)
  const [busy, setBusy] = useState(false)
  const sending = useRef(false)
  const start = async () => {
    if (sending.current) return
    sending.current = true
    setBusy(true)
    setError(undefined)
    try {
      const session = await signIn()
      if (session) await save(session)
    } catch {
      setError('Couldn’t sign in. Check your connection and try again.')
    } finally {
      sending.current = false
      setBusy(false)
    }
  }
  return (
    <SafeAreaView style={[shared.screen, { backgroundColor: colors.background }]}>
      <ScrollView contentContainerStyle={styles.center}>
        <View style={styles.form}>
          <Image accessible={false} style={styles.logo} source={require('../icon.png')} />
          <Text accessibilityRole="header" style={[styles.title, { color: colors.ink }]}>deputy</Text>
          <Text style={[shared.body, styles.subtitle, { color: colors.secondary }]}>
            Continue the same chat you use on the web.
          </Text>
          <Pressable accessibilityRole="button" accessibilityLabel="Sign in with Railway"
            disabled={busy} onPress={start} style={({ pressed }) => [shared.row, styles.submit,
              { backgroundColor: colors.ink }, pressed && shared.pressed]}>
            {busy ? <ActivityIndicator color={colors.inverse} /> : <>
              <Text style={[shared.title, { color: colors.inverse }]}>Sign in with Railway</Text>
              <ArrowUpRight size={18} color={colors.inverse} />
            </>}
          </Pressable>
          {!!error && <Text accessibilityLiveRegion="polite" style={[shared.small, styles.error, { color: colors.danger }]}>
            {error}
          </Text>}
        </View>
      </ScrollView>
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  center: { flexGrow: 1, justifyContent: 'center', padding: 28 },
  form: { alignSelf: 'center', width: '100%', maxWidth: 384, alignItems: 'center' },
  logo: { width: 52, height: 52, borderRadius: 13, marginBottom: 16 },
  title: { fontSize: 33, fontWeight: '600', letterSpacing: -1.2 },
  subtitle: { textAlign: 'center', maxWidth: 270, marginVertical: 12 },
  submit: { minHeight: 54, width: '100%', marginTop: 16, borderRadius: 14, justifyContent: 'center' },
  error: { textAlign: 'center', marginTop: 16 },
})
