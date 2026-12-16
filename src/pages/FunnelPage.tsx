// src/pages/FunnelPage.tsx
import { startTransition, useEffect, useMemo, useState } from 'react'
import { format } from 'date-fns'
import { RefreshCw, ArrowDown } from 'lucide-react'
import { fetchConsultingStatusEvents, fetchLeads, type ConsultingStatusEvent } from '../lib/dataService'
import { useAutoDataRefresh } from '../lib/appRefresh'
import type { LeadRecord } from '../types'
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid,
  Tooltip, ResponsiveContainer, Cell
} from 'recharts'
import DataUpdatedAt from '../components/DataUpdatedAt'
import clsx from 'clsx'
import { buildLeadJourneys } from '../lib/leadMetrics'
import { buildVisitMilestones, latestVisitByPhone } from '../lib/visitMetrics'

const CHANNELS = ['naver','google','meta','youtube','viral','danggeun','kakao_search','kakao_moment','chatgpt','direct','tu_albarich','tu_youtube','tu_danggeun','hugreen_danggeun','hugreen_mail','ezpz','inbound_call','etc'] as const
const CHANNEL_LABELS: Record<string, string> = {
  naver:'네이버', google:'구글', meta:'메타', youtube:'유튜브', viral:'바이럴', danggeun:'당근', direct:'홈페이지 직접유입',
  kakao_search:'카카오 검색광고', kakao_moment:'카카오모먼트', chatgpt:'Chat-GPT',
  tu_albarich:'TU-알바리치', tu_youtube:'TU-유튜브', tu_danggeun:'TU-당근',
  hugreen_danggeun:'휴그린-당근', hugreen_mail:'휴그린-메일', ezpz:'EZPZ', inbound_call:'인바운드-인입콜', etc:'기타'
}
const CHANNEL_COLORS: Record<string, string> = {
  naver:'#03C75A', google:'#4285F4', meta:'#1877F2', youtube:'#FF0000', viral:'#7C3AED', danggeun:'#FF6F0F', kakao_search:'#FEE500', kakao_moment:'#111827', chatgpt:'#10A37F', direct:'#64748B',
  tu_albarich:'#0EA5E9', tu_youtube:'#EF4444', tu_danggeun:'#F97316',
  hugreen_danggeun:'#22C55E', hugreen_mail:'#14B8A6', ezpz:'#8B5CF6', inbound_call:'#334155', etc:'#94A3B8'
}

function formatRateLabel(numerator: number, denominator: number) {
  if (denominator <= 0) return '-'
  return `${((numerator / denominator) * 100).toFixed(1)}%`
}

export default function FunnelPage() {
  const [leads, setLeads] = useState<LeadRecord[]>([])
  const [statusEvents, setStatusEvents] = useState<ConsultingStatusEvent[]>([])
  const [loading, setLoading] = useState(true)
  const [filterChannel, setFilterChannel] = useState<string>('all')
  const [selectedMonth, setSelectedMonth] = useState(format(new Date(), 'yyyy-MM'))

  async function load() {
    setLoading(true)
    const [l, events] = await Promise.all([fetchLeads(), fetchConsultingStatusEvents()])
    startTransition(() => {
      setLeads(l)
      setStatusEvents(events)
    })
    setLoading(false)
  }

  useEffect(() => { load() }, [])
  useAutoDataRefresh(load)
  const isThisMonth = selectedMonth === format(new Date(), 'yyyy-MM')
  const monthLabel = isThisMonth ? '이번달 DB 전환 흐름' : `${selectedMonth} DB 전환 흐름`

  const journeys = useMemo(() => buildLeadJourneys(leads), [leads])
  const monthJourneys = useMemo(
    () => journeys.filter(journey => journey.lead.date.startsWith(selectedMonth)),
    [journeys, selectedMonth],
  )
  const filtered = filterChannel === 'all'
    ? monthJourneys
    : monthJourneys.filter(journey => journey.lead.channel === filterChannel)

  const visitByPhone = useMemo(
    () => latestVisitByPhone(buildVisitMilestones(statusEvents)),
    [statusEvents],
  )
  const hasVisit = (phone: string) => visitByPhone.has(phone)
  const retarget = filtered.filter(journey => journey.stage === 'retarget' && !hasVisit(journey.lead.phone)).length
  const firstTotal = filtered.filter(journey => journey.stage === 'first' && !hasVisit(journey.lead.phone)).length
  const secondTotal = filtered.filter(journey => journey.stage === 'second' && !hasVisit(journey.lead.phone)).length
  const thirdTotal = filtered.filter(journey => hasVisit(journey.lead.phone)).length
  const afterEstimateThird = filtered.filter(journey => visitByPhone.get(journey.lead.phone)?.path === 'after_estimate').length
  const afterConsultationThird = filtered.filter(journey => visitByPhone.get(journey.lead.phone)?.path === 'after_consultation').length
  const unknownThird = thirdTotal - afterEstimateThird - afterConsultationThird
  const convertedSecond = filtered.filter(journey => journey.secondType === 'estimate_to_consult').length
  const directSecond = filtered.filter(journey => journey.secondType === 'direct_consult').length
  const total = retarget + firstTotal + secondTotal + thirdTotal

  const funnelSteps = [
    { label: '리타겟 DB', count: retarget, color: '#7c3aed', light: 'bg-violet-50 border-violet-200 text-violet-700' },
    { label: '1차 DB', count: firstTotal, color: '#2563eb', light: 'bg-blue-50 border-blue-200 text-blue-700' },
    { label: '2차 DB', count: secondTotal, color: '#059669', light: 'bg-emerald-50 border-emerald-200 text-emerald-700' },
    { label: '3차 DB (방문상담)', count: thirdTotal, color: '#0891b2', light: 'bg-cyan-50 border-cyan-200 text-cyan-700' },
  ]

  // Channel funnel data
  const channelFunnelData = CHANNELS.map(ch => ({
    name: CHANNEL_LABELS[ch],
    ch,
    retarget: monthJourneys.filter(journey => journey.lead.channel === ch && journey.stage === 'retarget' && !hasVisit(journey.lead.phone)).length,
    first: monthJourneys.filter(journey => journey.lead.channel === ch && journey.stage === 'first' && !hasVisit(journey.lead.phone)).length,
    second: monthJourneys.filter(journey => journey.lead.channel === ch && journey.stage === 'second' && !hasVisit(journey.lead.phone)).length,
    third: monthJourneys.filter(journey => journey.lead.channel === ch && hasVisit(journey.lead.phone)).length,
  }))

  const f2s = formatRateLabel(convertedSecond, firstTotal + convertedSecond)
  const finalSecondShare = formatRateLabel(secondTotal, total)
  const s2t = formatRateLabel(afterConsultationThird, secondTotal + afterConsultationThird)

  return (
    <div className="p-4 md:p-6 space-y-6">
      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div>
          <h1 className="text-lg font-bold text-slate-800">퍼널 분석</h1>
          <p className="text-xs text-slate-500 mt-0.5">{monthLabel}</p>
        </div>
        <div className="flex w-full flex-wrap items-center gap-2 md:w-auto md:justify-end">
          <input
            type="month"
            value={selectedMonth}
            onChange={(e) => setSelectedMonth(e.target.value)}
            className="h-9 min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-700 sm:flex-none"
          />
          <button onClick={() => setSelectedMonth(format(new Date(), 'yyyy-MM'))} className="btn-secondary">이번달</button>
          <select
            value={filterChannel}
            onChange={e => setFilterChannel(e.target.value)}
            className="h-9 min-w-0 flex-1 text-xs border border-slate-200 rounded-lg px-3 bg-white text-slate-700 focus:outline-none focus:ring-2 focus:ring-blue-500 sm:flex-none"
          >
            <option value="all">전체 채널</option>
            {CHANNELS.map(ch => <option key={ch} value={ch}>{CHANNEL_LABELS[ch]}</option>)}
          </select>
          <DataUpdatedAt />
          <button onClick={load} className="btn-secondary shrink-0">
            <RefreshCw size={13} className={clsx(loading && 'animate-spin')} /> 새로고침
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Funnel visual */}
        <div className="card p-6 flex flex-col items-center gap-2">
          <p className="text-xs font-semibold text-slate-600 self-start mb-2">전환 퍼널</p>
          {funnelSteps.map(({ label, count, color, light }, i) => {
            const pct = total > 0 ? Math.round(count / total * 100) : 0
            const width = 100 - (i * 15)
            return (
              <div key={label} className="w-full flex flex-col items-center gap-1">
                {i > 0 && (
                  <div className="flex flex-col items-center gap-0.5 py-1">
                    <ArrowDown size={14} className="text-slate-300" />
                    <span className="text-[10px] text-slate-400">
                      {i === 1 ? '최종 단계 기준' : i === 2 ? `견적→상담 ${f2s}` : `상담→방문 ${s2t}`}
                    </span>
                  </div>
                )}
                <div
                  className={clsx('border rounded-xl px-4 py-3 flex items-center justify-between', light)}
                  style={{ width: `${width}%` }}
                >
                  <span className="text-xs font-semibold">{label}</span>
                  <span className="text-sm font-bold">{count}건</span>
                </div>
                <span className="text-[10px] text-slate-400">{pct}%</span>
              </div>
            )
          })}
          <div className="mt-4 pt-4 border-t border-slate-100 w-full space-y-1.5">
            <div className="flex justify-between text-xs text-slate-500">
              <span>최종 2차 DB 비중</span>
              <span className="font-semibold text-slate-700">{finalSecondShare}</span>
            </div>
            <div className="flex justify-between text-xs text-slate-500">
              <span>견적 후 상담 / 바로 상담</span>
              <span className="font-semibold text-slate-700">{convertedSecond}건 / {directSecond}건</span>
            </div>
            <div className="flex justify-between text-xs text-slate-500">
              <span>3차 진입경로</span>
              <span className="font-semibold text-slate-700">견적직행 {afterEstimateThird} · 상담후 {afterConsultationThird} · 미상 {unknownThird}</span>
            </div>
            <div className="flex justify-between text-xs text-slate-500">
              <span>총 DB</span>
              <span className="font-semibold text-slate-700">{total}건</span>
            </div>
          </div>
        </div>

        {/* Channel bar chart */}
        <div className="lg:col-span-2 card p-5">
          <p className="text-xs font-semibold text-slate-600 mb-4">매체별 DB 등급 분포</p>
          <div className="space-y-3 md:hidden">
            {channelFunnelData.filter(row => row.retarget + row.first + row.second + row.third > 0).map(row => <div key={row.ch} className="rounded-lg bg-slate-50 p-3">
              <div className="flex items-center justify-between"><span className="font-medium text-slate-700">{row.name}</span><span className="text-xs font-bold text-slate-700">{row.retarget + row.first + row.second + row.third}건</span></div>
              <div className="mt-2 grid grid-cols-4 gap-2 text-center text-xs">
                <div className="rounded bg-violet-50 py-1.5 text-violet-700">리타겟 {row.retarget}</div>
                <div className="rounded bg-blue-50 py-1.5 text-blue-700">1차 {row.first}</div>
                <div className="rounded bg-emerald-50 py-1.5 text-emerald-700">2차 {row.second}</div>
                <div className="rounded bg-cyan-50 py-1.5 text-cyan-700">3차 {row.third}</div>
              </div>
            </div>)}
          </div>
          <div className="hidden md:block">
            <ResponsiveContainer width="100%" height={280}>
              <BarChart data={channelFunnelData} margin={{ top: 4, right: 4, left: -10, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
                <XAxis dataKey="name" tick={{ fontSize: 11, fill: '#94a3b8' }} axisLine={false} tickLine={false} />
                <YAxis tick={{ fontSize: 11, fill: '#94a3b8' }} axisLine={false} tickLine={false} />
                <Tooltip
                  contentStyle={{ fontSize: 12, borderRadius: 8, border: '1px solid #e2e8f0' }}
                  formatter={(val: number, name: string) => [
                    `${val}건`,
                    name === 'retarget' ? '리타겟' : name === 'first' ? '1차 DB' : name === 'second' ? '2차 DB' : '3차 DB'
                  ]}
                />
                <Bar isAnimationActive={false} dataKey="retarget" stackId="a" fill="#7c3aed" radius={[0,0,0,0]} />
                <Bar isAnimationActive={false} dataKey="first" stackId="a" fill="#3b82f6" radius={[0,0,0,0]} />
                <Bar isAnimationActive={false} dataKey="second" stackId="a" fill="#10b981" />
                <Bar isAnimationActive={false} dataKey="third" stackId="a" fill="#06b6d4" radius={[4,4,0,0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
          <div className="flex gap-4 mt-2 justify-center">
            {[
              { label: '리타겟', color: '#7c3aed' },
              { label: '1차 DB', color: '#3b82f6' },
              { label: '2차 DB', color: '#10b981' },
              { label: '3차 DB', color: '#06b6d4' },
            ].map(({ label, color }) => (
              <div key={label} className="flex items-center gap-1.5">
                <div className="w-2 h-2 rounded-full" style={{ backgroundColor: color }} />
                <span className="text-xs text-slate-500">{label}</span>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Detailed funnel per channel */}
      <div className="card overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-100">
          <p className="text-xs font-semibold text-slate-700">매체별 퍼널 상세</p>
        </div>
        <div className="divide-y divide-slate-50 md:hidden">
          {channelFunnelData.filter(row => row.retarget + row.first + row.second + row.third > 0).map(row => <div key={row.ch} className="p-4">
            <div className="flex items-center justify-between"><span className="font-semibold text-slate-700">{row.name}</span><span className="text-xs text-slate-400">합계 {row.retarget + row.first + row.second + row.third}건</span></div>
            <div className="mt-2 flex items-center justify-between text-xs"><span className="text-violet-700">리타겟 {row.retarget}</span><span className="text-slate-300">→</span><span className="text-blue-700">1차 {row.first}</span><span className="text-slate-300">→</span><span className="text-emerald-700">2차 {row.second}</span><span className="text-slate-300">→</span><span className="text-cyan-700">3차 {row.third}</span></div>
          </div>)}
        </div>
        <div className="hidden overflow-auto md:block"><table className="w-full text-sm min-w-[760px]">
          <thead>
            <tr className="bg-slate-50 text-slate-500">
              <th className="text-left px-4 py-2.5 text-xs font-medium">매체</th>
              <th className="text-right px-4 py-2.5 text-xs font-medium text-violet-600">리타겟</th>
              <th className="text-center px-2 py-2.5 text-xs font-medium">→</th>
              <th className="text-right px-4 py-2.5 text-xs font-medium text-blue-600">1차 DB</th>
              <th className="text-center px-2 py-2.5 text-xs font-medium">→</th>
              <th className="text-right px-4 py-2.5 text-xs font-medium text-emerald-600">2차 DB</th>
              <th className="text-center px-2 py-2.5 text-xs font-medium">→</th>
              <th className="text-right px-4 py-2.5 text-xs font-medium text-cyan-600">3차 DB</th>
              <th className="text-right px-4 py-2.5 text-xs font-medium">합계</th>
              <th className="text-right px-4 py-2.5 text-xs font-medium">최종전환율</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-50">
            {channelFunnelData.map(({ name, ch, retarget, first, second, third }) => {
              const tot = retarget + first + second + third
              const finalRate = formatRateLabel(third, second + third)
              return (
                <tr key={ch} className="hover:bg-slate-50/60">
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-2">
                      <div className="w-2 h-2 rounded-full" style={{ backgroundColor: CHANNEL_COLORS[ch] }} />
                      <span className="font-medium text-slate-700">{name}</span>
                    </div>
                  </td>
                  <td className="px-4 py-3 text-right font-medium text-violet-700">{retarget}</td>
                  <td className="px-2 py-3 text-center text-slate-300 text-xs">↓</td>
                  <td className="px-4 py-3 text-right font-medium text-blue-700">{first}</td>
                  <td className="px-2 py-3 text-center text-slate-300 text-xs">↓</td>
                  <td className="px-4 py-3 text-right font-medium text-emerald-700">{second}</td>
                  <td className="px-2 py-3 text-center text-slate-300 text-xs">↓</td>
                  <td className="px-4 py-3 text-right font-medium text-cyan-700">{third}</td>
                  <td className="px-4 py-3 text-right font-bold text-slate-800">{tot}</td>
                  <td className="px-4 py-3 text-right">
                    <div className="flex flex-col items-end gap-0.5">
                      <span className="text-xs font-semibold text-slate-700">{finalRate}</span>
                      {retarget > 0 && (
                        <span className="text-[10px] text-slate-400">3차 {third} / 2차도달 {second + third}</span>
                      )}
                    </div>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table></div>
      </div>
    </div>
  )
}
