import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { useTranslate, type TranslationKey } from '../i18n/index.js'
import { currentUser, login, observeAccount, signOut } from '../services/account.js'
import { Button } from '../components/base/Button.js'
import styles from './Login.module.css'

export function Login({ children }: { children: ReactNode }) {
  const t = useTranslate()
  const [state, setState] = useState<'checking' | 'login' | 'busy' | 'ready'>('checking')
  const [error, setError] = useState<TranslationKey>()
  useEffect(() => {
    const stop = observeAccount()
    void login().then(
      (status) => {
        if (status !== 200 && status !== 401) {
          setError('commonNetworkErrorToast')
        }
        setState(status === 200 ? 'ready' : 'login')
      },
      () => {
        setState('login')
        setError('commonNetworkErrorToast')
      }
    )
    return stop
  }, [])
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (state !== 'login') {
      return
    }
    const form = new FormData(event.currentTarget)
    setState('busy')
    setError(undefined)
    try {
      const status = await login(String(form.get('username')), String(form.get('password')))
      if (status === 200) {
        setState('ready')
        return
      }
      setError(
        status === 429
          ? 'replyRateLimited'
          : status >= 500
            ? 'commonNetworkErrorToast'
            : 'loginFailed'
      )
    } catch {
      setError('commonNetworkErrorToast')
    }
    setState('login')
  }
  if (state === 'ready') {
    return children
  }
  return (
    <main className={styles.screen}>
      {state === 'checking' ? (
        <div role="status">{t('sessionLoading')}</div>
      ) : (
        <form className={styles.card} onSubmit={submit}>
          <svg className={styles.logo} viewBox="0 0 56 56" fill="none" aria-hidden="true">
            <rect width="56" height="56" rx="17" fill="currentColor" />
            <path
              d="M36 39h4.5l5 3.5V32c0-4-2.9-7.7-6.9-8.6"
              stroke="white"
              opacity=".65"
              strokeWidth="3"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              fill="white"
              d="M12 25c0-7 5-12 12-12h4c6.8 0 12 4.8 12 11.5S34.8 36 28 36h-7.8L12 41V25Z"
            />
            <circle cx="21" cy="24.5" r="1.8" fill="currentColor" />
            <circle cx="26.5" cy="24.5" r="1.8" fill="currentColor" />
            <circle cx="32" cy="24.5" r="1.8" fill="currentColor" />
          </svg>
          <h1>{t('signInTitle')}</h1>
          <p>{t('loginTip')}</p>
          <label>
            {t('username')}
            <input
              autoComplete="username"
              name="username"
              autoCapitalize="none"
              spellCheck={false}
              required
              maxLength={40}
            />
          </label>
          <label>
            {t('password')}
            <input
              autoComplete="current-password"
              name="password"
              type="password"
              required
              maxLength={256}
            />
          </label>
          {error && (
            <div className={styles.error} role="alert">
              {t(error)}
            </div>
          )}
          <Button block type="submit" disabled={state === 'busy'}>
            {t('login')}
            {state === 'busy' ? '…' : ''}
          </Button>
          <small>{t('loginPrivacy')}</small>
        </form>
      )}
    </main>
  )
}

export function AccountSettings() {
  const t = useTranslate()
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  async function update(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault()
    if (busy) {
      return
    }
    const form = event && new FormData(event.currentTarget)
    setBusy(true)
    setFailed(false)
    try {
      await signOut(
        form
          ? { current: String(form.get('current')), password: String(form.get('password')) }
          : undefined
      )
    } catch {
      setFailed(true)
      setBusy(false)
    }
  }
  return (
    <div className={styles.account}>
      <div className={styles.row}>
        <strong>{currentUser()}</strong>
        <Button
          size="s"
          variant="outlined"
          disabled={busy}
          onClick={() => {
            setEditing(!editing)
            setFailed(false)
          }}
        >
          {t(editing ? 'cancel' : 'changePassword')}
        </Button>
        <Button size="s" variant="outlined" disabled={busy} onClick={() => void update()}>
          {t('signOut')}
        </Button>
      </div>
      {editing && (
        <form onSubmit={update}>
          <input autoComplete="username" hidden readOnly value={currentUser()} />
          <label>
            {t('currentPassword')}
            <input
              name="current"
              type="password"
              autoComplete="current-password"
              maxLength={256}
              required
            />
          </label>
          <label>
            {t('newPassword')}
            <input
              name="password"
              type="password"
              autoComplete="new-password"
              required
              minLength={12}
              maxLength={256}
            />
          </label>
          <div className={styles.row}>
            <span>{t('passwordTip')}</span>
            <Button size="s" type="submit" disabled={busy}>
              {t('confirm')}
            </Button>
          </div>
        </form>
      )}
      {failed && (
        <div role="alert" className={styles.error}>
          {t('accountFailed')}
        </div>
      )}
    </div>
  )
}
