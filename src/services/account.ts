export type Account = { username: string; nonce: string }
let account: Account | undefined
export const currentUser = () => account?.username ?? ''

export const call = async (endpoint: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers)
  headers.set('X-Chat-Client', '1')
  if (account) {
    headers.set('X-Chat-Session', account.nonce)
  }
  const response = await fetch('/api/' + endpoint, {
    ...init,
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers,
  })
  if (account && response.status === 401) {
    window.location.reload()
  }
  return response
}

export const json = (body: unknown, method = 'POST'): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

const changed = () => {
  try {
    localStorage.setItem('chat-demo:account-change', String(Date.now()))
  } catch {
    // The server also rejects a stale tab's session nonce.
  }
}

export async function login(username?: string, password?: string) {
  const response =
    username === undefined ? await call('me') : await call('login', json({ username, password }))
  if (response.ok) {
    account = (await response.json()) as Account
    if (username !== undefined) {
      changed()
    }
  }
  return response.status
}

export async function signOut(passwords?: { current: string; password: string }) {
  const response = passwords
    ? await call('password', json(passwords))
    : await call('logout', { method: 'POST' })
  if (!response.ok) {
    throw new Error('Account update failed')
  }
  changed()
  window.location.reload()
}

export function observeAccount() {
  const storage = (event: StorageEvent) => {
    if (event.key === 'chat-demo:account-change') {
      window.location.reload()
    }
  }
  const show = (event: PageTransitionEvent) => {
    if (event.persisted) {
      window.location.reload()
    }
  }
  const verify = async () => {
    if (!account || document.hidden) {
      return
    }
    try {
      const response = await call('me')
      if (response.ok && ((await response.json()) as Account).nonce !== account.nonce) {
        window.location.reload()
      }
    } catch {
      // Offline. The next request must still authenticate.
    }
  }
  window.addEventListener('storage', storage)
  window.addEventListener('pageshow', show)
  document.addEventListener('visibilitychange', verify)
  const timer = window.setInterval(verify, 60000)
  return () => {
    clearInterval(timer)
    window.removeEventListener('storage', storage)
    window.removeEventListener('pageshow', show)
    document.removeEventListener('visibilitychange', verify)
  }
}
