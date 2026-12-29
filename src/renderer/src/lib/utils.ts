import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'
import { getLocale, t } from '@renderer/i18n'

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs))
}

const SIZE_KEYS = ['size.b', 'size.kb', 'size.mb', 'size.gb', 'size.tb'] as const

/** 1024-based size. The number follows the locale; the unit label comes from the catalog (fr "Mo", ru "МБ"). */
export function formatBytes(bytes: number, decimals = 1): string {
  const k = 1024
  const i =
    !Number.isFinite(bytes) || bytes < 1
      ? 0
      : Math.min(SIZE_KEYS.length - 1, Math.floor(Math.log(bytes) / Math.log(k)))
  const value = new Intl.NumberFormat(getLocale(), { maximumFractionDigits: decimals }).format(
    bytes / Math.pow(k, i)
  )
  return t(SIZE_KEYS[i], { value })
}

/** 짧은 시간. 1분까지는 초, 그 뒤는 분과 초로 적는다(단위는 로케일을 따른다). */
export function formatDuration(ms: number, locale: string = getLocale()): string {
  const unit = (value: number, name: 'minute' | 'second', digits = 0): string =>
    new Intl.NumberFormat(locale, {
      style: 'unit',
      unit: name,
      unitDisplay: 'narrow',
      minimumFractionDigits: digits,
      maximumFractionDigits: digits
    }).format(value)
  const seconds = Math.max(0, ms) / 1000
  if (seconds < 9.95) return unit(seconds, 'second', Number.isInteger(seconds) ? 0 : 1)
  const whole = Math.round(seconds)
  if (whole < 60) return unit(whole, 'second')
  return `${unit(Math.floor(whole / 60), 'minute')} ${unit(whole % 60, 'second')}`
}

export function formatDate(isoString: string): string {
  if (!isoString) return ''
  const date = new Date(isoString)
  return date.toLocaleString(getLocale())
}

/** Lower-cased extension including the leading dot, or '' when there is none. */
export function getFileExtension(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot >= 0 ? name.substring(dot).toLowerCase() : ''
}

/** A file/dir is "hidden" when its name starts with a dot (Unix/FTP convention). */
export function isHiddenName(name: string): boolean {
  return name.startsWith('.')
}
