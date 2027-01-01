import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, errorText, type Asset } from '../api'

export interface Filters {
  device: string
  kind: string
}
export interface Day {
  day: string
  count: number
  /** Position of the day's first item in the whole timeline. */
  start: number
  monthStart: number
}

/** Day counts come first, which fixes the page height; months load as they scroll into view. */
export function useTimeline(filters: Filters, version: number) {
  const [days, setDays] = useState<Day[] | null>(null)
  const [error, setError] = useState('')
  const [months, setMonths] = useState<ReadonlyMap<string, Asset[]>>(new Map())
  const loading = useRef(new Set<string>())
  const generation = useRef(0)
  const query = new URLSearchParams(Object.entries(filters).filter(([, v]) => v)).toString()

  const loadMonth = useCallback(
    async (month: string, force = false) => {
      if (loading.current.has(month) && !force) return
      loading.current.add(month)
      const current = generation.current
      try {
        const assets = await api<Asset[]>(`/api/assets?month=${month}&${query}`)
        if (current === generation.current) setMonths((m) => new Map(m).set(month, assets))
      } catch {
        if (current === generation.current) setTimeout(() => loading.current.delete(month), 3000)
      }
    },
    [query],
  )

  useEffect(() => {
    const current = ++generation.current
    loading.current.clear()
    api<{ days: { day: string; count: number }[] }>(`/api/timeline?${query}`).then(
      (data) => {
        if (current !== generation.current) return
        let start = 0
        let monthStart = 0
        let month = ''
        setMonths(new Map())
        setDays(
          data.days.map(({ day, count }) => {
            if (day.slice(0, 7) !== month) {
              month = day.slice(0, 7)
              monthStart = start
            }
            const entry = { day, count, start, monthStart }
            start += count
            return entry
          }),
        )
        setError('')
      },
      (err) => current === generation.current && setError(errorText(err)),
    )
  }, [query, version])

  // Thumbnails are made in the background: look again while some are pending.
  useEffect(() => {
    const pending = [...months].filter(([, assets]) => assets.some((a) => a.thumb === 'pending')).map(([m]) => m)
    if (!pending.length) return
    const timer = setTimeout(() => pending.forEach((m) => void loadMonth(m, true)), 3000)
    return () => clearTimeout(timer)
  }, [months, loadMonth])

  const total = useMemo(() => days?.reduce((n, d) => n + d.count, 0) ?? 0, [days])
  const dayAt = useCallback(
    (index: number) => {
      let low = 0
      let high = (days?.length ?? 0) - 1
      while (low < high) {
        const mid = Math.ceil((low + high) / 2)
        if (days![mid]!.start <= index) low = mid
        else high = mid - 1
      }
      return days?.[low]
    },
    [days],
  )
  const assetAt = useCallback(
    (index: number): Asset | undefined => {
      const day = dayAt(index)
      return day && months.get(day.day.slice(0, 7))?.[index - day.monthStart]
    },
    [dayAt, months],
  )

  return { days, total, error, loadMonth, dayAt, assetAt }
}
