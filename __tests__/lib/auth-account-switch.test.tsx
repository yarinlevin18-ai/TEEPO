/**
 * Switching accounts in another tab while this tab waits for a Google token.
 * The answer is for the previous user, so it must not be stored for the next.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'

const auth = vi.hoisted(() => ({
  session: null as any,
  emit: (_event: string, _session: any) => {},
  refresh: (_args: unknown): Promise<any> => Promise.resolve({ ok: false }),
}))

vi.mock('@/lib/supabase', () => ({
  supabase: {
    auth: {
      getSession: async () => ({ data: { session: auth.session } }),
      refreshSession: async () => ({ data: null, error: new Error('none') }),
      onAuthStateChange: (cb: (event: string, session: any) => void) => {
        auth.emit = (event, session) => { auth.session = session; cb(event, session) }
        cb('INITIAL_SESSION', auth.session)
        return { data: { subscription: { unsubscribe() {} } } }
      },
      signOut: async () => {},
    },
  },
}))
vi.mock('@/lib/auth-backend', () => ({
  refreshGoogleAccessToken: (args: unknown) => auth.refresh(args),
  storeGoogleRefreshToken: async () => true,
}))

import { AuthProvider, useAuth } from '@/lib/auth-context'

const TOKEN = 'smartdesk_google_token'
const EXPIRES = 'smartdesk_google_token_expires_at'
const sessionOf = (id: string) => ({ user: { id }, access_token: `jwt-${id}` })

describe('another tab switches accounts', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem(TOKEN, 'token-1')
    localStorage.setItem(EXPIRES, String(Date.now() + 50 * 60_000))
    auth.session = sessionOf('user1')
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 500 }))
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('drops a token that arrives late for the previous user', async () => {
    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider })
    await act(async () => {})
    expect(result.current.googleToken).toBe('token-1')

    let answer = (_: unknown) => {}
    auth.refresh = () => new Promise(resolve => { answer = resolve })
    let late: Promise<string | null> = Promise.resolve(null)
    await act(async () => { late = result.current.refreshGoogleToken() })

    await act(async () => {
      localStorage.setItem(TOKEN, 'token-2')
      auth.emit('SIGNED_IN', sessionOf('user2'))
    })
    await act(async () => {
      answer({ ok: true, accessToken: 'late-token-1', expiresIn: 3600 })
      expect(await late).toBeNull()
    })
    expect(result.current.googleToken).toBe('token-2')
    expect(localStorage.getItem(TOKEN)).toBe('token-2')

    // The next user's own refresh isn't handed the previous user's request.
    auth.refresh = async () => ({ ok: true, accessToken: 'fresh-token-2', expiresIn: 3600 })
    await act(async () => { expect(await result.current.refreshGoogleToken()).toBe('fresh-token-2') })
    expect(result.current.googleToken).toBe('fresh-token-2')
  })
})
