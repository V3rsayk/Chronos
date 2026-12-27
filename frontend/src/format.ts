const money = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 0,
})
const cents = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })
const signedMoney = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  signDisplay: 'exceptZero',
  maximumFractionDigits: 0,
})
const signedCents = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  signDisplay: 'exceptZero',
})
const change = new Intl.NumberFormat('en-US', {
  style: 'percent',
  signDisplay: 'exceptZero',
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
})
const share = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 0 })

export const formatMoney = (value: number) => (Number.isFinite(value) ? money.format(value) : '—')
export const formatCents = (value: number) => (Number.isFinite(value) ? cents.format(value) : '—')
export const formatSignedMoney = (value: number) =>
  Number.isFinite(value) ? signedMoney.format(Math.abs(value) < 0.005 ? 0 : value) : '—'
export const formatSignedCents = (value: number) =>
  Number.isFinite(value) ? signedCents.format(Math.abs(value) < 0.005 ? 0 : value) : '—'
export const formatChange = (value: number) =>
  Number.isFinite(value) ? change.format(Math.abs(value) < 0.0005 ? 0 : value) : '—'
export const formatShare = (value: number) => (Number.isFinite(value) ? share.format(value) : '—')

export function formatPrice(value: number | null | undefined, decimals = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  const abs = Math.abs(value)
  const digits = abs > 0 && abs < 0.01 && decimals < 4 ? 4 : Math.max(0, Math.min(8, decimals))
  return value.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })
}

export function formatDuration(minutes: number): string {
  const safe = Math.max(0, Math.round(minutes))
  if (safe < 60) return `${safe}m`
  if (safe < 1440) {
    const h = Math.floor(safe / 60)
    const m = safe % 60
    return m > 0 ? `${h}h ${m}m` : `${h}h`
  }
  const d = Math.floor(safe / 1440)
  const h = Math.floor((safe % 1440) / 60)
  return h > 0 ? `${d}d ${h}h` : `${d}d`
}
