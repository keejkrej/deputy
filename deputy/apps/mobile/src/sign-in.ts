import { AuthRequest, CodeChallengeMethod, ResponseType } from 'expo-auth-session'
import { randomUUID } from 'expo-crypto'
import { openAuthSessionAsync } from 'expo-web-browser'
import { authorizationEndpoint, exchange, redirectUri } from './phone'

export async function signIn() {
  // A fresh verifier and state are kept only for this browser round trip.
  const state = randomUUID().replace(/-/g, '')
  const request = new AuthRequest({
    clientId: 'deputy-android', redirectUri, state,
    responseType: ResponseType.Code, usePKCE: true, codeChallengeMethod: CodeChallengeMethod.S256,
  })
  const url = await request.makeAuthUrlAsync({ authorizationEndpoint })
  const result = await openAuthSessionAsync(url, redirectUri)
  if (result.type === 'cancel' || result.type === 'dismiss') return
  if (result.type !== 'success' || !request.codeVerifier) throw new Error()
  return exchange(result.url, state, request.codeVerifier)
}
