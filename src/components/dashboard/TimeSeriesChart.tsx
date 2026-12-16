// src/components/dashboard/TimeSeriesChart.tsx
import { useMemo } from 'react'
import {
  AreaChart, Area, XAxis, YAxis, CartesianGrid,
  Tooltip, ResponsiveContainer, Legend
} from 'recharts'
import { format, eachDayOfInterval, eachMonthOfInterval, parseISO, startOfMonth, endOfMonth, startOfYear, endOfYear, subDays, subYears } from 'date-fns'
import type { LeadRecord, AdSpend, ViewMode } from '../../types'
import { isPaidChannel, trafficGroup } from '../../lib/leadMetrics'

interface Props {
  leads: LeadRecord[]
  spends: AdSpend[]
  viewMode: ViewMode
  selectedDate: string
  startDate?: string
  endDate?: string
}

function safeDate(date: string) {
  try {
    const d = parseISO(date)
    if (!Number.isNaN(d.getTime())) return d
  } catch {}
  return new Date()
}

export default function TimeSeriesChart({ leads, spends, viewMode, selectedDate, startDate, endDate }: Props) {
  const data = useMemo(() => {
    const base = safeDate(selectedDate)
    const keyForDate = (date: string) => {
      if (viewMode === 'monthly') return date.slice(0, 7)
      if (viewMode === 'yearly') return date.slice(0, 4)
      return date
    }
    const leadTotals = new Map<string, { paidDb: number; organicDb: number; externalDb: number; unclassifiedDb: number }>()
    leads.forEach(lead => {
      const key = keyForDate(lead.date)
      const current = leadTotals.get(key) || { paidDb: 0, organicDb: 0, externalDb: 0, unclassifiedDb: 0 }
      const group = trafficGroup(lead)
      if (group === 'paid') current.paidDb += 1
      else if (group === 'organic') current.organicDb += 1
      else if (group === 'external') current.externalDb += 1
      else current.unclassifiedDb += 1
      leadTotals.set(key, current)
    })
    const spendTotals = new Map<string, number>()
    spends.forEach(spend => {
      if (!isPaidChannel(spend.channel)) return
      const key = keyForDate(spend.date)
      spendTotals.set(key, (spendTotals.get(key) || 0) + spend.amount)
    })
    const point = (key: string, label: string) => ({
      label,
      ...(leadTotals.get(key) || { paidDb: 0, organicDb: 0, externalDb: 0, unclassifiedDb: 0 }),
      spend: Math.round((spendTotals.get(key) || 0) / 10000),
    })

    if (viewMode === 'daily') {
      const days = eachDayOfInterval({ start: startOfMonth(base), end: endOfMonth(base) })
      return days.map(d => point(format(d, 'yyyy-MM-dd'), format(d, 'd일')))
    }

    if (viewMode === 'weekly' || viewMode === 'custom') {
      const days = eachDayOfInterval({
        start: safeDate(startDate || format(subDays(base, 6), 'yyyy-MM-dd')),
        end: safeDate(endDate || selectedDate),
      })
      return days.map(d => point(format(d, 'yyyy-MM-dd'), format(d, 'MM/dd')))
    }

    if (viewMode === 'monthly') {
      const months = eachMonthOfInterval({ start: startOfYear(base), end: endOfYear(base) })
      return months.map(m => point(format(m, 'yyyy-MM'), format(m, 'MM월')))
    }

    // yearly: 선택연 기준 최근 5년 추이
    const start = subYears(startOfYear(base), 4)
    const years: Date[] = []
    for (let y = start.getFullYear(); y <= base.getFullYear(); y++) years.push(new Date(y, 0, 1))
    return years.map(yDate => point(format(yDate, 'yyyy'), format(yDate, 'yyyy년')))
  }, [leads, spends, viewMode, selectedDate, startDate, endDate])

  return (
    <ResponsiveContainer width="100%" height={220}>
      <AreaChart data={data} margin={{ top: 4, right: 4, left: -10, bottom: 0 }}>
        <defs>
          <linearGradient id="dbGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="5%" stopColor="#3b82f6" stopOpacity={0.2} />
            <stop offset="95%" stopColor="#3b82f6" stopOpacity={0} />
          </linearGradient>
          <linearGradient id="externalGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="5%" stopColor="#64748b" stopOpacity={0.18} />
            <stop offset="95%" stopColor="#64748b" stopOpacity={0} />
          </linearGradient>
          <linearGradient id="spendGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="5%" stopColor="#8b5cf6" stopOpacity={0.15} />
            <stop offset="95%" stopColor="#8b5cf6" stopOpacity={0} />
          </linearGradient>
        </defs>
        <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
        <XAxis dataKey="label" tick={{ fontSize: 11, fill: '#94a3b8' }} axisLine={false} tickLine={false} />
        <YAxis tick={{ fontSize: 11, fill: '#94a3b8' }} axisLine={false} tickLine={false} allowDecimals={false} />
        <Tooltip
          contentStyle={{ fontSize: 12, borderRadius: 8, border: '1px solid #e2e8f0', boxShadow: '0 4px 12px rgba(0,0,0,0.08)' }}
          formatter={(val: number, name: string) => {
            if (name === 'paidDb') return [`${val}건`, '온라인광고 DB']
            if (name === 'organicDb') return [`${val}건`, '온라인 직접·자연유입']
            if (name === 'externalDb') return [`${val}건`, '외부유입 DB']
            if (name === 'unclassifiedDb') return [`${val}건`, '미분류 DB']
            return [`${val}만원`, '광고비']
          }}
        />
        <Legend
          iconType="circle" iconSize={7}
          formatter={(val) => val === 'paidDb' ? '온라인광고' : val === 'organicDb' ? '온라인 직접·자연' : val === 'externalDb' ? '외부·제휴' : val === 'unclassifiedDb' ? '미분류' : '광고비(만)'}
          wrapperStyle={{ fontSize: 11 }}
        />
        <Area isAnimationActive={false} type="monotone" dataKey="paidDb" stroke="#3b82f6" strokeWidth={2} fill="url(#dbGrad)" dot={false} />
        <Area isAnimationActive={false} type="monotone" dataKey="organicDb" stroke="#14b8a6" strokeWidth={2} fill="none" dot={false} />
        <Area isAnimationActive={false} type="monotone" dataKey="externalDb" stroke="#64748b" strokeWidth={2} fill="url(#externalGrad)" dot={false} />
        <Area isAnimationActive={false} type="monotone" dataKey="unclassifiedDb" stroke="#cbd5e1" strokeWidth={2} strokeDasharray="4 4" fill="none" dot={false} />
        <Area isAnimationActive={false} type="monotone" dataKey="spend" stroke="#8b5cf6" strokeWidth={2} fill="url(#spendGrad)" dot={false} />
      </AreaChart>
    </ResponsiveContainer>
  )
}
