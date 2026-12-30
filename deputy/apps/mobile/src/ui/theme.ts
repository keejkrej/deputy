import { StyleSheet, useColorScheme } from 'react-native'

const light = {
  background: '#f5f5f5', panel: '#ffffff', inset: '#f0f0f0', line: '#d9d9d9', ink: '#171717',
  secondary: '#606060', inverse: '#ffffff', warning: '#92400e', danger: '#b21d2c',
}
const dark = {
  background: '#111111', panel: '#1b1b1b', inset: '#292929', line: '#383838', ink: '#efefef',
  secondary: '#b5b5b5', inverse: '#141414', warning: '#ffce80', danger: '#ff989e',
}

export function useColors() {
  return useColorScheme() === 'dark' ? dark : light
}

export const shared = StyleSheet.create({
  screen: { flex: 1 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, justifyContent: 'flex-end' },
  header: { flexDirection: 'row', alignItems: 'center', minHeight: 56, paddingLeft: 18, paddingRight: 6, gap: 10 },
  heading: { fontSize: 20, fontWeight: '600', letterSpacing: -0.5, flexShrink: 1 },
  title: { fontSize: 16, fontWeight: '600', lineHeight: 22 },
  body: { fontSize: 16, lineHeight: 24 },
  small: { fontSize: 14, lineHeight: 20 },
  iconButton: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center', borderRadius: 24 },
  pressed: { opacity: 0.6 },
  disabled: { opacity: 0.42 },
})
