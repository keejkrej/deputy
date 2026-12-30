import type { PropsWithChildren } from 'react'
import { KeyboardAvoidingView } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { shared, useColors } from './theme'

// Edge-to-edge Android windows can keep their full height even when the
// manifest requests adjustResize. Keep controls above the actual IME bounds.
export function KeyboardScreen({ children }: PropsWithChildren) {
  const colors = useColors()
  return (
    <KeyboardAvoidingView behavior="padding" style={[shared.screen, { backgroundColor: colors.background }]}>
      <SafeAreaView style={shared.screen}>{children}</SafeAreaView>
    </KeyboardAvoidingView>
  )
}
