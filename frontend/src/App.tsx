import { useEffect, useState } from 'react'
import { api, type Reveal, type SessionState } from './api'
import { Home } from './Home'
import { Problem } from './parts'
import { RevealPage } from './RevealPage'
import { SessionPage } from './SessionPage'

interface Route {
  sessionId: string | null
  cut: boolean
}

function readRoute(): Route {
  const match = /^#\/session\/([\w-]+)(?:\?(.*))?$/.exec(location.hash)
  if (!match) return { sessionId: null, cut: false }
  const params = new URLSearchParams(match[2] ?? '')
  return { sessionId: match[1], cut: params.get('cut') === '1' }
}

export function App() {
  const [route, setRoute] = useState<Route>(readRoute)
  useEffect(() => {
    const onHash = () => {
      setRoute(readRoute())
      window.scrollTo(0, 0)
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])
  return route.sessionId ? (
    <SessionLoader key={route.sessionId} id={route.sessionId} initialCutMode={route.cut} />
  ) : (
    <Home />
  )
}

function SessionLoader({ id, initialCutMode }: { id: string; initialCutMode: boolean }) {
  const [session, setSession] = useState<SessionState>()
  const [endedReveal, setEndedReveal] = useState<Reveal>()
  const [justEnded, setJustEnded] = useState(false)
  const [problem, setProblem] = useState('')

  useEffect(() => {
    let cancelled = false
    api.session(id).then(
      (data) => {
        if (!cancelled) setSession(data)
      },
      (error: Error) => {
        if (!cancelled) setProblem(error.message)
      },
    )
    return () => {
      cancelled = true
    }
  }, [id])

  if (problem) {
    return (
      <main className="alone">
        <Problem message={problem} />
        <a className="button" href="#/">
          Back to Home
        </a>
      </main>
    )
  }

  if (!session) return <main className="alone" aria-busy="true" />

  if (session.ended) {
    return <RevealPage sessionId={id} initialReveal={endedReveal} justEnded={justEnded} />
  }

  return (
    <SessionPage
      initial={session}
      initialCutMode={initialCutMode}
      onEnd={(reveal) => {
        setJustEnded(true)
        setEndedReveal(reveal)
        setSession((prev) => (prev ? { ...prev, ended: true } : prev))
      }}
    />
  )
}
