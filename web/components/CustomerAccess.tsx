import { useEffect, useState, type FormEvent } from 'react'
import { getCustomerCopy, type CustomerUiLanguage } from '../customer-i18n.ts'

export function CustomerAccess({
  language,
  onChangeLanguage,
  checking,
  bootstrapError,
  notice,
  error,
  submitting,
  onRetryBootstrap,
  onSubmitCode,
  onNavigateHome,
}: {
  language: CustomerUiLanguage
  onChangeLanguage: (lang: CustomerUiLanguage) => void
  checking: boolean
  bootstrapError: string
  notice: string
  error: string
  submitting: boolean
  onRetryBootstrap: () => void
  onSubmitCode: (code: string) => void
  onNavigateHome: () => void
}) {
  const copy = getCustomerCopy(language)
  const [code, setCode] = useState('')
  const [reveal, setReveal] = useState(false)

  useEffect(() => {
    const clearCode = () => {
      setCode('')
      setReveal(false)
    }
    window.addEventListener('pageshow', clearCode)
    return () => {
      window.removeEventListener('pageshow', clearCode)
      setCode('')
    }
  }, [])

  function handleSubmit(event: FormEvent) {
    event.preventDefault()
    if (submitting) return
    const trimmed = code.trim()
    if (!trimmed) return
    // Clear the protected input immediately when initiating the exchange request.
    setCode('')
    setReveal(false)
    onSubmitCode(trimmed)
  }

  return (
    <div className="customer-shell" lang={copy.htmlLang}>
      <header className="customer-access-header">
        <div className="customer-access-header-inner">
          <div className="brand-lockup">
            <span className="brand-mark" aria-hidden="true">D</span>
            <a
              href="/"
              className="brand-title"
              onClick={e => { e.preventDefault(); onNavigateHome() }}
            >
              {copy.brandName}
            </a>
            <span className="brand-divider">{copy.supportSubtitle}</span>
          </div>
          <div className="customer-access-controls">
            <label className="customer-lang-select">
              <span className="sr-only">{copy.languageLabel}</span>
              <select
                value={language}
                aria-label={copy.languageLabel}
                onChange={e => onChangeLanguage(e.target.value as CustomerUiLanguage)}
              >
                <option value="en">English</option>
                <option value="hinglish">Hinglish</option>
                <option value="hi">हिन्दी</option>
                <option value="ta">தமிழ்</option>
              </select>
            </label>
            <a
              href="/"
              className="btn btn-secondary btn-sm"
              onClick={e => { e.preventDefault(); onNavigateHome() }}
            >
              {copy.backHome}
            </a>
          </div>
        </div>
      </header>

      <main className="customer-access-main">
        <section className="customer-access-card" aria-labelledby="customer-access-heading">
          <div className="customer-access-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
              <rect x="4" y="11" width="16" height="9" rx="2" />
              <path d="M8 11V7a4 4 0 0 1 8 0v4" />
            </svg>
          </div>
          <p className="eyebrow">{copy.accessEyebrow}</p>
          <h1 id="customer-access-heading">{copy.accessTitle}</h1>
          <p className="customer-access-intro">{copy.accessIntro}</p>

          {notice && (
            <div className="banner banner-warning customer-banner" role="status">
              {notice}
            </div>
          )}

          {checking ? (
            <div className="customer-checking" role="status" aria-live="polite">
              <span className="customer-spinner" aria-hidden="true" />
              <span>{copy.checkingSession}</span>
            </div>
          ) : (
            <>
              {bootstrapError && (
                <div className="banner banner-warning customer-banner" role="alert">
                  <span>{bootstrapError}</span>
                  <button type="button" className="btn btn-secondary btn-xs" onClick={onRetryBootstrap}>
                    {copy.bootstrapRetry}
                  </button>
                </div>
              )}

              <form className="customer-access-form" onSubmit={handleSubmit} autoComplete="off" noValidate>
                <div className="field">
                  <label htmlFor="customer-access-code">{copy.codeLabel}</label>
                  <div className="customer-code-row">
                    <input
                      id="customer-access-code"
                      name="access_code"
                      type={reveal ? 'text' : 'password'}
                      autoComplete="off"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      placeholder={copy.codePlaceholder}
                      aria-describedby="customer-access-code-hint"
                      aria-invalid={error ? 'true' : undefined}
                      value={code}
                      disabled={submitting}
                      onChange={e => setCode(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm customer-reveal-btn"
                      aria-pressed={reveal}
                      disabled={submitting}
                      onClick={() => setReveal(curr => !curr)}
                    >
                      {reveal ? copy.hideCode : copy.showCode}
                    </button>
                  </div>
                  <p id="customer-access-code-hint" className="muted-note">{copy.codeHint}</p>
                </div>

                {error && (
                  <div className="banner banner-danger customer-banner" role="alert">
                    {error}
                  </div>
                )}

                <button
                  type="submit"
                  className="btn btn-primary btn-block customer-touch-btn"
                  disabled={submitting || !code.trim()}
                  aria-busy={submitting}
                >
                  {submitting ? copy.submittingCode : copy.submitCode}
                </button>
              </form>
            </>
          )}

          <p className="customer-privacy-note">{copy.privacyNote}</p>
        </section>
      </main>
    </div>
  )
}
