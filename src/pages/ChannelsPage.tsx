// src/pages/ChannelsPage.tsx
import { startTransition, useEffect, useMemo, useState } from 'react'
import { endOfMonth, endOfYear, format, parseISO, startOfMonth, startOfYear, subDays } from 'date-fns'
import { HelpCircle, RefreshCw, TrendingUp } from 'lucide-react'
import { Bar, CartesianGrid, ComposedChart, LabelList, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { fetchLeads, fetchAdSpend, fetchProjects } from '../lib/dataService'
import { useAutoDataRefresh } from '../lib/appRefresh'
import type { LeadRecord, AdSpend, ViewMode, ProjectRecord } from '../types'
import clsx from 'clsx'
import { buildLeadJourneys, isDirectSales, isPaidChannel, trafficGroup, type TrafficGroup } from '../lib/leadMetrics'
import { buildProjectAttribution, contractedProjects } from '../lib/projectMetrics'
import DataUpdatedAt from '../components/DataUpdatedAt'

const CHANNELS = ['naver','google','meta','youtube','viral','danggeun','kakao_search','kakao_moment','chatgpt','direct','tu_albarich','tu_youtube','tu_danggeun','hugreen_danggeun','hugreen_mail','ezpz','inbound_call','etc'] as const
type ChannelRowKey = typeof CHANNELS[number] | 'direct_sales'
const CHANNEL_ROWS: ChannelRowKey[] = ['naver','google','meta','youtube','viral','danggeun','kakao_search','kakao_moment','chatgpt','inbound_call','direct','direct_sales','tu_albarich','tu_youtube','tu_danggeun','hugreen_danggeun','hugreen_mail','ezpz','etc']
const CHANNEL_LABELS: Record<string, string> = {
  naver:'네이버', google:'구글', meta:'메타', youtube:'유튜브', viral:'바이럴', danggeun:'당근', direct:'홈페이지 직접유입',
  kakao_search:'카카오 검색광고', kakao_moment:'카카오모먼트', chatgpt:'Chat-GPT',
  direct_sales:'직접영업', tu_albarich:'TU-알바리치', tu_youtube:'TU-유튜브', tu_danggeun:'TU-당근',
  hugreen_danggeun:'휴그린-당근', hugreen_mail:'휴그린-메일', ezpz:'EZPZ', inbound_call:'인바운드-인입콜', etc:'기타'
}
const CHANNEL_COLORS: Record<string, string> = {
  naver:'#03C75A', google:'#4285F4', meta:'#1877F2', youtube:'#FF0000', viral:'#7C3AED', danggeun:'#FF6F0F', kakao_search:'#FEE500', kakao_moment:'#111827', chatgpt:'#10A37F', direct:'#64748B',
  direct_sales:'#475569', tu_albarich:'#0EA5E9', tu_youtube:'#EF4444', tu_danggeun:'#F97316',
  hugreen_danggeun:'#22C55E', hugreen_mail:'#14B8A6', ezpz:'#8B5CF6', inbound_call:'#334155', etc:'#94A3B8'
}
const today = format(new Date(), 'yyyy-MM-dd')
const DETAIL_ORDER = [
  '네이버 SA', '네이버 GFA', '네이버 브랜드검색',
  '구글 검색광고', '구글 디스커버리/GDN', '구글 유튜브',
  '메타', '유튜브', '바이럴', '블로그', '카페', '레뷰',
  '카카오 검색광고', '카카오모먼트',
]

function performanceRange(viewMode: ViewMode, selectedDate: string, customStart: string, customEnd: string) {
  if (viewMode === 'custom') return { start: customStart, end: customEnd, label: `${customStart} ~ ${customEnd} 기간 기준` }
  const base = parseISO(selectedDate)
  if (viewMode === 'daily') return { start: selectedDate, end: selectedDate, label: `${format(base, 'yyyy년 MM월 dd일')} 일별 기준` }
  if (viewMode === 'weekly') {
    const start = subDays(base, 6)
    return { start: format(start, 'yyyy-MM-dd'), end: selectedDate, label: `${format(start, 'yyyy년 MM월 dd일')} ~ ${format(base, 'MM월 dd일')} 최근 7일 기준` }
  }
  if (viewMode === 'monthly') return { start: format(startOfMonth(base), 'yyyy-MM-dd'), end: format(endOfMonth(base), 'yyyy-MM-dd'), label: `${format(base, 'yyyy년 MM월')} 월별 기준` }
  return { start: format(startOfYear(base), 'yyyy-MM-dd'), end: format(endOfYear(base), 'yyyy-MM-dd'), label: `${format(base, 'yyyy년')} 연별 기준` }
}

function fmtKRW(n: number) {
  if (n >= 100_000_000) return `${(n/100_000_000).toFixed(1)}억`
  if (n >= 10_000) return `${Math.round(n/10_000)}만`
  return n.toLocaleString()
}

function MetricExplain({ children, lines, align = 'right', className }: {
  children: React.ReactNode
  lines: string[]
  align?: 'left' | 'right'
  className?: string
}) {
  return (
    <span className="group/metric relative inline-flex max-w-full">
      <button
        type="button"
        aria-label={`계산식 보기: ${lines.join(' ')}`}
        className={clsx('inline-flex cursor-help items-center gap-1 rounded focus:outline-none focus:ring-2 focus:ring-blue-200', className)}
      >
        {children}
        <HelpCircle size={12} className="shrink-0 text-slate-400" />
      </button>
      <span
        role="tooltip"
        className={clsx(
          'pointer-events-none invisible absolute top-full z-40 mt-2 w-72 max-w-[80vw] rounded-lg bg-slate-900 px-3 py-2.5 text-left text-[11px] font-normal leading-5 text-white opacity-0 shadow-xl transition group-hover/metric:visible group-hover/metric:opacity-100 group-focus-within/metric:visible group-focus-within/metric:opacity-100',
          align === 'right' ? 'right-0' : 'left-0'
        )}
      >
        {lines.map((line, index) => <span key={`${line}_${index}`} className="block">{line}</span>)}
      </span>
    </span>
  )
}

function detailLabel(ch: string, subChannel?: string) {
  const label = String(subChannel || '').trim()
  const normalized = label.toLowerCase().replace(/[\s_\-\/()\[\].]/g, '')
  if (ch === 'direct_sales') return '직접영업'
  if (ch === 'naver' && normalized.includes('gfa')) return '네이버 GFA'
  if (ch === 'naver' && (normalized.includes('브랜드검색') || normalized.includes('brand'))) return '네이버 브랜드검색'
  if (ch === 'naver' && (normalized.includes('sa') || normalized.includes('파워링크'))) return '네이버 SA'
  if (ch === 'google' && (normalized.includes('디맨드') || normalized.includes('demand'))) return '구글 디스커버리/GDN'
  if (ch === 'google' && (normalized.includes('gdn') || normalized.includes('디스커버리') || normalized.includes('discovery'))) return '구글 디스커버리/GDN'
  if (ch === 'google' && (normalized.includes('유튜브') || normalized.includes('youtube'))) return '구글 유튜브'
  if (ch === 'google' && (normalized.includes('검색') || normalized.includes('search') || normalized.includes('sa'))) return '구글 검색광고'
  return label || CHANNEL_LABELS[ch] || '기타'
}

function normalizedProjectText(project: { attributedSubChannel?: string; sourceRaw?: string; subChannel?: string }) {
  return `${project.attributedSubChannel || ''} ${project.sourceRaw || ''} ${project.subChannel || ''}`
    .toLowerCase()
    .replace(/[\s_\-\/()\[\].]/g, '')
}

function isDirectSalesProject(project: { attributedSubChannel?: string; sourceRaw?: string; subChannel?: string }) {
  const text = normalizedProjectText(project)
  return text.includes('직접영업') || text.includes('directsales')
}

function rowKeyForLead(lead: LeadRecord): ChannelRowKey {
  return isDirectSales(lead) ? 'direct_sales' : lead.channel
}

function rowKeyForProject(project: ReturnType<typeof buildProjectAttribution>[number]): ChannelRowKey {
  return isDirectSalesProject(project) ? 'direct_sales' : project.attributedChannel
}

function projectTrafficGroup(project: ReturnType<typeof buildProjectAttribution>[number]): TrafficGroup {
  const key = rowKeyForProject(project)
  if (key === 'direct_sales') return 'external'
  if (key === 'inbound_call') return 'paid'
  if (key === 'tu_albarich' || key === 'tu_youtube' || key === 'tu_danggeun' || key === 'hugreen_danggeun' || key === 'hugreen_mail' || key === 'ezpz') return 'external'
  if (key === 'direct') return 'organic'
  if (key === 'etc') return 'unclassified'
  return isPaidChannel(key) ? 'paid' : 'unclassified'
}

export default function ChannelsPage() {
  const [leads, setLeads] = useState<LeadRecord[]>([])
  const [spends, setSpends] = useState<AdSpend[]>([])
  const [projects, setProjects] = useState<ProjectRecord[]>([])
  const [loading, setLoading] = useState(true)
  const [viewMode, setViewMode] = useState<ViewMode>('daily')
  const [selectedDate, setSelectedDate] = useState(today)
  const [customStart, setCustomStart] = useState(format(startOfMonth(parseISO(today)), 'yyyy-MM-dd'))
  const [customEnd, setCustomEnd] = useState(today)
  const [channelScope, setChannelScope] = useState<TrafficGroup | 'all'>('paid')
  const [filterChannel, setFilterChannel] = useState<string>('all')

  async function load() {
    setLoading(true)
    try {
      const [leadResult, spendResult, projectResult] = await Promise.allSettled([
        fetchLeads(),
        fetchAdSpend(),
        fetchProjects().catch(() => []),
      ])
      startTransition(() => {
        if (leadResult.status === 'fulfilled') setLeads(leadResult.value)
        if (spendResult.status === 'fulfilled') setSpends(spendResult.value)
        if (projectResult.status === 'fulfilled') setProjects(projectResult.value)
      })
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { load() }, [])
  useAutoDataRefresh(load)

  const range = performanceRange(viewMode, selectedDate, customStart, customEnd)
  const journeys = useMemo(() => buildLeadJourneys(leads), [leads])
  const periodJourneys = useMemo(
    () => journeys.filter(journey => journey.lead.date >= range.start && journey.lead.date <= range.end),
    [journeys, range.end, range.start],
  )
  const periodLeads = periodJourneys.map(journey => journey.lead)
  const periodSpends = spends.filter(spend => spend.date >= range.start && spend.date <= range.end)
  const periodContracts = buildProjectAttribution(
    contractedProjects(projects).filter(project => project.contractDate >= range.start && project.contractDate <= range.end),
    leads
  )
  const leadInScope = (lead: LeadRecord) => channelScope === 'all' || trafficGroup(lead) === channelScope
  const projectInScope = (project: ReturnType<typeof buildProjectAttribution>[number]) => channelScope === 'all' || projectTrafficGroup(project) === channelScope
  const scopedChannels = CHANNEL_ROWS.filter(ch =>
    periodLeads.some(lead => rowKeyForLead(lead) === ch && leadInScope(lead)) ||
    periodSpends.some(spend => spend.channel === ch && isPaidChannel(spend.channel) && (channelScope === 'all' || channelScope === 'paid')) ||
    periodContracts.some(project => rowKeyForProject(project) === ch && projectInScope(project))
  )
  const visibleChannels = filterChannel === 'all' ? scopedChannels : scopedChannels.filter(ch => ch === filterChannel)

  const baseStats = visibleChannels.map(ch => {
    const chLeads = periodLeads.filter(l => rowKeyForLead(l) === ch && leadInScope(l))
    const cFunnel = chLeads.filter(l => l.dbTier === 'retarget').length
    const firstDB = chLeads.filter(l => l.dbTier === 'first').length
    const secondDB = chLeads.filter(l => l.dbTier === 'second').length
    const validDB = firstDB + secondDB
    const totalDB = cFunnel + validDB
    const spend = isPaidChannel(ch) ? periodSpends.filter(s => s.channel === ch).reduce((a, b) => a + b.amount, 0) : 0
    const cpl = validDB > 0 ? Math.round(spend / validDB) : 0
    const contracts = periodContracts.filter(project => rowKeyForProject(project) === ch && projectInScope(project))
    const contractCount = contracts.length
    const contractAmount = contracts.reduce((sum, project) => sum + project.contractAmount, 0)
    const contractRate = totalDB > 0 ? ((contractCount / totalDB) * 100).toFixed(1) : '0.0'
    const costPerContract = contractCount > 0 ? Math.round(spend / contractCount) : 0
    const converted = periodJourneys.filter(journey => rowKeyForLead(journey.lead) === ch && leadInScope(journey.lead) && journey.secondType === 'estimate_to_consult').length
    const convRate = firstDB + converted > 0 ? ((converted / (firstDB + converted)) * 100).toFixed(1) : '0.0'
    const label = ch === 'direct'
        ? '홈페이지 직접유입'
        : ch === 'etc' && channelScope === 'organic'
          ? '온라인-기타'
          : ch === 'etc' && channelScope === 'unclassified'
            ? '미분류'
            : CHANNEL_LABELS[ch]
    const estimateBase = firstDB + converted
    const directSecond = Math.max(secondDB - converted, 0)
    return { ch, label, color: CHANNEL_COLORS[ch], spend, cFunnel, firstDB, validDB, totalDB, secondDB, cpl, contractCount, contractAmount, contractRate, costPerContract, converted, estimateBase, directSecond, convRate }
  })

  const totalStatSpend = baseStats.reduce((sum, row) => sum + row.spend, 0)
  const totalStatDB = baseStats.reduce((sum, row) => sum + row.totalDB, 0)
  const totalCplDB = baseStats.reduce((sum, row) => sum + row.validDB, 0)
  const stats = baseStats.map(row => ({
    ...row,
    spendShare: totalStatSpend > 0 ? (row.spend / totalStatSpend) * 100 : 0,
    dbShare: totalStatDB > 0 ? (row.totalDB / totalStatDB) * 100 : 0,
    efficiency: row.spend > 0 && row.totalDB > 0 && totalStatSpend > 0 && totalStatDB > 0
      ? Math.round(((row.totalDB / totalStatDB) / (row.spend / totalStatSpend)) * 100)
      : 0,
  }))
  const maxSpend = Math.max(...stats.map(s => s.spend), 1)
  const maxDB = Math.max(...stats.map(s => s.totalDB), 1)
  const visibleJourneys = periodJourneys.filter(journey =>
    leadInScope(journey.lead) && (filterChannel === 'all' || rowKeyForLead(journey.lead) === filterChannel)
  )
  const totalConverted = visibleJourneys.filter(journey => journey.secondType === 'estimate_to_consult').length
  const totalFirstOnly = visibleJourneys.filter(journey => journey.stage === 'first').length
  const detailKeys = new Set<string>()
  const channelMatches = (lead: LeadRecord) => leadInScope(lead) && (filterChannel === 'all' || rowKeyForLead(lead) === filterChannel)
  periodLeads.filter(channelMatches).forEach(l => {
    const key = rowKeyForLead(l)
    detailKeys.add(`${key}__${detailLabel(key, l.subChannel)}`)
  })
  periodSpends.filter(s => (channelScope === 'all' || channelScope === 'paid') && (filterChannel === 'all' || s.channel === filterChannel)).forEach(s => detailKeys.add(`${s.channel}__${detailLabel(s.channel, s.subChannel)}`))
  periodContracts.filter(project => projectInScope(project) && (filterChannel === 'all' || rowKeyForProject(project) === filterChannel)).forEach(project => {
    const key = rowKeyForProject(project)
    detailKeys.add(`${key}__${detailLabel(key, project.attributedSubChannel)}`)
  })
  const detailStats = Array.from(detailKeys).map(key => {
    const [ch, label] = key.split('__')
    const detailLeads = periodLeads.filter(l => rowKeyForLead(l) === ch && leadInScope(l) && detailLabel(rowKeyForLead(l), l.subChannel) === label)
    const cFunnel = detailLeads.filter(l => l.dbTier === 'retarget').length
    const firstDB = detailLeads.filter(l => l.dbTier === 'first').length
    const secondDB = detailLeads.filter(l => l.dbTier === 'second').length
    const validDB = firstDB + secondDB
    const totalDB = cFunnel + validDB
    const spend = isPaidChannel(ch) ? periodSpends
      .filter(s => s.channel === ch && detailLabel(s.channel, s.subChannel) === label)
      .reduce((a, b) => a + b.amount, 0) : 0
    const cpl = validDB > 0 ? Math.round(spend / validDB) : 0
    const contracts = periodContracts.filter(project => rowKeyForProject(project) === ch && projectInScope(project) && detailLabel(rowKeyForProject(project), project.attributedSubChannel) === label)
    const contractCount = contracts.length
    const contractAmount = contracts.reduce((sum, project) => sum + project.contractAmount, 0)
    const costPerContract = contractCount > 0 ? Math.round(spend / contractCount) : 0
    const contractRate = totalDB > 0 ? ((contractCount / totalDB) * 100).toFixed(1) : '0.0'
    return { key, ch, channelLabel: CHANNEL_LABELS[ch] || ch, label, color: CHANNEL_COLORS[ch] || '#94A3B8', spend, cFunnel, firstDB, validDB, totalDB, secondDB, cpl, contractCount, contractAmount, costPerContract, contractRate }
  }).filter(r => r.spend > 0 || r.totalDB > 0)
    .sort((a, b) => {
      const channelDiff = CHANNEL_ROWS.indexOf(a.ch as ChannelRowKey) - CHANNEL_ROWS.indexOf(b.ch as ChannelRowKey)
      if (channelDiff) return channelDiff
      const aRank = DETAIL_ORDER.indexOf(a.label)
      const bRank = DETAIL_ORDER.indexOf(b.label)
      return (aRank < 0 ? 999 : aRank) - (bRank < 0 ? 999 : bRank) || a.label.localeCompare(b.label)
    })
  const contractTop = [...detailStats]
    .filter(row => row.contractCount > 0)
    .sort((a, b) => b.contractCount - a.contractCount || b.contractAmount - a.contractAmount)
    .slice(0, 5)
  const contractList = [...periodContracts]
    .filter(project => projectInScope(project) && (filterChannel === 'all' || rowKeyForProject(project) === filterChannel))
    .sort((a, b) => b.contractDate.localeCompare(a.contractDate))
  const totalContractCount = stats.reduce((sum, row) => sum + row.contractCount, 0)
  const inputValue = viewMode === 'monthly' ? selectedDate.slice(0, 7) : viewMode === 'yearly' ? selectedDate.slice(0, 4) : selectedDate
  function changeDate(value: string) {
    if (!value) return
    if (viewMode === 'monthly') setSelectedDate(`${value}-01`)
    else if (viewMode === 'yearly') setSelectedDate(`${value}-01-01`)
    else setSelectedDate(value)
  }

  return (
    <div className="p-4 md:p-6 space-y-5 md:space-y-6">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div>
          <h1 className="text-lg font-bold text-slate-800">매체별 성과</h1>
          <p className="text-xs text-slate-500 mt-0.5">{range.label}</p>
        </div>
        <div className="flex w-full flex-wrap items-center gap-2 lg:w-auto lg:justify-end">
          <div className="flex h-9 max-w-full overflow-x-auto rounded-lg border border-slate-200 bg-white p-1 gap-1">
            {(['daily','weekly','monthly','yearly','custom'] as ViewMode[]).map(mode => <button key={mode} onClick={() => setViewMode(mode)} className={clsx('shrink-0 rounded-md px-3 text-xs font-medium', viewMode === mode ? 'bg-blue-50 text-blue-600' : 'text-slate-500')}>{mode === 'daily' ? '일별' : mode === 'weekly' ? '주별' : mode === 'monthly' ? '월별' : mode === 'yearly' ? '연별' : '기간별'}</button>)}
          </div>
          <div className="order-last flex h-9 max-w-full overflow-x-auto rounded-lg border border-slate-200 bg-white p-1 gap-1 lg:order-none">
            {[
              { key: 'paid', label: '온라인광고' },
              { key: 'organic', label: '온라인 직접·자연' },
              { key: 'external', label: '외부·제휴' },
              { key: 'unclassified', label: '미분류' },
              { key: 'all', label: '전체' },
            ].map(({ key, label }) => (
              <button
                key={key}
                onClick={() => { setChannelScope(key as TrafficGroup | 'all'); setFilterChannel('all') }}
                className={clsx(
                  'shrink-0 px-3 rounded-md text-xs font-medium transition-colors',
                  channelScope === key ? 'bg-blue-50 text-blue-600' : 'text-slate-500 hover:bg-slate-50'
                )}
              >
                {label}
              </button>
            ))}
          </div>
          <select
            value={filterChannel}
            onChange={(e) => setFilterChannel(e.target.value)}
            className="h-9 min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-700 sm:flex-none"
          >
            <option value="all">전체 매체</option>
            {scopedChannels.map(ch => <option key={ch} value={ch}>{CHANNEL_LABELS[ch]}</option>)}
          </select>
          {(viewMode === 'daily' || viewMode === 'weekly') && <input type="date" value={inputValue} onChange={event => changeDate(event.target.value)} className="h-9 min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-700 sm:flex-none" />}
          {viewMode === 'monthly' && <input type="month" value={inputValue} onChange={event => changeDate(event.target.value)} className="h-9 min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-700 sm:flex-none" />}
          {viewMode === 'yearly' && <input type="number" min="2020" max="2035" value={inputValue} onChange={event => changeDate(event.target.value)} className="h-9 w-24 rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-700" />}
          {viewMode === 'custom' && <div className="flex flex-wrap items-center gap-1.5">
            <label className="flex items-center gap-1.5 text-xs text-slate-500">시작일
              <input type="date" value={customStart} onChange={event => {
                const value = event.target.value
                if (!value) return
                setCustomStart(value)
                if (value > customEnd) setCustomEnd(value)
              }} className="h-9 rounded-lg border border-slate-200 bg-white px-2 text-sm text-slate-700" />
            </label>
            <span className="text-slate-400">~</span>
            <label className="flex items-center gap-1.5 text-xs text-slate-500">종료일
              <input type="date" value={customEnd} onChange={event => {
                const value = event.target.value
                if (!value) return
                setCustomEnd(value)
                if (value < customStart) setCustomStart(value)
              }} className="h-9 rounded-lg border border-slate-200 bg-white px-2 text-sm text-slate-700" />
            </label>
          </div>}
          <button onClick={() => { setSelectedDate(today); setViewMode('daily') }} className="btn-secondary shrink-0">오늘</button>
          <DataUpdatedAt />
          <button onClick={load} className="btn-secondary shrink-0">
            <RefreshCw size={13} className={clsx(loading && 'animate-spin')} /> 새로고침
          </button>
        </div>
      </div>

      <div className="card p-4 md:p-5">
        <div className="mb-4 flex items-center justify-between">
          <p className="text-sm font-semibold text-slate-700">상세매체별 광고비·1차·2차 DB 비교</p>
          <span className="text-[11px] text-slate-400">막대 위 숫자는 선택기간 합계</span>
        </div>
        <div className="w-full overflow-x-auto">
          <div style={{ minWidth: `${Math.max(720, detailStats.length * 115)}px` }}>
            <ResponsiveContainer width="100%" height={300}>
              <ComposedChart data={detailStats.map(row => ({ ...row, spendMan: Math.round(row.spend / 10000) }))} margin={{ top: 28, right: 12, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
                <XAxis dataKey="label" tick={{ fontSize: 11, fill: '#64748b' }} axisLine={false} tickLine={false} />
                <YAxis yAxisId="spend" tick={{ fontSize: 10, fill: '#94a3b8' }} axisLine={false} tickLine={false} />
                <YAxis yAxisId="db" orientation="right" tick={{ fontSize: 10, fill: '#94a3b8' }} axisLine={false} tickLine={false} allowDecimals={false} />
                <Tooltip formatter={(value: number, name: string) => name === 'spendMan' ? [`${value.toLocaleString()}만원`, '광고비'] : [`${value.toLocaleString()}건`, name === 'firstDB' ? '1차 DB' : '2차 DB']} contentStyle={{ fontSize: 12, borderRadius: 8, border: '1px solid #e2e8f0' }} />
                <Legend formatter={value => value === 'spendMan' ? '광고비(만원)' : value === 'firstDB' ? '1차 DB' : '2차 DB'} wrapperStyle={{ fontSize: 11 }} />
                <Bar isAnimationActive={false} yAxisId="spend" dataKey="spendMan" fill="#8b5cf6" radius={[4, 4, 0, 0]} maxBarSize={30}>
                  <LabelList dataKey="spendMan" position="top" formatter={(value: number) => value > 0 ? `${value}만` : ''} style={{ fontSize: 10, fill: '#7c3aed', fontWeight: 600 }} />
                </Bar>
                <Bar isAnimationActive={false} yAxisId="db" dataKey="cFunnel" fill="#a855f7" radius={[4, 4, 0, 0]} maxBarSize={30}>
                  <LabelList dataKey="cFunnel" position="top" formatter={(value: number) => value > 0 ? `${value}` : ''} style={{ fontSize: 10, fill: '#7e22ce', fontWeight: 600 }} />
                </Bar>
                <Bar isAnimationActive={false} yAxisId="db" dataKey="firstDB" fill="#3b82f6" radius={[4, 4, 0, 0]} maxBarSize={30}>
                  <LabelList dataKey="firstDB" position="top" formatter={(value: number) => value > 0 ? `${value}` : ''} style={{ fontSize: 10, fill: '#2563eb', fontWeight: 600 }} />
                </Bar>
                <Bar isAnimationActive={false} yAxisId="db" dataKey="secondDB" fill="#10b981" radius={[4, 4, 0, 0]} maxBarSize={30}>
                  <LabelList dataKey="secondDB" position="top" formatter={(value: number) => value > 0 ? `${value}` : ''} style={{ fontSize: 10, fill: '#059669', fontWeight: 600 }} />
                </Bar>
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>

      <div className="space-y-3 md:hidden">
        {stats.map(row => <div key={row.ch} className="card p-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2"><span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: row.color }} /><span className="font-semibold text-slate-700">{row.label}</span></div>
            <MetricExplain
              lines={row.efficiency > 0 ? [
                `DB 점유율 ${row.dbShare.toFixed(1)}% ÷ 광고비 점유율 ${row.spendShare.toFixed(1)}% × 100`,
                `최종 DB ${row.totalDB}건 ÷ 전체 ${totalStatDB}건`,
                `광고비 ${fmtKRW(row.spend)}원 ÷ 전체 ${fmtKRW(totalStatSpend)}원`,
                `결과: 광고효율 ${row.efficiency}% (100%가 전체 평균)`,
              ] : ['광고비 또는 최종 DB가 없어 광고효율을 계산하지 않습니다.']}
            >
              <span className={clsx('rounded-md px-2 py-1 text-xs font-semibold', row.efficiency >= 100 ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-600')}>광고 효율 {row.efficiency > 0 ? `${row.efficiency}%` : '-'}</span>
            </MetricExplain>
          </div>
          <div className="mt-3 grid grid-cols-3 gap-2 text-center">
            <div className="rounded-lg bg-violet-50 px-2 py-2"><div className="text-[10px] text-violet-500">광고비</div><div className="mt-0.5 text-sm font-bold text-violet-700">{fmtKRW(row.spend)}원</div></div>
            <div className="rounded-lg bg-blue-50 px-2 py-2"><div className="text-[10px] text-blue-500">최종 DB</div><div className="mt-0.5 text-sm font-bold text-blue-700">{row.totalDB}건</div></div>
            <MetricExplain
              align="left"
              className="w-full justify-center"
              lines={row.validDB > 0 ? [
                `광고비 ${row.spend.toLocaleString()}원 ÷ 유효 DB ${row.validDB}건`,
                `유효 DB = 1차 ${row.firstDB}건 + 2차 ${row.secondDB}건`,
                `리타겟 ${row.cFunnel}건은 CPL에서 제외`,
                `결과: 건당 ${row.cpl.toLocaleString()}원`,
              ] : ['유효 DB가 없어 CPL을 계산하지 않습니다.']}
            >
              <span className="w-full rounded-lg bg-orange-50 px-2 py-2"><span className="block text-[10px] text-orange-500">CPL</span><span className="mt-0.5 block text-sm font-bold text-orange-700">{row.validDB > 0 ? `${fmtKRW(row.cpl)}원` : '-'}</span></span>
            </MetricExplain>
          </div>
          <div className="mt-3 flex items-center justify-between text-xs text-slate-500">
            <span>리타겟 {row.cFunnel} · 1차 {row.firstDB} · 2차 {row.secondDB}</span>
            <MetricExplain
              lines={row.estimateBase > 0 ? [
                `1차→2차 전환 ${row.converted}명 ÷ 전체 견적 진입 ${row.estimateBase}명 × 100`,
                `전체 견적 진입 = 현재 1차 ${row.firstDB}명 + 전환 ${row.converted}명`,
                `전체 2차 ${row.secondDB}명 중 바로 상담 ${row.directSecond}명은 제외`,
                `결과: ${row.convRate}%`,
              ] : ['1차DB를 거친 고객이 없어 견적→상담 전환율을 계산하지 않습니다.']}
            >
              <span className="text-right">견적→상담 {row.convRate}%<span className="block text-[10px] text-slate-400">전환 {row.converted} / 견적 {row.estimateBase}</span></span>
            </MetricExplain>
          </div>
        </div>)}
      </div>

      {/* Table */}
      <div className="card hidden overflow-x-auto md:block">
        <table className="w-full min-w-[980px] text-sm">
          <thead>
            <tr className="bg-slate-50 border-b border-slate-100">
              <th className="text-left px-4 py-3 text-xs font-semibold text-slate-500">매체</th>
              <th className="text-right px-4 py-3 text-xs font-semibold text-slate-500">광고비</th>
              <th className="text-right px-4 py-3 text-xs font-semibold text-slate-500">리타겟</th>
              <th className="text-right px-4 py-3 text-xs font-semibold text-slate-500">1차 DB</th>
              <th className="text-right px-4 py-3 text-xs font-semibold text-slate-500">2차 DB</th>
              <th className="text-right px-4 py-3 text-xs font-semibold text-slate-500">CPL</th>
              <th className="text-right px-4 py-3 text-xs font-semibold text-slate-500">계약건수</th>
              <th className="text-right px-4 py-3 text-xs font-semibold text-slate-500">계약금액</th>
              <th className="text-right px-4 py-3 text-xs font-semibold text-slate-500">DB→계약율</th>
              <th className="text-right px-4 py-3 text-xs font-semibold text-slate-500">계약당 광고비</th>
              <th className="text-right px-4 py-3 text-xs font-semibold text-slate-500">광고 효율</th>
              <th className="text-right px-4 py-3 text-xs font-semibold text-slate-500">견적→상담</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-50">
            {stats.map(({ ch, label, color, spend, cFunnel, firstDB, validDB, totalDB, secondDB, cpl, contractCount, contractAmount, contractRate, costPerContract, converted, estimateBase, directSecond, convRate, spendShare, dbShare, efficiency }) => (
              <tr key={ch} className="hover:bg-slate-50/60 transition-colors">
                <td className="px-4 py-3.5">
                  <div className="flex items-center gap-2.5">
                    <div className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: color }} />
                    <span className="font-medium text-slate-700">{label}</span>
                  </div>
                </td>
                <td className="px-4 py-3.5 text-right">
                  <div className="space-y-1">
                    <p className="font-semibold text-slate-800">{fmtKRW(spend)}원</p>
                    <div className="w-full bg-slate-100 rounded-full h-1">
                      <div className="h-1 rounded-full" style={{ width: `${Math.round(spend/maxSpend*100)}%`, backgroundColor: color + 'aa' }} />
                    </div>
                  </div>
                </td>
                <td className="px-4 py-3.5 text-right text-slate-600">{cFunnel.toLocaleString()}</td>
                <td className="px-4 py-3.5 text-right text-blue-700 font-medium">{firstDB.toLocaleString()}</td>
                <td className="px-4 py-3.5 text-right">
                  <div className="space-y-1">
                    <p className="font-semibold text-emerald-700">{secondDB.toLocaleString()}</p>
                    <div className="w-full bg-slate-100 rounded-full h-1">
                      <div className="h-1 rounded-full" style={{ width: `${Math.round(secondDB/maxDB*100)}%`, backgroundColor: color }} />
                    </div>
                  </div>
                </td>
                <td className="px-4 py-3.5 text-right font-medium text-slate-700">
                  <MetricExplain lines={validDB > 0 ? [
                    `광고비 ${spend.toLocaleString()}원 ÷ 유효 DB ${validDB}건`,
                    `유효 DB = 1차 ${firstDB}건 + 2차 ${secondDB}건`,
                    `리타겟 ${cFunnel}건은 CPL에서 제외`,
                    `결과: 건당 ${cpl.toLocaleString()}원`,
                  ] : ['유효 DB가 없어 CPL을 계산하지 않습니다.']}>
                    <span>{validDB > 0 ? `${fmtKRW(cpl)}원` : '-'}</span>
                  </MetricExplain>
                </td>
                <td className="px-4 py-3.5 text-right font-semibold text-indigo-700">{contractCount.toLocaleString()}</td>
                <td className="px-4 py-3.5 text-right font-medium text-slate-700">{fmtKRW(contractAmount)}원</td>
                <td className="px-4 py-3.5 text-right">
                  <MetricExplain lines={totalDB > 0 ? [
                    `계약 ${contractCount}건 ÷ 최종 DB ${totalDB}건 × 100`,
                    `최종 DB = 리타겟 ${cFunnel}건 + 1차 ${firstDB}건 + 2차 ${secondDB}건`,
                    `결과: ${contractRate}%`,
                  ] : ['최종 DB가 없어 DB 대비 계약율을 계산하지 않습니다.']}>
                    <span className="font-medium text-slate-700">{totalDB > 0 ? `${contractRate}%` : '-'}</span>
                  </MetricExplain>
                </td>
                <td className="px-4 py-3.5 text-right">
                  <MetricExplain lines={spend > 0 && contractCount > 0 ? [
                    `광고비 ${spend.toLocaleString()}원 ÷ 계약 ${contractCount}건`,
                    `결과: 계약당 ${costPerContract.toLocaleString()}원`,
                  ] : ['광고비 또는 계약건수가 없어 계약당 광고비를 계산하지 않습니다.']}>
                    <span className="font-medium text-slate-700">{spend > 0 && contractCount > 0 ? `${fmtKRW(costPerContract)}원` : '-'}</span>
                  </MetricExplain>
                </td>
                <td className="px-4 py-3.5 text-right">
                  <MetricExplain lines={efficiency > 0 ? [
                    `DB 점유율 ${dbShare.toFixed(1)}% ÷ 광고비 점유율 ${spendShare.toFixed(1)}% × 100`,
                    `최종 DB ${totalDB}건 ÷ 전체 ${totalStatDB}건`,
                    `광고비 ${fmtKRW(spend)}원 ÷ 전체 ${fmtKRW(totalStatSpend)}원`,
                    `결과: 광고효율 ${efficiency}% (100%가 전체 평균)`,
                  ] : ['광고비 또는 유효 DB가 없어 광고효율을 계산하지 않습니다.']}>
                    <span className={clsx('rounded-md px-2 py-1 text-xs font-semibold', efficiency >= 100 ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-600')}>{efficiency > 0 ? `${efficiency}%` : '-'}</span>
                  </MetricExplain>
                </td>
                <td className="px-4 py-3.5 text-right">
                  <MetricExplain lines={estimateBase > 0 ? [
                    `1차→2차 전환 ${converted}명 ÷ 전체 견적 진입 ${estimateBase}명 × 100`,
                    `전체 견적 진입 = 현재 1차 ${firstDB}명 + 전환 ${converted}명`,
                    `전체 2차 ${secondDB}명 중 바로 상담 ${directSecond}명은 제외`,
                    `결과: ${convRate}%`,
                  ] : ['1차DB를 거친 고객이 없어 견적→상담 전환율을 계산하지 않습니다.']}>
                    <span className="inline-flex flex-col items-end">
                      <span className={clsx(
                        'inline-flex items-center gap-1 text-xs font-semibold px-2 py-0.5 rounded-md',
                        Number(convRate) >= 50 ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-600'
                      )}>
                        <TrendingUp size={10} /> {convRate}%
                      </span>
                      <span className="mt-1 text-[10px] font-normal text-slate-400">전환 {converted} / 견적 {estimateBase}</span>
                    </span>
                  </MetricExplain>
                </td>
              </tr>
            ))}
          </tbody>
          {/* Total row */}
          <tfoot>
            <tr className="bg-slate-50 border-t border-slate-200">
              <td className="px-4 py-3 text-xs font-bold text-slate-600">합계</td>
              <td className="px-4 py-3 text-right text-xs font-bold text-slate-700">
                {fmtKRW(stats.reduce((a,b)=>a+b.spend,0))}원
              </td>
              <td className="px-4 py-3 text-right text-xs font-bold text-slate-700">
                {stats.reduce((a,b)=>a+b.cFunnel,0).toLocaleString()}
              </td>
              <td className="px-4 py-3 text-right text-xs font-bold text-slate-700">
                {stats.reduce((a,b)=>a+b.firstDB,0).toLocaleString()}
              </td>
              <td className="px-4 py-3 text-right text-xs font-bold text-slate-700">
                {stats.reduce((a,b)=>a+b.secondDB,0).toLocaleString()}
              </td>
              <td className="px-4 py-3 text-right text-xs font-bold text-slate-700">
                <MetricExplain lines={totalCplDB > 0 ? [
                  `전체 광고비 ${totalStatSpend.toLocaleString()}원 ÷ 전체 유효 DB ${totalStatDB}건`,
                  `유효 DB = 1차 ${stats.reduce((a,b)=>a+b.firstDB,0)}건 + 2차 ${stats.reduce((a,b)=>a+b.secondDB,0)}건`,
                  `결과: 건당 ${Math.round(totalStatSpend/totalCplDB).toLocaleString()}원`,
                ] : ['유효 DB가 없어 CPL을 계산하지 않습니다.']}>
                  <span>{totalCplDB > 0 ? `${fmtKRW(Math.round(totalStatSpend/totalCplDB))}원` : '-'}</span>
                </MetricExplain>
              </td>
              <td className="px-4 py-3 text-right text-xs font-bold text-slate-700">{stats.reduce((a,b)=>a+b.contractCount,0).toLocaleString()}</td>
              <td className="px-4 py-3 text-right text-xs font-bold text-slate-700">{fmtKRW(stats.reduce((a,b)=>a+b.contractAmount,0))}원</td>
              <td className="px-4 py-3 text-right text-xs font-bold text-slate-700">
                {totalStatDB > 0 ? `${((stats.reduce((a,b)=>a+b.contractCount,0) / totalStatDB) * 100).toFixed(1)}%` : '-'}
              </td>
              <td className="px-4 py-3 text-right text-xs font-bold text-slate-700">
                <MetricExplain lines={totalStatSpend > 0 && totalContractCount > 0 ? [
                  `선택 범위 광고비 ${totalStatSpend.toLocaleString()}원 ÷ 선택 범위 전체 계약 ${totalContractCount}건`,
                  channelScope === 'all' ? '전체 선택 시 자연유입·외부제휴 계약도 분모에 포함' : `${channelScope === 'paid' ? '온라인광고' : channelScope === 'organic' ? '온라인 직접·자연유입' : channelScope === 'external' ? '외부·제휴유입' : '미분류'} 범위 계약 기준`,
                  `결과: 계약당 ${Math.round(totalStatSpend / totalContractCount).toLocaleString()}원`,
                ] : ['광고비 또는 계약건수가 없어 계약당 광고비를 계산하지 않습니다.']}>
                  <span>{totalStatSpend > 0 && totalContractCount > 0 ? `${fmtKRW(Math.round(totalStatSpend / totalContractCount))}원` : '-'}</span>
                </MetricExplain>
              </td>
              <td className="px-4 py-3 text-right text-xs font-bold text-slate-700">
                <MetricExplain lines={totalStatSpend > 0 && totalStatDB > 0 ? [
                  '전체 DB 점유율 100% ÷ 전체 광고비 점유율 100% × 100',
                  '전체 합계는 광고효율 비교 기준이므로 항상 100%입니다.',
                ] : ['광고비 또는 유효 DB가 없어 광고효율을 계산하지 않습니다.']}>
                  <span>{totalStatSpend > 0 && totalStatDB > 0 ? '100%' : '-'}</span>
                </MetricExplain>
              </td>
              <td className="px-4 py-3 text-right text-xs font-bold text-slate-700">
                <MetricExplain lines={totalFirstOnly + totalConverted > 0 ? [
                  `1차→2차 전환 ${totalConverted}명 ÷ 전체 견적 진입 ${totalFirstOnly + totalConverted}명 × 100`,
                  `전체 견적 진입 = 현재 1차 ${totalFirstOnly}명 + 전환 ${totalConverted}명`,
                  `결과: ${((totalConverted/(totalFirstOnly+totalConverted))*100).toFixed(1)}%`,
                ] : ['1차DB를 거친 고객이 없어 견적→상담 전환율을 계산하지 않습니다.']}>
                  <span className="inline-flex flex-col items-end">
                    <span>{totalFirstOnly + totalConverted > 0 ? `${((totalConverted/(totalFirstOnly+totalConverted))*100).toFixed(1)}%` : '-'}</span>
                    <span className="mt-1 text-[10px] font-normal text-slate-400">전환 {totalConverted} / 견적 {totalFirstOnly + totalConverted}</span>
                  </span>
                </MetricExplain>
              </td>
            </tr>
          </tfoot>
        </table>
      </div>

      <div className="grid gap-4 lg:grid-cols-[0.9fr_1.4fr]">
        <div className="card overflow-hidden">
          <div className="border-b border-slate-100 px-4 py-3">
            <p className="text-xs font-semibold text-slate-700">계약 기여 상세매체 TOP 5</p>
          </div>
          <div className="divide-y divide-slate-50">
            {contractTop.map(row => (
              <div key={`contract_top_${row.key}`} className="flex items-center justify-between gap-3 px-4 py-3">
                <div>
                  <p className="text-sm font-semibold text-slate-700">{row.label}</p>
                  <p className="text-xs text-slate-400">{row.channelLabel} · 계약금액 {fmtKRW(row.contractAmount)}원</p>
                </div>
                <div className="text-right">
                  <p className="text-sm font-bold text-indigo-700">{row.contractCount}건</p>
                  <p className="text-xs text-slate-400">계약당 {row.spend > 0 && row.costPerContract > 0 ? `${fmtKRW(row.costPerContract)}원` : '-'}</p>
                </div>
              </div>
            ))}
            {!contractTop.length && <div className="px-4 py-8 text-center text-sm text-slate-400">조회기간 내 계약 데이터가 없습니다.</div>}
          </div>
        </div>

        <div className="card overflow-hidden">
          <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
            <p className="text-xs font-semibold text-slate-700">계약 발생 리스트</p>
            <span className="text-xs text-slate-400">계약금입금일 기준 {contractList.length}건</span>
          </div>
          <div className="max-h-72 overflow-auto">
            <table className="w-full min-w-[780px] text-xs">
              <thead className="sticky top-0 bg-slate-50 text-slate-500">
                <tr>
                  {['계약금입금일', '고객명', '매체', '상세매체', '영업담당자', '계약금액'].map(header => <th key={header} className="px-3 py-2 text-left font-medium">{header}</th>)}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {contractList.map(project => (
                  <tr key={`${project.contractDate}_${project.phone}_${project.projectNumber}`} className="hover:bg-slate-50">
                    <td className="px-3 py-2 text-slate-600">{project.contractDate}</td>
                    <td className="px-3 py-2 font-medium text-slate-700">{project.customerName || '-'}</td>
                    <td className="px-3 py-2 text-slate-600">{CHANNEL_LABELS[rowKeyForProject(project)] || rowKeyForProject(project)}</td>
                    <td className="px-3 py-2 text-slate-600">{detailLabel(rowKeyForProject(project), project.attributedSubChannel)}</td>
                    <td className="px-3 py-2 text-slate-600">{project.salesOwner || '-'}</td>
                    <td className="px-3 py-2 text-right font-semibold text-slate-800">{fmtKRW(project.contractAmount)}원</td>
                  </tr>
                ))}
                {!contractList.length && (
                  <tr>
                    <td colSpan={6} className="px-4 py-8 text-center text-slate-400">조회기간 내 계약 데이터가 없습니다.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* Detail media CPL */}
      <div className="card overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-100">
          <p className="text-xs font-semibold text-slate-700">상세매체별 CPL</p>
        </div>
        <div className="divide-y divide-slate-50 md:hidden">
          {detailStats.map(row => <div key={row.key} className="p-4">
            <div className="flex items-center justify-between gap-3">
              <div><div className="text-xs text-slate-400">{row.channelLabel}</div><div className="font-semibold text-slate-700">{row.label}</div></div>
              <MetricExplain lines={row.validDB > 0 ? [
                `광고비 ${row.spend.toLocaleString()}원 ÷ 유효 DB ${row.validDB}건`,
                `유효 DB = 1차 ${row.firstDB}건 + 2차 ${row.secondDB}건`,
                `리타겟 ${row.cFunnel}건은 CPL에서 제외`,
                `결과: 건당 ${row.cpl.toLocaleString()}원`,
              ] : ['유효 DB가 없어 CPL을 계산하지 않습니다.']}>
                <span className="text-right"><span className="block text-[10px] text-slate-400">CPL</span><span className="block font-bold text-slate-800">{row.validDB > 0 ? `${fmtKRW(row.cpl)}원` : '-'}</span></span>
              </MetricExplain>
            </div>
            <div className="mt-3 grid grid-cols-4 gap-2 text-center text-xs">
              <div><div className="text-[10px] text-slate-400">광고비</div><div className="font-medium text-slate-700">{fmtKRW(row.spend)}원</div></div>
              <div><div className="text-[10px] text-slate-400">리타겟</div><div className="font-medium text-violet-700">{row.cFunnel}</div></div>
              <div><div className="text-[10px] text-slate-400">1차</div><div className="font-medium text-blue-700">{row.firstDB}</div></div>
              <div><div className="text-[10px] text-slate-400">2차</div><div className="font-medium text-emerald-700">{row.secondDB}</div></div>
            </div>
          </div>)}
          {!detailStats.length && <div className="p-8 text-center text-sm text-slate-400">조회된 상세매체 데이터가 없습니다.</div>}
        </div>
        <div className="hidden overflow-auto md:block">
          <table className="w-full text-sm min-w-[1120px]">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-100">
                <th className="text-left px-4 py-3 text-xs font-semibold text-slate-500">매체</th>
                <th className="text-left px-4 py-3 text-xs font-semibold text-slate-500">상세매체</th>
                <th className="text-right px-4 py-3 text-xs font-semibold text-slate-500">광고비</th>
                <th className="text-right px-4 py-3 text-xs font-semibold text-slate-500">리타겟</th>
                <th className="text-right px-4 py-3 text-xs font-semibold text-slate-500">1차 DB</th>
                <th className="text-right px-4 py-3 text-xs font-semibold text-slate-500">2차 DB</th>
                <th className="text-right px-4 py-3 text-xs font-semibold text-slate-500">CPL</th>
                <th className="text-right px-4 py-3 text-xs font-semibold text-slate-500">계약건수</th>
                <th className="text-right px-4 py-3 text-xs font-semibold text-slate-500">계약금액</th>
                <th className="text-right px-4 py-3 text-xs font-semibold text-slate-500">계약당 광고비</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-50">
              {detailStats.map(({ key, channelLabel, label, color, spend, cFunnel, firstDB, secondDB, cpl, contractCount, contractAmount, costPerContract }) => (
                <tr key={key} className="hover:bg-slate-50/60">
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-2">
                      <div className="w-2 h-2 rounded-full" style={{ backgroundColor: color }} />
                      <span className="font-medium text-slate-700">{channelLabel}</span>
                    </div>
                  </td>
                  <td className="px-4 py-3 text-slate-700">{label}</td>
                  <td className="px-4 py-3 text-right font-semibold text-slate-800">{fmtKRW(spend)}원</td>
                  <td className="px-4 py-3 text-right text-slate-600">{cFunnel.toLocaleString()}</td>
                  <td className="px-4 py-3 text-right font-semibold text-blue-700">{firstDB.toLocaleString()}</td>
                  <td className="px-4 py-3 text-right text-emerald-700 font-medium">{secondDB.toLocaleString()}</td>
                  <td className="px-4 py-3 text-right font-semibold text-slate-800">
                    <MetricExplain lines={firstDB + secondDB > 0 ? [
                      `광고비 ${spend.toLocaleString()}원 ÷ 유효 DB ${firstDB + secondDB}건`,
                      `유효 DB = 1차 ${firstDB}건 + 2차 ${secondDB}건`,
                      `리타겟 ${cFunnel}건은 CPL에서 제외`,
                      `결과: 건당 ${cpl.toLocaleString()}원`,
                    ] : ['유효 DB가 없어 CPL을 계산하지 않습니다.']}>
                      <span>{firstDB + secondDB > 0 ? `${fmtKRW(cpl)}원` : '-'}</span>
                    </MetricExplain>
                  </td>
                  <td className="px-4 py-3 text-right font-semibold text-indigo-700">{contractCount.toLocaleString()}</td>
                  <td className="px-4 py-3 text-right font-semibold text-slate-800">{fmtKRW(contractAmount)}원</td>
                  <td className="px-4 py-3 text-right font-semibold text-slate-800">{spend > 0 && contractCount > 0 ? `${fmtKRW(costPerContract)}원` : '-'}</td>
                </tr>
              ))}
              {!detailStats.length && (
                <tr>
                  <td colSpan={10} className="px-4 py-10 text-center text-slate-400">조회된 상세매체 데이터가 없습니다.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Channel cards */}
      <div className="hidden xl:grid xl:grid-cols-7 gap-3">
        {stats.map(({ ch, label, color, spend, validDB, cpl }) => (
          <div key={ch} className="card p-4 space-y-3">
            <div className="flex items-center gap-2">
              <div className="w-3 h-3 rounded-full" style={{ backgroundColor: color }} />
              <span className="text-xs font-semibold text-slate-700">{label}</span>
            </div>
            <div>
              <p className="text-xl font-bold text-slate-800">{validDB}<span className="text-xs text-slate-400 ml-1">건</span></p>
              <p className="text-xs text-slate-400 mt-0.5">유효 DB (1차+2차)</p>
            </div>
            <div className="pt-2 border-t border-slate-100 space-y-1">
              <div className="flex justify-between">
                <span className="text-xs text-slate-400">광고비</span>
                <span className="text-xs font-medium text-slate-600">{fmtKRW(spend)}원</span>
              </div>
              <div className="flex justify-between">
                <span className="text-xs text-slate-400">CPL</span>
                <span className="text-xs font-medium text-slate-600">{fmtKRW(cpl)}원</span>
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
