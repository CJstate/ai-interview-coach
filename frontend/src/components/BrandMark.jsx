import { useId } from 'react'

/**
 * Brand mark: a luminous voiceprint string with three harmonic bars on each side.
 * Echoes the "Resonant Chord" entry animation — the string speaks before the interviewer does.
 */
export default function BrandMark({ size = 32, className = '' }) {
  const uid = useId().replace(/:/g, '')
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      className={`shrink-0 ${className}`}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={`bg-${uid}`} x1="2" y1="2" x2="30" y2="30" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#2b4fb8" />
          <stop offset="0.55" stopColor="#1b2c62" />
          <stop offset="1" stopColor="#121c3d" />
        </linearGradient>
        <linearGradient id={`str-${uid}`} x1="4" y1="16" x2="28" y2="16" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#8bb8ff" />
          <stop offset="0.5" stopColor="#ffffff" />
          <stop offset="1" stopColor="#8bb8ff" />
        </linearGradient>
      </defs>
      <rect x="0.75" y="0.75" width="30.5" height="30.5" rx="8" fill={`url(#bg-${uid})`} />
      <rect x="0.75" y="0.75" width="30.5" height="30.5" rx="8" stroke="rgba(150,185,255,0.38)" strokeWidth="1.2" />
      <g stroke="#9cc4ff" strokeLinecap="round" strokeWidth="1.5" opacity="0.62">
        <path d="M7.5 13.2v5.6" />
        <path d="M24.5 13.2v5.6" />
        <path d="M11.2 10.6v10.8" opacity="0.85" />
        <path d="M20.8 10.6v10.8" opacity="0.85" />
      </g>
      <path
        d="M4.5 17.2C8.5 17.2 10.5 11.2 16 11.2C21.5 11.2 23.5 15.4 27.5 15.4"
        stroke={`url(#str-${uid})`}
        strokeWidth="2.3"
        strokeLinecap="round"
      />
      <circle cx="16" cy="11.2" r="1.6" fill="#ffffff" />
    </svg>
  )
}
