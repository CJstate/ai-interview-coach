import { useCallback, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import InterviewEntry from './InterviewEntry'
import InterviewSession from './InterviewSession'
import { peekEntrySnapshot, clearEntrySnapshot } from '../../utils/entrySnapshot'

/**
 * First entry into an interview plays the "Resonant Chord" transition and mounts
 * InterviewSession only when the string parts (`onRevealStart`), so camera, TTS
 * and the answer timer start at the exact moment the room appears — never behind
 * the curtain. The room unclips along the chord's live curve (`roomRef`).
 */
export default function InterviewGate() {
  const { sessionId } = useParams()
  const navigate = useNavigate()
  const storageKey = `interview-entered:${sessionId || 'unknown'}`
  const [entered, setEntered] = useState(() => {
    try {
      return sessionStorage.getItem(storageKey) === '1'
    } catch {
      return false
    }
  })
  const [revealing, setRevealing] = useState(false)
  const roomRef = useRef(null)
  const snapshot = peekEntrySnapshot(sessionId)

  const handleRevealStart = useCallback(() => {
    setRevealing(true)
  }, [])

  const handleComplete = useCallback(() => {
    clearEntrySnapshot(sessionId)
    try {
      sessionStorage.setItem(storageKey, '1')
    } catch {
      // Private mode: replay the transition on reload, never block entry.
    }
    setEntered(true)
  }, [storageKey, sessionId])

  return (
    <div className="relative h-[100dvh] w-full overflow-hidden bg-[rgb(var(--c-bg-primary))]">
      {(entered || revealing) && (
        <div
          ref={roomRef}
          className="h-full w-full"
          style={entered ? undefined : { clipPath: 'inset(49.95% 0% 49.95% 0%)' }}
        >
          <InterviewSession />
        </div>
      )}
      {!entered && (
        <InterviewEntry
          snapshot={snapshot}
          roomRef={roomRef}
          onRevealStart={handleRevealStart}
          onCancel={() => navigate('/')}
          onComplete={handleComplete}
        />
      )}
    </div>
  )
}
