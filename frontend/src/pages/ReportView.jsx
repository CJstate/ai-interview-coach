import { Navigate, useParams } from 'react-router-dom'

/**
 * Deep-link compatibility route (/report/:sessionId -> /results?session=:sessionId).
 */
export default function ReportView() {
  const { sessionId } = useParams()
  if (sessionId && /^\d+$/.test(sessionId)) {
    return <Navigate to={`/results?session=${sessionId}`} replace />
  }
  return <Navigate to="/history" replace />
}
