import type { ConsultingStatusEvent } from './dataService'

export type VisitPath = 'after_estimate' | 'after_consultation' | 'unknown'

export type VisitMilestone = ConsultingStatusEvent & {
  path: VisitPath
}

export const VISIT_PATH_LABELS: Record<VisitPath, string> = {
  after_estimate: '알림톡 무료방문상담 신청',
  after_consultation: '상담신청 후 방문신청',
  unknown: '이전 경로 확인 불가',
}

type PathHistory = {
  hasEstimate: boolean
  hasConsultation: boolean
}

const milestoneCache = new WeakMap<ConsultingStatusEvent[], VisitMilestone[]>()
const latestVisitCache = new WeakMap<VisitMilestone[], Map<string, VisitMilestone>>()

function normalizeStatus(value: string) {
  return String(value || '').toLowerCase().replace(/[^0-9a-z가-힣]/g, '')
}

function eventTime(event: ConsultingStatusEvent) {
  const normalized = String(event.registeredAt || event.date || '').replace(/[./]/g, '-').replace(/\s+/g, ' ').trim()
  const parsed = new Date(normalized.includes('T') ? normalized : normalized.replace(' ', 'T')).getTime()
  return Number.isFinite(parsed) ? parsed : new Date(`${event.date}T00:00:00`).getTime()
}

function isVisit(status: string) {
  return normalizeStatus(status) === '로켓방문요청'
}

function isEstimate(status: string) {
  return normalizeStatus(status) === '로켓견적확인'
}

function isConsultation(status: string) {
  const normalized = normalizeStatus(status)
  return normalized === '로켓요청' || normalized === '로켓상담요청' || normalized === '상담요청'
}

export function buildVisitMilestones(events: ConsultingStatusEvent[]): VisitMilestone[] {
  const cached = milestoneCache.get(events)
  if (cached) return cached

  const seen = new Set<string>()
  const ordered = events
    .filter(event => {
      const key = `${event.phone}|${event.consultingNumber}|${normalizeStatus(event.status)}|${event.registeredAt}|${event.date}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .sort((a, b) => eventTime(a) - eventTime(b) || a.sequence - b.sequence)

  const consultingHistory = new Map<string, PathHistory>()
  const phoneHistory = new Map<string, PathHistory>()
  const milestones: VisitMilestone[] = []

  ordered.forEach(event => {
    const consulting = event.consultingNumber ? consultingHistory.get(event.consultingNumber) : undefined
    const phone = phoneHistory.get(event.phone)

    if (isVisit(event.status)) {
      const history = consulting && (consulting.hasEstimate || consulting.hasConsultation) ? consulting : phone
      // 견적확인 이력이 있으면 알림톡의 무료방문상담 경로를 우선한다.
      const path: VisitPath = history?.hasEstimate
        ? 'after_estimate'
        : history?.hasConsultation
          ? 'after_consultation'
          : 'unknown'
      milestones.push({ ...event, path })
    }

    const estimate = isEstimate(event.status)
    const consultation = isConsultation(event.status)
    if (!estimate && !consultation) return

    if (event.consultingNumber) {
      const history = consulting || { hasEstimate: false, hasConsultation: false }
      history.hasEstimate ||= estimate
      history.hasConsultation ||= consultation
      consultingHistory.set(event.consultingNumber, history)
    }

    const history = phone || { hasEstimate: false, hasConsultation: false }
    history.hasEstimate ||= estimate
    history.hasConsultation ||= consultation
    phoneHistory.set(event.phone, history)
  })

  milestoneCache.set(events, milestones)
  return milestones
}

export function latestVisitByPhone(milestones: VisitMilestone[]) {
  const cached = latestVisitCache.get(milestones)
  if (cached) return cached

  const map = new Map<string, VisitMilestone>()
  milestones.forEach(milestone => {
    const current = map.get(milestone.phone)
    if (!current || eventTime(milestone) > eventTime(current) || (eventTime(milestone) === eventTime(current) && milestone.sequence > current.sequence)) {
      map.set(milestone.phone, milestone)
    }
  })
  latestVisitCache.set(milestones, map)
  return map
}
