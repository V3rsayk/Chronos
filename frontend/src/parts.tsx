import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { prefersStillness } from './motion'

export function BrandIcon({ size = 24 }: { size?: number }) {
  const uid = useId()
  const bgId = `chronos-bg-${uid}`
  const clipId = `chronos-clip-${uid}`
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 128 128"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      className="brand-icon"
    >
      <defs>
        <linearGradient id={bgId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#0f3540" />
          <stop offset="100%" stopColor="#071e26" />
        </linearGradient>
        <clipPath id={clipId}>
          <rect x="4" y="4" width="120" height="120" rx="28" />
        </clipPath>
      </defs>
      <g clipPath={`url(#${clipId})`}>
        <rect x="4" y="4" width="120" height="120" fill={`url(#${bgId})`} />
        <rect x="78" y="4" width="46" height="120" fill="#041318" />
        <g stroke="#1b434e" strokeWidth="1" strokeOpacity="0.55">
          <line x1="78" y1="36" x2="124" y2="36" />
          <line x1="78" y1="64" x2="124" y2="64" />
          <line x1="78" y1="92" x2="124" y2="92" />
          <line x1="101" y1="4" x2="101" y2="124" />
        </g>
        <g opacity="0.22">
          <line x1="95" y1="32" x2="95" y2="70" stroke="#7b9ea5" strokeWidth="2.6" />
          <rect x="90" y="40" width="10" height="18" rx="2" fill="#7b9ea5" />
          <line x1="112" y1="24" x2="112" y2="56" stroke="#7b9ea5" strokeWidth="2.6" />
          <rect x="107" y="30" width="10" height="18" rx="2" fill="#7b9ea5" />
        </g>
        <line x1="28" y1="54" x2="28" y2="98" stroke="#e2805a" strokeWidth="3.2" strokeLinecap="round" />
        <rect x="21" y="64" width="14" height="22" rx="3" fill="#e2805a" />
        <line x1="48" y1="44" x2="48" y2="88" stroke="#36c79a" strokeWidth="3.2" strokeLinecap="round" />
        <rect x="41" y="52" width="14" height="24" rx="3" fill="#36c79a" />
        <line x1="66" y1="32" x2="66" y2="74" stroke="#36c79a" strokeWidth="3.2" strokeLinecap="round" />
        <rect x="59" y="39" width="14" height="22" rx="3" fill="#36c79a" />
        <line
          x1="78"
          y1="14"
          x2="78"
          y2="114"
          stroke="#f0be52"
          strokeWidth="4"
          strokeDasharray="6 5"
          strokeLinecap="round"
        />
        <circle cx="78" cy="64" r="14" fill="#f0be52" />
        <path d="M 74 57 L 86 64 L 74 71 Z" fill="#05181f" />
      </g>
      <rect x="5" y="5" width="118" height="118" rx="27" fill="none" stroke="#245764" strokeWidth="1.5" />
    </svg>
  )
}

export function Tween({
  value,
  format,
  duration = 380,
}: {
  value: number
  format: (value: number) => string
  duration?: number
}) {
  const element = useRef<HTMLSpanElement>(null)
  const shown = useRef(value)
  useLayoutEffect(() => {
    const from = shown.current
    const write = (next: number) => {
      shown.current = next
      if (element.current) element.current.textContent = format(next)
    }
    if (prefersStillness() || from === value || !Number.isFinite(from) || !Number.isFinite(value)) {
      write(value)
      return
    }
    const started = performance.now()
    let frame = requestAnimationFrame(function tick(time) {
      const progress = Math.min(1, Math.max(0, time - started) / duration)
      write(progress === 1 ? value : from + (value - from) * (1 - (1 - progress) ** 3))
      if (progress < 1) frame = requestAnimationFrame(tick)
    })
    return () => cancelAnimationFrame(frame)
  }, [value, format, duration])
  return <span ref={element} />
}

interface SegmentedProps<T> {
  label: string
  options: { value: T; text: string }[]
  value: T
  onChange: (value: T) => void
  compact?: boolean
}

export function Segmented<T extends string | number>({
  label,
  options,
  value,
  onChange,
  compact = false,
}: SegmentedProps<T>) {
  const groupId = useId()
  const index = Math.max(
    0,
    options.findIndex((option) => option.value === value),
  )
  return (
    <fieldset
      className={compact ? 'segmented segmented-compact' : 'segmented'}
      style={{ '--count': options.length, '--index': index }}
    >
      <legend className="hidden">{label}</legend>
      {options.map((option) => (
        <label key={String(option.value)}>
          <input
            type="radio"
            name={`${groupId}-${label}`}
            checked={option.value === value}
            onChange={() => onChange(option.value)}
          />
          <span>{option.text}</span>
        </label>
      ))}
    </fieldset>
  )
}

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
]
const monthsSinceZero = (date: Date) => date.getUTCFullYear() * 12 + date.getUTCMonth()

export function DateWheel({ date, spin }: { date: Date; spin: boolean }) {
  const goal = monthsSinceZero(date)
  const [position, setPosition] = useState(() => (spin ? monthsSinceZero(new Date()) : goal))
  useEffect(() => {
    if (!spin) return
    const from = monthsSinceZero(new Date())
    const started = performance.now()
    let frame = requestAnimationFrame(function tick(time) {
      const progress = Math.min(1, Math.max(0, time - started) / 2800)
      setPosition(goal + (from - goal) * (1 - progress) ** 3.2)
      if (progress < 1) frame = requestAnimationFrame(tick)
    })
    return () => cancelAnimationFrame(frame)
  }, [goal, spin])
  const whole = Math.floor(position)
  const turned = position - whole
  const year = Math.floor(whole / 12)
  return (
    <span className="wheel" role="img" aria-label={`${MONTHS[goal % 12]} ${Math.floor(goal / 12)}`}>
      <Window from={MONTHS[whole % 12]} to={MONTHS[(whole + 1) % 12]} turned={turned} fits={position === goal} />
      <Window from={String(year)} to={String(year + 1)} turned={whole % 12 === 11 ? turned : 0} fits />
    </span>
  )
}

const LONGEST_MONTH_WIDTH = '5.1em'

function Window({ from, to, turned, fits }: { from: string; to: string; turned: number; fits: boolean }) {
  const text = useRef<HTMLSpanElement>(null)
  const [width, setWidth] = useState(LONGEST_MONTH_WIDTH)
  useLayoutEffect(() => {
    if (!fits || !text.current) return
    const { width: pixels, fontSize } = getComputedStyle(text.current)
    setWidth(`${parseFloat(pixels) / parseFloat(fontSize) + 0.04}em`)
  }, [fits, from])
  return (
    <span className="wheel-window" style={{ width }}>
      <span ref={text} style={{ transform: `translateY(${-turned * 100}%)` }}>
        {from}
      </span>
      <span style={{ transform: `translateY(${(1 - turned) * 100}%)` }}>{to}</span>
    </span>
  )
}

export function Problem({ message }: { message: string }) {
  return (
    <p className="problem" role="alert">
      {message}
    </p>
  )
}
