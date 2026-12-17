// src/lib/dataService.ts
// Google Sheets 연동형 데이터 서비스
// - 1차DB 파일(파일명: 컨설팅UTM 포함) 업로드 → FIRST_DB_RAW + DASHBOARD_LEADS 저장
// - 2차DB 파일(파일명: 컨설팅리스트 포함) 업로드 → SECOND_DB_RAW + DASHBOARD_LEADS 저장
// - 중복 방지는 프론트 + Apps Script 양쪽에서 처리
// - 채널 판별은 utm_source/source/유입경로 우선, params는 매체 판별에 사용하지 않음

import type { LeadRecord, AdSpend, DBTier, Channel, SourceKind, ProjectRecord, ProjectStatus } from '../types'
import { normalizeDate, normalizeOptionalDate, normalizePhone, normalizeChannel, inferChannelStrict, inferSubChannel } from './excelParser'
import { SHEET_API_URL } from './apiConfig'
import { getAuthToken, requestAuthRecheck } from './auth'

// TODO: Apps Script 배포 후 웹앱 URL을 여기에 붙여넣으세요.
// 예: const SHEET_API_URL = 'https://script.google.com/macros/s/AKfycbxxxx/exec'
type SheetType = 'leads' | 'adSpend' | 'firstRaw' | 'secondRaw' | 'mapping' | 'kpiTargets' | 'projects' | 'dashboardContracts'
type PostSheetType = Exclude<SheetType, 'mapping' | 'dashboardContracts'> | 'adSpendReplace' | 'projectsReplace' | 'leadCorrections'
export type MappingRow = { raw: string; channel: Channel; subChannel: string }
export type KpiTarget = {
  month: string
  minDaily: number
  stretchDaily: number
  targetCpl?: number
  updatedBy?: string
  updatedAt?: string
}
const EXCLUDED_LEAD_STATUSES = new Set(['invalid', 'test', 'duplicate', 'deleted'])
type ManagementDataType = 'consultings' | 'consulting-utms' | 'projects'
type ManagementSnapshotKey = ManagementDataType | 'derived:leads' | 'derived:status-events' | 'derived:dashboard-contracts'
const MANAGEMENT_API_ENABLED = String(import.meta.env.VITE_MANAGEMENT_API_ENABLED ?? 'true').toLowerCase() !== 'false'
const MANAGEMENT_CACHE_TTL_MS = 60_000
const MANAGEMENT_SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60_000
const MANAGEMENT_SNAPSHOT_DB = 'ieum-management-cache-v1'
const MANAGEMENT_SNAPSHOT_STORE = 'snapshots'
const MANAGEMENT_DERIVED_SNAPSHOT_VERSION = 4
const MANAGEMENT_RAW_SNAPSHOT_VERSION = 2
const managementCache = new Map<ManagementDataType, { expires: number; data?: any[]; promise?: Promise<any[]> }>()
let managementSyncPromise: Promise<boolean> | null = null
let managementSyncedAt = 0
let managementSnapshotDbPromise: Promise<IDBDatabase | null> | null = null
let managementRevisionCache: { expires: number; value?: string; promise?: Promise<string> } | null = null
let computedLeads: LeadRecord[] | null = null
let computedLeadsPromise: Promise<LeadRecord[]> | null = null
let computedRichLeads: LeadRecord[] | null = null
let computedRichLeadsPromise: Promise<LeadRecord[]> | null = null
let computedRawLeads: LeadRecord[] | null = null
let computedRawLeadsPromise: Promise<LeadRecord[]> | null = null
let computedStatusEvents: ConsultingStatusEvent[] | null = null
let computedStatusEventsPromise: Promise<ConsultingStatusEvent[]> | null = null
let computedProjects: ProjectRecord[] | null = null
let computedProjectsPromise: Promise<ProjectRecord[]> | null = null
let computedDashboardContracts: DashboardContractDaily[] | null = null
let computedDashboardContractsPromise: Promise<DashboardContractDaily[]> | null = null
let computedDataGeneration = 0
const SHEET_CACHE_TTL_MS = 5 * 60_000
const PERSISTED_SHEET_CACHE_TTL_MS = 10 * 60_000
const PERSISTED_SHEET_TYPES = new Set<SheetType>(['leads', 'adSpend', 'mapping', 'kpiTargets', 'projects'])
const PERSISTED_UPDATED_AT_KEY = 'ieum:data-updated-at'
const sheetCache = new Map<SheetType, { expires: number; data?: any[]; promise?: Promise<any[]> }>()
export const DATA_UPDATED_EVENT = 'ieum:data-updated'
let updatedAtCache: { expires: number; value: string } | null = null
let updatedAtPromise: Promise<string> | null = null

type PersistedManagementSnapshot = {
  type: ManagementSnapshotKey
  savedAt: number
  data: any[]
  schemaVersion?: number
  cursor?: string
}

function isDerivedManagementSnapshot(type: ManagementSnapshotKey) {
  return String(type).startsWith('derived:')
}

function openManagementSnapshotDb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || !window.indexedDB) return Promise.resolve(null)
  if (managementSnapshotDbPromise) return managementSnapshotDbPromise
  managementSnapshotDbPromise = new Promise(resolve => {
    const request = window.indexedDB.open(MANAGEMENT_SNAPSHOT_DB, 1)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(MANAGEMENT_SNAPSHOT_STORE)) {
        db.createObjectStore(MANAGEMENT_SNAPSHOT_STORE, { keyPath: 'type' })
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => resolve(null)
    request.onblocked = () => resolve(null)
  })
  return managementSnapshotDbPromise
}

async function readManagementSnapshot(type: ManagementSnapshotKey): Promise<PersistedManagementSnapshot | null> {
  try {
    const db = await openManagementSnapshotDb()
    if (!db) return null
    return await new Promise(resolve => {
      const request = db.transaction(MANAGEMENT_SNAPSHOT_STORE, 'readonly').objectStore(MANAGEMENT_SNAPSHOT_STORE).get(type)
      request.onsuccess = () => {
        const snapshot = request.result as PersistedManagementSnapshot | undefined
        if (
          !snapshot ||
          !Array.isArray(snapshot.data) ||
          Date.now() - Number(snapshot.savedAt || 0) > MANAGEMENT_SNAPSHOT_MAX_AGE_MS ||
          (isDerivedManagementSnapshot(type) && snapshot.schemaVersion !== MANAGEMENT_DERIVED_SNAPSHOT_VERSION) ||
          (!isDerivedManagementSnapshot(type) && snapshot.schemaVersion !== MANAGEMENT_RAW_SNAPSHOT_VERSION)
        ) {
          resolve(null)
          return
        }
        resolve(snapshot)
      }
      request.onerror = () => resolve(null)
    })
  } catch {
    return null
  }
}

function revisionFromSyncStates(states: any[]) {
  return states
    .map(state => `${String(state?.endpoint || '')}:${String(state?.data_revision || state?.last_source_updated_at || '')}`)
    .filter(value => !value.startsWith(':'))
    .sort()
    .join('|')
}

async function fetchManagementRevision() {
  const now = Date.now()
  if (managementRevisionCache?.value && managementRevisionCache.expires > now) return managementRevisionCache.value
  if (managementRevisionCache?.promise) return managementRevisionCache.promise

  const promise = (async () => {
    const response = await fetch('/api/management-data?type=sync-status', {
      headers: { Authorization: `Bearer ${getAuthToken()}` },
    })
    const body = await response.json().catch(() => null)
    if (response.status === 401) requestAuthRecheck()
    if (!response.ok || !body?.success || !Array.isArray(body?.data)) {
      throw new Error(body?.message || body?.error || `management revision ${response.status}`)
    }
    return revisionFromSyncStates(body.data)
  })()

  managementRevisionCache = { expires: now + MANAGEMENT_CACHE_TTL_MS, promise }
  try {
    const value = await promise
    managementRevisionCache = { expires: Date.now() + MANAGEMENT_CACHE_TTL_MS, value }
    return value
  } catch (error) {
    managementRevisionCache = null
    throw error
  }
}

async function writeManagementSnapshot(type: ManagementSnapshotKey, data: any[], cursor = '') {
  try {
    const db = await openManagementSnapshotDb()
    if (!db) return
    const snapshotCursor = isDerivedManagementSnapshot(type)
      ? cursor || await fetchManagementRevision().catch(() => '')
      : cursor
    await new Promise<void>(resolve => {
      const transaction = db.transaction(MANAGEMENT_SNAPSHOT_STORE, 'readwrite')
      transaction.objectStore(MANAGEMENT_SNAPSHOT_STORE).put({
        type,
        savedAt: Date.now(),
        data,
        schemaVersion: isDerivedManagementSnapshot(type) ? MANAGEMENT_DERIVED_SNAPSHOT_VERSION : MANAGEMENT_RAW_SNAPSHOT_VERSION,
        cursor: snapshotCursor,
      } satisfies PersistedManagementSnapshot)
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => resolve()
      transaction.onabort = () => resolve()
    })
  } catch {}
}

async function readDerivedSnapshot<T>(type: ManagementSnapshotKey): Promise<T[] | null> {
  if (Date.now() - managementSyncedAt <= 5_000) return null
  const snapshot = await readManagementSnapshot(type)
  if (!snapshot?.data.length) return null
  const revision = await fetchManagementRevision().catch(() => '')
  if (revision && snapshot.cursor !== revision) return null
  void ensureManagementSynced().catch(error => {
    console.warn(`[management API sync deferred] ${type}:`, error)
  })
  return snapshot.data as T[]
}

function notifyDataUpdated() {
  clearComputedDataCache()
  updatedAtCache = null
  window.dispatchEvent(new Event(DATA_UPDATED_EVENT))
}

function clearComputedDataCache() {
  computedDataGeneration += 1
  computedLeads = null
  computedLeadsPromise = null
  computedRichLeads = null
  computedRichLeadsPromise = null
  computedRawLeads = null
  computedRawLeadsPromise = null
  computedStatusEvents = null
  computedStatusEventsPromise = null
  computedProjects = null
  computedProjectsPromise = null
  computedDashboardContracts = null
  computedDashboardContractsPromise = null
}

function clearSheetCache() {
  sheetCache.clear()
  managementCache.clear()
  clearComputedDataCache()
  clearPersistedSheetCache()
}

async function ensureManagementSynced(forceFull = false) {
  if (!MANAGEMENT_API_ENABLED || (!forceFull && Date.now() - managementSyncedAt < MANAGEMENT_CACHE_TTL_MS)) return false
  if (managementSyncPromise) {
    const changed = await managementSyncPromise
    if (!forceFull) return changed
  }

  managementSyncPromise = (async () => {
    let completed = false
    let changed = false
    for (let attempt = 0; attempt < 8 && !completed; attempt += 1) {
      const response = await fetch(`/api/management-sync${forceFull ? '?full=1' : ''}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${getAuthToken()}` },
      })
      const body = await response.json().catch(() => null)
      if (response.status === 401 || response.status === 403) requestAuthRecheck()
      if (response.status === 409) {
        await new Promise(resolve => window.setTimeout(resolve, 2000))
        continue
      }
      if (!response.ok || !body?.success) {
        throw new Error(body?.message || body?.error || `management sync ${response.status}`)
      }
      changed = Array.isArray(body.results) && body.results.some((result: any) => Number(result?.rows || 0) > 0)
      completed = true
    }
    if (!completed) throw new Error('management sync is busy')
    managementSyncedAt = Date.now()
    managementCache.clear()
    managementRevisionCache = null
    if (changed) {
      clearComputedDataCache()
      notifyDataUpdated()
    }
    return changed
  })().finally(() => {
    managementSyncPromise = null
  })

  return managementSyncPromise
}

export async function syncManagementData(forceFull = false) {
  return ensureManagementSynced(forceFull)
}

async function getManagementRows(type: ManagementDataType): Promise<any[]> {
  if (!MANAGEMENT_API_ENABLED) throw new Error('management API disabled')
  const now = Date.now()
  const cached = managementCache.get(type)
  if (cached?.data && cached.expires > now) return cached.data
  if (cached?.promise) return cached.promise

  const promise = (async () => {
    const syncedRecently = Date.now() - managementSyncedAt <= 5_000
    const persisted = await readManagementSnapshot(type)
    if (persisted?.data.length && !syncedRecently) {
      managementCache.set(type, { expires: Date.now() + MANAGEMENT_CACHE_TTL_MS, data: persisted.data })
      void ensureManagementSynced().catch(error => {
        console.warn(`[management API sync deferred] ${type}:`, error)
      })
      return persisted.data
    }

    const pageSize = 2000
    const loadPage = async (offset: number, includeTotal = false, syncedAfter = '') => {
      const query = new URLSearchParams({
        type,
        limit: String(pageSize),
        offset: String(offset),
        includeTotal: includeTotal ? '1' : '0',
      })
      if (syncedAfter) query.set('syncedAfter', syncedAfter)
      const response = await fetch(`/api/management-data?${query.toString()}`, {
        headers: { Authorization: `Bearer ${getAuthToken()}` },
      })
      const body = await response.json().catch(() => null)
      if (response.status === 401) requestAuthRecheck()
      if (!response.ok || !body?.success || !Array.isArray(body?.data)) {
        throw new Error(body?.message || body?.error || `management data ${response.status}`)
      }
      return body
    }

    const loadStoredRows = async (syncedAfter = '') => {
      const first = await loadPage(0, true, syncedAfter)
      const total = Number(first.page?.total || first.data.length)
      const offsets: number[] = []
      for (let offset = pageSize; offset < total; offset += pageSize) offsets.push(offset)
      const rest: any[] = []
      for (let index = 0; index < offsets.length; index += 2) {
        const batch = offsets.slice(index, index + 2)
        rest.push(...await Promise.all(batch.map(offset => loadPage(offset, false, syncedAfter))))
      }
      const data = [first, ...rest].flatMap(page => page.data) as any[]
      const cursor = data.reduce((latest, row) => {
        const value = String(row?.__managementSyncedAt || '')
        return value && (!latest || value > latest) ? value : latest
      }, syncedAfter)
      return { data, cursor }
    }

    if (persisted?.data.length && persisted.cursor) {
      const delta = await loadStoredRows(persisted.cursor)
      const merged = new Map<string, any>()
      persisted.data.forEach((row: any, index: number) => {
        const key = String(row?.__managementRecordKey || `legacy:${index}`)
        merged.set(key, row)
      })
      delta.data.forEach((row: any, index: number) => {
        const key = String(row?.__managementRecordKey || `delta:${index}`)
        merged.set(key, row)
      })
      const data = Array.from(merged.values())
      const cursor = delta.cursor || persisted.cursor
      managementCache.set(type, { expires: Date.now() + MANAGEMENT_CACHE_TTL_MS, data })
      void writeManagementSnapshot(type, data, cursor)
      return data
    }

    let loaded = await loadStoredRows()
    let data = loaded.data
    if (!data.length) {
      // 새 운영 저장소의 최초 진입만 전체 동기화를 기다린다.
      await ensureManagementSynced()
      loaded = await loadStoredRows()
      data = loaded.data
    } else {
      // 평상시에는 마지막 정상 저장본을 즉시 표시하고 최신화는 뒤에서 수행한다.
      void ensureManagementSynced().catch(error => {
        console.warn(`[management API sync deferred] ${type}:`, error)
      })
    }
    managementCache.set(type, { expires: Date.now() + MANAGEMENT_CACHE_TTL_MS, data })
    void writeManagementSnapshot(type, data, loaded.cursor)
    return data
  })()

  managementCache.set(type, { expires: now + MANAGEMENT_CACHE_TTL_MS, promise })
  try {
    return await promise
  } catch (error) {
    managementCache.delete(type)
    throw error
  }
}

async function tryManagementRows(type: ManagementDataType): Promise<any[] | null> {
  if (!MANAGEMENT_API_ENABLED) return null
  try {
    const rows = await getManagementRows(type)
    return rows.length ? rows : null
  } catch (error) {
    console.error(`[management API fallback] ${type}:`, error)
    return null
  }
}

function invalidateSheetCache(...types: SheetType[]) {
  if (!types.length) {
    clearSheetCache()
    return
  }
  types.forEach(type => {
    sheetCache.delete(type)
    removePersistedSheetCache(type)
  })
}

function persistedSheetCacheKey(type: SheetType) {
  return `ieum:sheet-cache:${type}`
}

function readPersistedSheetCache(type: SheetType, options: { allowExpired?: boolean } = {}) {
  if (!PERSISTED_SHEET_TYPES.has(type) || typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(persistedSheetCacheKey(type))
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!parsed?.expires || !Array.isArray(parsed.data)) {
      window.localStorage.removeItem(persistedSheetCacheKey(type))
      return null
    }
    if (parsed.expires <= Date.now() && !options.allowExpired) return null
    return parsed.data as any[]
  } catch {
    return null
  }
}

function writePersistedSheetCache(type: SheetType, data: any[]) {
  if (!PERSISTED_SHEET_TYPES.has(type) || typeof window === 'undefined') return
  try {
    window.localStorage.setItem(persistedSheetCacheKey(type), JSON.stringify({
      expires: Date.now() + PERSISTED_SHEET_CACHE_TTL_MS,
      data,
    }))
  } catch {
    removePersistedSheetCache(type)
  }
}

function removePersistedSheetCache(type: SheetType) {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.removeItem(persistedSheetCacheKey(type))
  } catch {}
}

function clearPersistedSheetCache() {
  if (typeof window === 'undefined') return
  PERSISTED_SHEET_TYPES.forEach(removePersistedSheetCache)
}

function readPersistedUpdatedAt() {
  if (typeof window === 'undefined') return ''
  try {
    return window.localStorage.getItem(PERSISTED_UPDATED_AT_KEY) || ''
  } catch {
    return ''
  }
}

function writePersistedUpdatedAt(value: string) {
  if (!value || typeof window === 'undefined') return
  try {
    window.localStorage.setItem(PERSISTED_UPDATED_AT_KEY, value)
  } catch {}
}

function cacheTypesForPost(type: PostSheetType): SheetType[] {
  if (type === 'leads' || type === 'leadCorrections') return ['leads']
  if (type === 'firstRaw') return ['firstRaw']
  if (type === 'secondRaw') return ['secondRaw']
  if (type === 'adSpend' || type === 'adSpendReplace') return ['adSpend']
  if (type === 'projects' || type === 'projectsReplace') return ['projects', 'dashboardContracts']
  if (type === 'kpiTargets') return ['kpiTargets']
  return []
}

function handleDataError(data: any) {
  if (data?.error === 'unauthorized') {
    requestAuthRecheck()
    throw new Error('인증 상태를 다시 확인하고 있습니다. 잠시 후 새로고침해주세요.')
  }
  if (data?.error) throw new Error(data.error)
}

function currentMenu() {
  return window.location.pathname || '/dashboard'
}

export function invalidateDataCache() {
  clearSheetCache()
}

export function clearClientDataCache() {
  clearSheetCache()
  updatedAtCache = null
  updatedAtPromise = null
  try {
    window.localStorage.removeItem(PERSISTED_UPDATED_AT_KEY)
    window.sessionStorage.removeItem('ieum-db-manage-leads')
    window.sessionStorage.removeItem('ieum-db-manage-mappings')
  } catch {}
}

function makeId(prefix = 'id') {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
}

function inRange(date: string, startDate?: string, endDate?: string) {
  if (startDate && date < startDate) return false
  if (endDate && date > endDate) return false
  return true
}

function tierRank(tier: DBTier) {
  if (tier === 'second' || tier === 'second_reentry') return 3
  if (tier === 'first' || tier === 'first_reentry') return 2
  return 1
}

function baseTier(tier: DBTier): DBTier {
  if (tier === 'first_reentry') return 'first'
  if (tier === 'second_reentry') return 'second'
  return tier
}

function reentryTier(tier: DBTier): DBTier {
  if (tier === 'first') return 'first_reentry'
  if (tier === 'second') return 'second_reentry'
  return tier
}

function explicitConsultingStatusTier(lead: LeadRecord): DBTier | '' {
  const tier = String((lead as any).consultingStatusTier || '').trim()
  return tier === 'first' || tier === 'second' || tier === 'retarget' ? tier : ''
}

function isWeakChannel(ch?: Channel) {
  return !ch || ch === 'etc' || ch === 'direct'
}

function chooseAttribution(prev: LeadRecord, next: LeadRecord): Channel {
  // 2차DB가 홈페이지/direct로 찍힌 경우, 같은 연락처의 1차DB 매체를 승계
  if (next.dbTier === 'second' && isWeakChannel(next.channel) && !isWeakChannel(prev.channel)) return prev.channel
  if (!isWeakChannel(next.channel)) return next.channel
  if (!isWeakChannel(prev.channel)) return prev.channel
  return next.channel || prev.channel || 'etc'
}

function chooseSubChannel(prev: LeadRecord, next: LeadRecord, chosenChannel: Channel): string {
  let candidate = ''
  if (next.dbTier === 'second' && isWeakChannel(next.channel) && prev.subChannel) candidate = prev.subChannel
  else if (next.subChannel && next.channel === chosenChannel) candidate = next.subChannel
  else if (prev.subChannel && prev.channel === chosenChannel) candidate = prev.subChannel
  return sanitizeSubChannelForChannel(chosenChannel, candidate, { source: next.utm_source, sourceRaw: next.source_raw, medium: next.utm_medium, campaign: next.utm_campaign, content: next.utm_content, term: next.utm_term })
}

function normKey(v: unknown) {
  return String(v ?? '').toLowerCase().replace(/[\s_\-\/()\[\].]/g, '')
}

function pickCell(row: any, aliases: string[]) {
  for (const alias of aliases) {
    if (Object.prototype.hasOwnProperty.call(row, alias)) return row[alias]
  }
  const normalizedAliases = aliases.map(normKey)
  const foundKey = Object.keys(row || {}).find(key => normalizedAliases.includes(normKey(key)))
  return foundKey ? row[foundKey] : ''
}

function isDirectSalesText(v: unknown) {
  const key = normKey(v)
  return key.includes('직접영업') || key.includes('directsales')
}

function firstText(...values: unknown[]) {
  for (const value of values) {
    const text = String(value ?? '').trim()
    if (text) return text
  }
  return ''
}

function sourceRawFromRow(row: any) {
  const raw = row?.rawData || {}
  const consultingType = firstText(
    row?.consultingType, row?.consulting_type, row?.['컨설팅 타입'], row?.컨설팅타입, row?.['상담 타입'], row?.상담타입,
    raw?.consultingType, raw?.consulting_type, raw?.['컨설팅 타입'], raw?.컨설팅타입, raw?.['상담 타입'], raw?.상담타입,
  )
  const route = firstText(
    row?.source_raw, row?.sourceRaw, row?.['유입경로 원본'], row?.['유입 경로 원본'], row?.유입경로, row?.['유입 경로'],
    row?.유입매체, row?.['유입 매체'], row?.광고매체, row?.['광고 매체'], row?.source, row?._parsed_source_raw,
    raw?.source_raw, raw?.sourceRaw, raw?.['유입경로 원본'], raw?.['유입 경로 원본'], raw?.유입경로, raw?.['유입 경로'],
    raw?.유입매체, raw?.['유입 매체'], raw?.광고매체, raw?.['광고 매체'], raw?.source, raw?._parsed_source_raw,
    row?.subChannel, row?.상세매체, raw?.subChannel, raw?.상세매체,
  )
  return isDirectSalesText(consultingType) ? consultingType : (route || consultingType)
}

function normalizeMappingRow(row: any): MappingRow | null {
  const raw = String(row['원본값'] ?? row.raw ?? row.source ?? row.keyword ?? '').trim()
  if (!raw) return null
  const channel = normalizeChannel(row['최종매체'] ?? row.channel ?? row.finalChannel ?? '')
  const subChannel = String(row['상세매체'] ?? row.subChannel ?? row.detail ?? '').trim()
  return { raw, channel, subChannel }
}

function applyChannelMapping(input: {
  channel?: Channel
  subChannel?: string
  utm_source?: unknown
  source_raw?: unknown
  utm_medium?: unknown
  utm_campaign?: unknown
  utm_content?: unknown
  utm_term?: unknown
}, mappings: MappingRow[]): { channel: Channel; subChannel: string } {
  const explicitSubChannel = String(input.subChannel || '').trim()
  const explicitChannel = subChannelImpliesChannel(explicitSubChannel)
  const protectedChannels: Channel[] = ['tu_albarich', 'tu_youtube', 'tu_danggeun', 'hugreen_danggeun', 'hugreen_mail', 'ezpz', 'inbound_call', 'danggeun', 'chatgpt', 'direct']
  const inferredChannel = inferChannelStrict({ source: input.utm_source, sourceRaw: input.source_raw, medium: input.utm_medium, campaign: input.utm_campaign, content: input.utm_content, term: input.utm_term })
  // 관리시스템의 당근 UTM 코드는 daagn으로 들어온다. 이전의 '기타' 매핑보다
  // 원본 UTM 식별값을 우선해 기존 저장 행도 조회 즉시 당근으로 복구한다.
  if (inferredChannel === 'danggeun') {
    return { channel: 'danggeun', subChannel: '당근' }
  }
  // 과거에 기타로 저장된 신규 원본 코드도 조회 즉시 올바른 채널로 복구한다.
  if (inferredChannel === 'chatgpt' || inferredChannel === 'direct' || inferredChannel === 'ezpz') {
    return {
      channel: inferredChannel,
      subChannel: inferSubChannel({ channel: inferredChannel, source: input.utm_source, sourceRaw: input.source_raw, medium: input.utm_medium, campaign: input.utm_campaign, content: input.utm_content, term: input.utm_term }),
    }
  }
  if (input.channel && protectedChannels.includes(input.channel)) {
    return {
      channel: input.channel,
      subChannel: sanitizeSubChannelForChannel(input.channel, explicitSubChannel, {
        source: input.utm_source,
        sourceRaw: input.source_raw,
        medium: input.utm_medium,
        campaign: input.utm_campaign,
        content: input.utm_content,
        term: input.utm_term,
      }),
    }
  }
  if (explicitChannel && protectedChannels.includes(explicitChannel)) {
    return {
      channel: explicitChannel,
      subChannel: inferSubChannel({ channel: explicitChannel, source: input.utm_source, sourceRaw: explicitSubChannel || input.source_raw }),
    }
  }

  const candidates = [input.utm_source, input.source_raw, input.utm_medium, input.utm_campaign, input.utm_content, input.utm_term]
    .map(v => String(v ?? '').trim())
    .filter(Boolean)

  for (const c of candidates) {
    const ck = normKey(c)
    const found = mappings.find(m => {
      const mk = normKey(m.raw)
      return mk && (ck === mk || ck.includes(mk))
    })
    if (found) {
      const channel = found.channel !== 'etc' ? found.channel : (input.channel || 'etc')
      const subChannel = found.subChannel || input.subChannel || inferSubChannel({ channel, source: input.utm_source, sourceRaw: input.source_raw, medium: input.utm_medium, campaign: input.utm_campaign, content: input.utm_content, term: input.utm_term })
      return { channel, subChannel }
    }
  }

  const channel = inferChannelStrict({ source: input.utm_source, sourceRaw: input.source_raw, medium: input.utm_medium, campaign: input.utm_campaign, content: input.utm_content, term: input.utm_term })
  const finalChannel = channel !== 'etc' ? channel : (input.channel || 'etc')
  return {
    channel: finalChannel,
    subChannel: input.subChannel || inferSubChannel({ channel: finalChannel, source: input.utm_source, sourceRaw: input.source_raw, medium: input.utm_medium, campaign: input.utm_campaign, content: input.utm_content, term: input.utm_term }),
  }
}


function subChannelImpliesChannel(label?: string): Channel | '' {
  const t = String(label || '').toLowerCase().replace(/[\s_\-\/()\[\].]/g, '')
  if (!t) return ''
  if (t.includes('tu유튜브') || t.includes('tu유투브') || t.includes('tuyoutube')) return 'tu_youtube'
  if (t.includes('tu당근') || t.includes('tucarrot')) return 'tu_danggeun'
  if (t.includes('tu알바리치') || t.includes('tualbarich') || t === 'tu') return 'tu_albarich'
  if (t.includes('휴그린당근') || t.includes('hugreendanggeun')) return 'hugreen_danggeun'
  if (t.includes('휴그린메일') || t.includes('휴그린본사') || t.includes('hugreenmail')) return 'hugreen_mail'
  if (t === 'ezpz') return 'ezpz'
  if (t.includes('인바운드') || t.includes('인입콜')) return 'inbound_call'
  if (t.includes('네이버') || t.includes('naver') || t.includes('gfa') || t.includes('브랜드검색')) return 'naver'
  if (t.includes('구글') || t.includes('google') || t.includes('디맨드') || t.includes('demand') || t.includes('gdn')) return 'google'
  if (t.includes('메타') || t.includes('인스타') || t.includes('facebook') || t.includes('meta')) return 'meta'
  if (t.includes('유튜브') || t.includes('youtube')) return 'youtube'
  if (t.includes('바이럴') || t.includes('블로그') || t.includes('레뷰') || t.includes('카페')) return 'viral'
  if (t.includes('카카오검색') || t.includes('kakaosearch') || t.includes('kakaosa')) return 'kakao_search'
  if (t.includes('카카오모먼트') || t.includes('카카오모멘트') || t.includes('kakaomoment')) return 'kakao_moment'
  if (t.includes('카카오톡채널') || t.includes('카카오톡상담') || t.includes('kakaotalk')) return 'direct'
  if (t.includes('chatgpt') || t.includes('챗gpt') || t.includes('챗지피티') || t === 'gptad') return 'chatgpt'
  if (t.includes('홈페이지') || t.includes('직접유입') || t.includes('직접영업') || t.includes('다이렉트') || t.includes('direct')) return 'direct'
  if (t.includes('당근') || t.includes('carrot') || t.includes('karrot') || t.includes('daagn') || t.includes('daangn') || t.includes('danggeun')) return 'danggeun'
  return ''
}

function sanitizeSubChannelForChannel(channel: Channel, subChannel: string, context: { source?: unknown; sourceRaw?: unknown; medium?: unknown; campaign?: unknown; content?: unknown; term?: unknown }) {
  const implied = subChannelImpliesChannel(subChannel)
  if (implied && implied !== channel) {
    return inferSubChannel({ channel, source: context.source, sourceRaw: context.sourceRaw, medium: context.medium, campaign: context.campaign, content: context.content, term: context.term })
  }
  return subChannel || inferSubChannel({ channel, source: context.source, sourceRaw: context.sourceRaw, medium: context.medium, campaign: context.campaign, content: context.content, term: context.term })
}

function hasUsefulAttribution(lead: LeadRecord) {
  return !isWeakChannel(lead.channel) || Boolean(String((lead as any).source_raw || '').trim())
}

function hasUsefulLeadEnrichment(lead: LeadRecord) {
  return ['params', 'address', 'building', 'brand', 'pyeong', 'preferredVisitDate']
    .some((key) => Boolean(String((lead as any)[key] || '').trim()))
}

function shouldRefreshExistingAttribution(existing: LeadRecord, incoming: LeadRecord) {
  if (hasUsefulAttribution(incoming)) {
    if (isWeakChannel(existing.channel) && !isWeakChannel(incoming.channel)) return true
    if (!String((existing as any).source_raw || '').trim() && String((incoming as any).source_raw || '').trim()) return true
    if ((existing.subChannel || '기타') === '기타' && incoming.subChannel && incoming.subChannel !== '기타') return true
  }
  if (hasUsefulLeadEnrichment(incoming)) {
    if (!String((existing as any).params || '').trim() && String((incoming as any).params || '').trim()) return true
    if (!String((existing as any).address || '').trim() && String((incoming as any).address || '').trim()) return true
    if (!String((existing as any).building || '').trim() && String((incoming as any).building || '').trim()) return true
    if (!String((existing as any).brand || '').trim() && String((incoming as any).brand || '').trim()) return true
    if (!String((existing as any).pyeong || '').trim() && String((incoming as any).pyeong || '').trim()) return true
    if (!String((existing as any).preferredVisitDate || '').trim() && String((incoming as any).preferredVisitDate || '').trim()) return true
  }
  return false
}

function normalizeLead(row: any, index = 0, mappings: MappingRow[] = []): LeadRecord {
  const uploadedAt = String(row.uploadedAt ?? row.uploaded_at ?? row._uploadedAt ?? new Date().toISOString())
  const normalizedDate = normalizeDate(row.date ?? row.날짜 ?? row.등록일 ?? row.등록일시 ?? row.신청일 ?? row._parsed_date, new Date(uploadedAt))
  const stage = String(row.stage ?? row.dbTier ?? row.DB등급 ?? row.등급 ?? row._parsed_stage ?? 'retarget') as DBTier
  const phone = normalizePhone(row.phone ?? row.연락처 ?? row.휴대폰번호 ?? row['휴대폰 번호'] ?? row._parsed_phone ?? '')
  const consultingNumber = String(row.consultingNumber ?? row.consulting_number ?? row.consultingNo ?? row.consulting_no ?? row['컨설팅 번호'] ?? row['컨설팅번호'] ?? row._parsed_consultingNumber ?? '').trim()

  const utm_source = firstText(row.utm_source, row.utmSource, row.source, row.소스, row._parsed_utm_source)
  const utm_medium = firstText(row.utm_medium, row.utmMedium, row.medium, row.미디엄)
  const utm_campaign = firstText(row.utm_campaign, row.utmCampaign, row.campaign, row.캠페인)
  const utm_content = firstText(row.utm_content, row.utmContent, row.content, row.콘텐츠)
  const utm_term = firstText(row.utm_term, row.utmTerm, row.term, row.키워드)
  const source_raw = sourceRawFromRow(row)
  const baseChannel = normalizeChannel(row.channel ?? row.최종매체 ?? row.매체 ?? row._parsed_channel ?? '')
  const mapped = applyChannelMapping({ channel: baseChannel, subChannel: String(row.subChannel ?? row.상세매체 ?? ''), utm_source, source_raw, utm_medium, utm_campaign, utm_content, utm_term }, mappings)
  const safeSubChannel = sanitizeSubChannelForChannel(mapped.channel, mapped.subChannel, { source: utm_source, sourceRaw: source_raw, medium: utm_medium, campaign: utm_campaign, content: utm_content, term: utm_term })
  const sourceFile = String(row.source_file ?? row.sourceFile ?? '')
  const sourceRawChannel = subChannelImpliesChannel(source_raw)
  const safeSourceRaw = sourceFile.toLowerCase() === 'manual' && sourceRawChannel && sourceRawChannel !== mapped.channel
    ? safeSubChannel
    : source_raw

  return {
    id: String(row.id ?? phone ?? makeId('lead')),
    date: normalizedDate,
    originalDate: String(row.originalDate ?? row.original_date ?? row.rawDate ?? row._originalDate ?? normalizedDate).slice(0, 10),
    dateOverride: row.dateOverride === true || String(row.dateOverride ?? '').toLowerCase() === 'true',
    dateOverrideReason: String(row.dateOverrideReason ?? row.date_override_reason ?? ''),
    dateOverrideBy: String(row.dateOverrideBy ?? row.date_override_by ?? ''),
    dateOverrideAt: String(row.dateOverrideAt ?? row.date_override_at ?? ''),
    consultingNumber,
    phone,
    rawPhone: String(row.rawPhone ?? row.연락처 ?? row.휴대폰번호 ?? row['휴대폰 번호'] ?? ''),
    name: String(row.name ?? row.이름 ?? row.성명 ?? row.고객명 ?? row._parsed_name ?? ''),
    dbTier: stage,
    channel: mapped.channel,
    subChannel: safeSubChannel,
    region: String(row.region ?? row.시도 ?? row['시/도'] ?? row.지역 ?? row._parsed_region ?? ''),
    district: String(row.district ?? row.시군구 ?? row['시/군/구'] ?? row._parsed_district ?? ''),
    utm_source,
    utm_medium,
    utm_campaign,
    utm_content,
    utm_term,
    source_raw: safeSourceRaw,
    params: String(row.params ?? ''),
    address: String(row.address ?? row.주소 ?? ''),
    building: String(row.building ?? row.건물명 ?? row.아파트명 ?? ''),
    brand: String(row.brand ?? row.브랜드 ?? ''),
    pyeong: String(row.pyeong ?? row.평형 ?? row.평수 ?? ''),
    source_file: sourceFile,
    registeredAt: String(row.registeredAt ?? row['등록일시'] ?? row['등록 일시'] ?? row.접수일시 ?? row.uploadedAt ?? uploadedAt),
    preferredVisitDate: normalizeOptionalDate(row.preferredVisitDate ?? row.preferred_visit_date ?? row['방문희망날짜'] ?? row['방문 희망 날짜'] ?? row['방문희망일'] ?? row['방문 희망일'] ?? row._parsed_preferredVisitDate),
    externalWindowEstimateAmount: (() => {
      const raw = row.externalWindowEstimateAmount ?? row.external_window_estimate_amount
      if (raw === null || raw === undefined || raw === '') return null
      const amount = Number(raw)
      return Number.isFinite(amount) ? amount : null
    })(),
    externalWindowEstimateUpdatedAt: String(row.externalWindowEstimateUpdatedAt ?? row.external_window_estimate_updated_at ?? ''),
    externalWindowEstimateVatIncluded: row.externalWindowEstimateVatIncluded === true || String(row.externalWindowEstimateVatIncluded ?? '').toLowerCase() === 'true',
    consultationResult: String(row.consultationResult ?? row['상담결과'] ?? row['상담 결과'] ?? ''),
    consultingStatus: String(row.consultingStatus ?? row.consulting_status ?? row['컨설팅상태'] ?? row['컨설팅 상태'] ?? row['상담상태'] ?? row['상담 상태'] ?? row._parsed_consultingStatus ?? ''),
    memo: String(row.memo ?? row['메모'] ?? row['특이사항'] ?? row['메모(특이사항)'] ?? ''),
    operator: String(row.operator ?? row['접수자'] ?? row['작업자'] ?? row['처리자'] ?? row['상담원'] ?? row['상담담당자'] ?? row['상담 담당자'] ?? row['등록자'] ?? row.registrant ?? ''),
    salesOwner: String(row.salesOwner ?? row['영업담당자'] ?? row['영업 담당자'] ?? row['영업 담당'] ?? row['배정담당자'] ?? row['배정 담당자'] ?? row['배정'] ?? row['담당자'] ?? row.manager ?? row.owner ?? ''),
    status: String(row.status ?? row.상태 ?? 'valid') as any,
    sourceKind: String(row.sourceKind ?? row.source_kind ?? '') as SourceKind,
    uploadedAt,
  } as LeadRecord
}

function normalizeSpend(row: any, index = 0, mappings: MappingRow[] = []): AdSpend {
  const utm_source = row.channel ?? row.매체 ?? row.최종매체 ?? row.source ?? ''
  const campaign = String(row.campaign ?? row.캠페인 ?? '')
  const baseChannel = normalizeChannel(utm_source)
  const mapped = applyChannelMapping({ channel: baseChannel, subChannel: String(row.subChannel ?? row.상세매체 ?? ''), utm_source, utm_campaign: campaign }, mappings)
  return {
    id: String(row.id ?? makeId('spend')),
    date: normalizeDate(row.date ?? row.날짜 ?? row.등록일, new Date()),
    channel: mapped.channel,
    subChannel: mapped.subChannel,
    campaign,
    amount: Number(String(row.amount ?? row.cost ?? row.광고비 ?? row.비용 ?? 0).replace(/[^0-9]/g, '')),
    memo: String(row.memo ?? row.메모 ?? row.note ?? ''),
    registrant: String(row.registrant ?? row.등록자 ?? row.operator ?? row.createdBy ?? ''),
  } as AdSpend
}

function normalizeProject(row: any, index = 0, mappings: MappingRow[] = []): ProjectRecord {
  const rawStatus = String(row.rawStatus ?? row.statusRaw ?? pickCell(row, ['계약상태', '상태', '프로젝트상태', '진행상태']) ?? '')
  const contractAmount = projectAmountFromSheetRow(row)
  const status = normalizeProjectStatus(row.status ?? rawStatus, contractAmount)
  const paymentStatus = String(row.paymentStatus ?? row.payment_status ?? pickCell(row, ['결제상태', '결제 상태', '입금상태', '입금 상태']) ?? '').trim()
  const rawChannel = row.channel ?? pickCell(row, ['매체', '유입경로', '유입경로 원본', '광고매체']) ?? row.sourceRaw ?? ''
  const rawSubChannel = String(row.subChannel ?? pickCell(row, ['상세매체', '상세 매체', '유입상세', '캠페인']) ?? '')
  const rawDepositDate = row.depositDate ?? row.deposit_date ?? pickCell(row, ['계약금입금일', '계약금 입금일', '계약금입금일시', '계약금 입금일시'])
  const depositDate = String(rawDepositDate ?? '').trim() ? normalizeDate(rawDepositDate, new Date()) : ''
  const rawContractDate = row.contractDate ?? pickCell(row, ['생성일시', '생성 일시', '생성일', '생성 일자', '생성날짜', '등록일시', '등록 일시', '등록일', '등록 일자', '등록날짜'])
  const contractDate = depositDate || (String(rawContractDate ?? '').trim() ? normalizeDate(rawContractDate, new Date()) : '')
  const baseChannel = rawChannel ? normalizeChannel(rawChannel) : undefined
  const mapped = baseChannel
    ? applyChannelMapping({ channel: baseChannel, subChannel: rawSubChannel, utm_source: rawChannel, utm_campaign: rawSubChannel }, mappings)
    : null
  return {
    id: String(row.id ?? makeId('project')),
    projectNumber: String(row.projectNumber ?? pickCell(row, ['프로젝트번호', '프로젝트 번호', '계약번호', '공사번호']) ?? ''),
    consultingNumber: String(row.consultingNumber ?? pickCell(row, ['컨설팅번호', '컨설팅 번호', '상담번호']) ?? ''),
    contractDate,
    depositDate,
    customerName: String(row.customerName ?? pickCell(row, ['고객명', '고객 이름', '이름', '성명']) ?? row.name ?? ''),
    phone: normalizePhone(row.phone ?? pickCell(row, ['연락처', '전화번호', '휴대폰', '휴대폰번호', '휴대폰 번호'])),
    region: String(row.region ?? pickCell(row, ['지역', '시도', '시/도']) ?? ''),
    district: String(row.district ?? pickCell(row, ['시군구', '군구', '시/군/구']) ?? ''),
    address: String(row.address ?? pickCell(row, ['주소', '현장주소', '시공주소', '고객주소']) ?? ''),
    contractAmount,
    salesOwner: String(row.salesOwner ?? pickCell(row, ['영업담당자', '영업 담당자', '영업 담당', '영업담당자명', '영업 담당자명', '배정담당자', '배정 담당자', '배정', '담당자', '지점장', '담당 지점장']) ?? ''),
    paymentStatus,
    rawStatus,
    status,
    channel: mapped?.channel,
    subChannel: mapped?.subChannel || rawSubChannel,
    sourceRaw: String(row.sourceRaw ?? row['유입경로'] ?? ''),
    matchKey: String(row.matchKey ?? row.consultingNumber ?? row.phone ?? ''),
    uploadedAt: String(row.uploadedAt ?? new Date().toISOString()),
    updatedAt: String(row.updatedAt ?? ''),
    rawData: typeof row.rawData === 'string' ? undefined : row.rawData,
  }
}

function projectAmountFromSheetRow(row: any) {
  const total = Number(String(
    row.contractAmount ??
    pickCell(row, ['총계약금액', '총 계약금액', '총 계약 금액', '계약금액', '계약 금액', '계약총액', '계약금+잔금액', '계약금 + 잔금액', '총금액', '공사금액', '총 공사금액', '견적금액']) ??
    row.amount ??
    0
  ).replace(/[^0-9]/g, '')) || 0
  if (total > 0) return total
  const downPayment = Number(String(pickCell(row, ['계약금', '계약 금', '선금']) ?? row.deposit ?? 0).replace(/[^0-9]/g, '')) || 0
  const balance = Number(String(pickCell(row, ['잔금액', '잔금', '잔여금']) ?? row.balance ?? 0).replace(/[^0-9]/g, '')) || 0
  return downPayment + balance
}

function normalizeProjectStatus(raw: unknown, amountRaw?: unknown): ProjectStatus {
  const text = String(raw ?? '').toLowerCase()
  const amount = Number(String(amountRaw ?? '').replace(/[^0-9]/g, '')) || 0
  if (/테스트|test|샘플/.test(text)) return 'test'
  if (/취소|환불|해지|무효|반려|보류|실패/.test(text)) return 'canceled'
  if (/계약금\s*입금\s*완료|입금완료|계약완료|계약확정|계약\s*확정|완납/.test(text)) return 'contracted'
  if (amount > 0 && /계약/.test(text)) return 'contracted'
  return text === 'contracted' ? 'contracted' : 'pending'
}

async function getSheetRows(type: SheetType) {
  if (SHEET_API_URL.includes('여기에_')) throw new Error('dataService.ts의 SHEET_API_URL에 Apps Script 웹앱 URL을 입력하세요.')
  const now = Date.now()
  const cached = sheetCache.get(type)
  if (cached?.data && cached.expires > now) return cached.data
  if (cached?.promise) return cached.promise

  const persisted = readPersistedSheetCache(type)
  if (persisted) {
    sheetCache.set(type, { data: persisted, expires: now + SHEET_CACHE_TTL_MS })
    return persisted
  }

  const promise = (async () => {
    try {
      const res = await fetch(`${SHEET_API_URL}?type=${type}&token=${encodeURIComponent(getAuthToken())}&menu=${encodeURIComponent(currentMenu())}`)
      if (!res.ok) throw new Error('Google Sheets 데이터를 불러오지 못했습니다.')
      const data = await res.json()
      handleDataError(data)
      const rows = Array.isArray(data) ? data : []
      sheetCache.set(type, { data: rows, expires: Date.now() + SHEET_CACHE_TTL_MS })
      writePersistedSheetCache(type, rows)
      return rows
    } catch (error) {
      const stale = readPersistedSheetCache(type, { allowExpired: true })
      if (stale) {
        sheetCache.set(type, { data: stale, expires: Date.now() + 60_000 })
        return stale
      }
      throw error
    }
  })()

  sheetCache.set(type, { promise, expires: now + SHEET_CACHE_TTL_MS })
  try {
    return await promise
  } catch (err) {
    sheetCache.delete(type)
    throw err
  }
}

async function postSheetRows(type: PostSheetType, rows: any[], menuOverride?: string) {
  if (SHEET_API_URL.includes('여기에_')) throw new Error('dataService.ts의 SHEET_API_URL에 Apps Script 웹앱 URL을 입력하세요.')
  if (!rows.length) return { success: true, count: 0 }

  const controller = new AbortController()
  const timeoutId = window.setTimeout(() => controller.abort(), 180_000)
  let res: Response
  try {
    res = await fetch(SHEET_API_URL, {
      method: 'POST',
      // text/plain으로 보내야 Apps Script에서 CORS preflight 문제를 피하기 쉬움
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ type, rows, token: getAuthToken(), menu: menuOverride || currentMenu() }),
      signal: controller.signal,
    })
  } catch (error: any) {
    if (error?.name === 'AbortError') {
      throw new Error('저장 응답이 3분 이상 지연되었습니다. 잠시 후 새로고침해 반영 여부를 확인한 뒤 다시 시도해주세요.')
    }
    throw error
  } finally {
    window.clearTimeout(timeoutId)
  }

  if (!res.ok) throw new Error('Google Sheets 저장 실패')
  const data = await res.json()
  if (data?.error === 'Invalid type' && (type === 'adSpendReplace' || type === 'projectsReplace')) {
    throw new Error('교체 저장 기능을 쓰려면 APPS_SCRIPT_CODE.txt를 구글 Apps Script에 다시 붙여넣고 배포해야 합니다.')
  }
  if (data?.error === 'forbidden') {
    throw new Error(`권한 오류: ${type} 저장이 차단되었습니다. Apps Script 최신 코드 배포와 계정 권한을 확인하세요.`)
  }
  handleDataError(data)
  invalidateSheetCache(...cacheTypesForPost(type))
  notifyDataUpdated()
  return data
}

async function fetchLeadUploadContext(leads: Omit<LeadRecord, 'id' | 'uploadedAt'>[]): Promise<{ leads: any[]; firstRaw: any[] }> {
  const keys = leads.map((lead) => ({
    phone: normalizePhone(lead.phone),
    date: String(lead.date || '').slice(0, 10),
    consultingNumber: String((lead as any).consultingNumber || '').trim(),
  }))

  try {
    const controller = new AbortController()
    const timeoutId = window.setTimeout(() => controller.abort(), 60_000)
    let res: Response
    try {
      res = await fetch(SHEET_API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({
          type: 'leadUploadContext',
          rows: keys,
          token: getAuthToken(),
          menu: '/upload-db',
        }),
        signal: controller.signal,
      })
    } finally {
      window.clearTimeout(timeoutId)
    }
    if (!res.ok) throw new Error('업로드 비교 데이터를 불러오지 못했습니다.')
    const data = await res.json()
    if (data?.error === 'Invalid type' || data?.error === 'forbidden') throw new Error('legacy-apps-script')
    handleDataError(data)
    return {
      leads: Array.isArray(data?.leads) ? data.leads : [],
      firstRaw: Array.isArray(data?.firstRaw) ? data.firstRaw : [],
    }
  } catch (error: any) {
    // Apps Script를 아직 교체하지 않은 배포에서도 업로드 기능은 그대로 동작한다.
    if (error?.message !== 'legacy-apps-script') throw error
    const [existingRows, firstRawRows] = await Promise.all([
      getSheetRows('leads'),
      getSheetRows('firstRaw').catch(() => []),
    ])
    return { leads: existingRows, firstRaw: firstRawRows }
  }
}

export async function fetchDataUpdatedAt(): Promise<string> {
  if (updatedAtCache && updatedAtCache.expires > Date.now()) return updatedAtCache.value
  if (updatedAtPromise) return updatedAtPromise

  updatedAtPromise = (async () => {
    const res = await fetch(`${SHEET_API_URL}?type=dataUpdatedAt&token=${encodeURIComponent(getAuthToken())}&menu=${encodeURIComponent(currentMenu())}`)
    if (!res.ok) throw new Error('업데이트 시간을 확인하지 못했습니다.')
    const data = await res.json()
    handleDataError(data)
    const updatedAt = String(data?.updatedAt || '')
    if (!updatedAt) throw new Error('업데이트 시간이 없습니다.')
    updatedAtCache = { value: updatedAt, expires: Date.now() + 2 * 60_000 }
    writePersistedUpdatedAt(updatedAt)
    return updatedAt
  })()

  try {
    return await updatedAtPromise
  } catch (error) {
    const fallback = readPersistedUpdatedAt()
    if (fallback) return fallback
    throw error
  } finally {
    updatedAtPromise = null
  }
}

export type ManagementSyncState = {
  endpoint: ManagementDataType
  last_source_updated_at?: string
  last_success_at?: string
  last_row_count?: number
  last_error?: string
}

export async function fetchManagementSyncStatus(): Promise<ManagementSyncState[]> {
  if (!MANAGEMENT_API_ENABLED) return []
  const response = await fetch('/api/management-data?type=sync-status', {
    headers: { Authorization: `Bearer ${getAuthToken()}` },
  })
  const body = await response.json().catch(() => null)
  if (response.status === 401) requestAuthRecheck()
  if (!response.ok || !body?.success || !Array.isArray(body?.data)) return []
  return body.data as ManagementSyncState[]
}

export async function fetchMappings(): Promise<MappingRow[]> {
  try {
    const rows = await getSheetRows('mapping')
    return rows.map(normalizeMappingRow).filter(Boolean) as MappingRow[]
  } catch {
    return []
  }
}

function rawRowsFromLeads(leads: Omit<LeadRecord, 'id' | 'uploadedAt'>[]) {
  return leads.map((lead) => {
    const raw = (lead as any).rawData && typeof (lead as any).rawData === 'object' ? (lead as any).rawData : {}
    return {
      ...raw,
      _parsed_date: lead.date,
      _parsed_phone: lead.phone,
      _parsed_name: lead.name,
      _parsed_consultingNumber: (lead as any).consultingNumber || '',
      _parsed_channel: lead.channel,
      _parsed_subChannel: (lead as any).subChannel || '',
      _parsed_stage: lead.dbTier,
      _parsed_region: lead.region,
      _parsed_district: lead.district,
      _parsed_operator: (lead as any).operator || '',
      _parsed_salesOwner: (lead as any).salesOwner || '',
      _parsed_consultationResult: (lead as any).consultationResult || '',
      _parsed_consultingStatus: (lead as any).consultingStatus || '',
      _parsed_preferredVisitDate: (lead as any).preferredVisitDate || '',
      _parsed_memo: (lead as any).memo || '',
      _parsed_utm_source: (lead as any).utm_source || '',
      _parsed_utm_medium: (lead as any).utm_medium || '',
      _parsed_utm_campaign: (lead as any).utm_campaign || '',
      _parsed_utm_content: (lead as any).utm_content || '',
      _parsed_utm_term: (lead as any).utm_term || '',
      _parsed_source_raw: (lead as any).source_raw || '',
      _uploadedAt: new Date().toISOString(),
    }
  })
}

function dashboardRowsFromLeads(leads: LeadRecord[]) {
  return leads.map((r) => ({
    date: r.date,
    originalDate: (r as any).originalDate || r.date,
    dateOverride: (r as any).dateOverride || false,
    dateOverrideReason: (r as any).dateOverrideReason || '',
    dateOverrideBy: (r as any).dateOverrideBy || '',
    dateOverrideAt: (r as any).dateOverrideAt || '',
    consultingNumber: (r as any).consultingNumber || '',
    phone: r.phone,
    name: r.name,
    stage: r.dbTier,
    dbTier: r.dbTier,
    channel: r.channel,
    subChannel: r.subChannel || '',
    region: r.region,
    district: r.district,
    utm_source: r.utm_source || r.channel,
    utm_medium: r.utm_medium || '',
    utm_campaign: r.utm_campaign || '',
    utm_content: r.utm_content || '',
    utm_term: r.utm_term || '',
    source_raw: r.source_raw || '',
    params: r.params || '',
    address: r.address || '',
    building: r.building || '',
    brand: r.brand || '',
    pyeong: r.pyeong || '',
    source_file: r.sourceKind === 'second_raw' ? 'second_db' : 'first_db',
    registeredAt: (r as any).registeredAt || r.uploadedAt || r.date,
      preferredVisitDate: (r as any).preferredVisitDate || '',
      consultationResult: (r as any).consultationResult || '',
      consultingStatus: (r as any).consultingStatus || '',
      memo: (r as any).memo || '',
      operator: (r as any).operator || '',
      salesOwner: (r as any).salesOwner || '',
      status: r.status || 'valid',
    uploadedAt: r.uploadedAt,
  }))
}

function upgradeLead(prev: LeadRecord, normalizedLead: LeadRecord, now: string): LeadRecord {
  const channel = chooseAttribution(prev, normalizedLead)
  const subChannel = chooseSubChannel(prev, normalizedLead, channel)
  const keepManualDate = (prev as any).dateOverride === true || String((prev as any).dateOverride || '').toLowerCase() === 'true'

  // 중요: 2차DB(컨설팅리스트)는 보통 params/주소/견적값이 없음.
  // 같은 연락처의 1차DB가 가지고 있던 외부창 견적/주소 데이터는 2차DB에도 승계해야
  // DB관리 페이지에서 1차/2차 공통으로 외부창 견적을 볼 수 있음.
  return {
    ...prev,
    ...normalizedLead,
    id: prev.id,
    date: keepManualDate ? prev.date : normalizedLead.date,
    originalDate: (prev as any).originalDate || normalizedLead.date,
    dateOverride: keepManualDate,
    dateOverrideReason: keepManualDate ? ((prev as any).dateOverrideReason || '') : ((normalizedLead as any).dateOverrideReason || ''),
    dateOverrideBy: keepManualDate ? ((prev as any).dateOverrideBy || '') : ((normalizedLead as any).dateOverrideBy || ''),
    dateOverrideAt: keepManualDate ? ((prev as any).dateOverrideAt || '') : ((normalizedLead as any).dateOverrideAt || ''),
    channel,
    subChannel,
    region: normalizedLead.region || prev.region,
    district: normalizedLead.district || prev.district,
    address: (normalizedLead as any).address || (prev as any).address || '',
    building: (normalizedLead as any).building || (prev as any).building || '',
    params: (normalizedLead as any).params || (prev as any).params || '',
    brand: (normalizedLead as any).brand || (prev as any).brand || '',
    pyeong: (normalizedLead as any).pyeong || (prev as any).pyeong || '',
    utm_source: (normalizedLead as any).utm_source || (prev as any).utm_source || '',
    utm_medium: (normalizedLead as any).utm_medium || (prev as any).utm_medium || '',
    utm_campaign: (normalizedLead as any).utm_campaign || (prev as any).utm_campaign || '',
    utm_content: (normalizedLead as any).utm_content || (prev as any).utm_content || '',
    utm_term: (normalizedLead as any).utm_term || (prev as any).utm_term || '',
    source_raw: (normalizedLead as any).source_raw || (prev as any).source_raw || '',
    registeredAt: (normalizedLead as any).registeredAt || (prev as any).registeredAt || normalizedLead.date,
    preferredVisitDate: (normalizedLead as any).preferredVisitDate || (prev as any).preferredVisitDate || '',
    uploadedAt: now,
  }
}


export async function updateLeadAttribution(params: {
  phone: string
  stage: DBTier
  date?: string
  matchDate?: string
  registeredAt?: string
  originalDate?: string
  dateOverride?: boolean
  dateOverrideReason?: string
  dateOverrideBy?: string
  dateOverrideAt?: string
  consultingNumber?: string
  name?: string
  address?: string
  region?: string
  district?: string
  building?: string
  paramsValue?: string
  brand?: string
  pyeong?: string
  channel: Channel
  subChannel?: string
  sourceRaw?: string
  consultationResult?: string
  consultingStatus?: string
  memo?: string
  operator?: string
  status?: string
  newStage?: DBTier
  menu?: string
}) {
  if (SHEET_API_URL.includes('여기에_')) throw new Error('dataService.ts의 SHEET_API_URL에 Apps Script 웹앱 URL을 입력하세요.')
  const body = {
    type: 'updateLead',
    token: getAuthToken(),
    menu: params.menu || currentMenu(),
    phone: normalizePhone(params.phone),
    stage: params.stage,
    date: params.matchDate || params.date || '',
    registeredAt: params.registeredAt || '',
    patch: {
      channel: params.channel,
      stage: params.newStage,
      dbTier: params.newStage,
      date: params.date,
      originalDate: params.originalDate,
      dateOverride: params.dateOverride,
      dateOverrideReason: params.dateOverrideReason,
      dateOverrideBy: params.dateOverrideBy,
      dateOverrideAt: params.dateOverrideAt,
      consultingNumber: params.consultingNumber,
      name: params.name,
      address: params.address,
      region: params.region,
      district: params.district,
      building: params.building,
      params: params.paramsValue,
      brand: params.brand,
      pyeong: params.pyeong,
      subChannel: params.subChannel || '',
      source_raw: params.sourceRaw || '',
      consultationResult: params.consultationResult || '',
      memo: params.memo || '',
      operator: params.operator || '',
      status: params.newStage || params.status || '',
      updatedBy: params.operator || '',
      updatedAt: new Date().toISOString(),
    },
  }
  const res = await fetch(SHEET_API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error('Google Sheets 수정 실패')
  const data = await res.json()
  handleDataError(data)
  if (!data?.success || Number(data?.updated || 0) < 1) throw new Error('수정할 DB를 찾지 못했습니다.')
  invalidateSheetCache('leads')
  notifyDataUpdated()
  return data
}

export async function createManualLead(params: {
  date: string
  name: string
  phone: string
  dbTier: DBTier
  channel: Channel
  subChannel?: string
  region?: string
  district?: string
  address?: string
  consultationResult?: string
  memo?: string
  operator?: string
  registrant?: string
}) {
  const nowDate = new Date()
  const now = nowDate.toISOString()
  const manualDate = normalizeDate(params.date, nowDate)
  const manualRegisteredAt = `${manualDate} ${timePart(nowDate)}`
  const lead: LeadRecord = {
    id: makeId('manual'),
    date: manualDate,
    originalDate: manualDate,
    dateOverride: false,
    phone: normalizePhone(params.phone),
    rawPhone: params.phone,
    name: params.name,
    dbTier: params.dbTier,
    status: params.dbTier,
    channel: params.channel,
    subChannel: params.subChannel || '',
    region: params.region || '',
    district: params.district || '',
    address: params.address || '',
    source_raw: params.subChannel || '수기등록',
    consultationResult: params.consultationResult || '',
    memo: params.memo || '',
    operator: params.operator || params.registrant || '',
    source_file: 'manual',
    sourceKind: 'unknown',
    registeredAt: manualRegisteredAt,
    uploadedAt: now,
  } as LeadRecord
  const row = {
    date: lead.date,
    originalDate: lead.originalDate || lead.date,
    dateOverride: false,
    dateOverrideReason: '',
    dateOverrideBy: '',
    dateOverrideAt: '',
    phone: lead.phone,
    name: lead.name,
    stage: lead.dbTier,
    dbTier: lead.dbTier,
    channel: lead.channel,
    subChannel: lead.subChannel || '',
    region: lead.region,
    district: lead.district,
    utm_source: lead.channel,
    utm_medium: '',
    utm_campaign: '',
    utm_content: '',
    utm_term: '',
    source_raw: lead.source_raw,
    params: '',
    address: lead.address || '',
    building: '',
    brand: '',
    pyeong: '',
    source_file: 'manual',
    registeredAt: manualRegisteredAt,
    consultationResult: params.consultationResult || '',
    status: 'valid',
    memo: params.memo || '',
    operator: params.operator || params.registrant || '',
    registrant: params.registrant || '',
    uploadedAt: now,
  }
  await postSheetRows('leads', [row])
  notifyDataUpdated()
  return lead
}


function pad2(n: number) {
  return String(n).padStart(2, '0')
}

function timePart(date: Date) {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

function formatDateTimeLocal(date: Date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${timePart(date)}`
}

function cleanRegisteredAtValue(v: unknown, allowIso = false): string {
  const s = String(v ?? '').trim()
  if (!s) return ''
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
    if (!allowIso) return ''
    const d = new Date(s)
    return Number.isNaN(d.getTime()) ? '' : formatDateTimeLocal(d)
  }
  return s
}

function pickRegisteredAtFromRaw(row: any): string {
  return cleanRegisteredAtValue(
    row.registeredAt ??
    row['등록일시'] ??
    row['등록 일시'] ??
    row['접수일시'] ??
    row['접수 일시'] ??
    row['신청일시'] ??
    row['신청 일시'] ??
    row['등록일'] ??
    row['접수일'] ??
    row.date ??
    row._parsed_date,
    true
  )
}

export type ConsultingStatusEvent = {
  phone: string
  name: string
  consultingNumber: string
  status: string
  registeredAt: string
  date: string
  sequence: number
}

async function fetchConsultingStatusEventsUncached(): Promise<ConsultingStatusEvent[]> {
  if (MANAGEMENT_API_ENABLED) {
    const persisted = await readDerivedSnapshot<ConsultingStatusEvent>('derived:status-events')
    if (persisted) return persisted
  }
  const rows = await tryManagementRows('consultings') || await getSheetRows('secondRaw').catch(() => [])
  const events = rows.map((row: any, sequence: number) => {
    const phone = normalizePhone(row._parsed_phone ?? row.phone ?? pickCell(row, ['연락처', '전화번호', '휴대폰', '휴대폰번호', '휴대폰 번호', '고객 연락처']) ?? '')
    const registeredAt = pickRegisteredAtFromRaw(row)
    const rawDate = row._parsed_date ?? row.date ?? pickCell(row, ['날짜', '등록일', '등록일시', '등록 일시', '접수일시', '신청일시'])
    return {
      phone,
      name: String(row._parsed_name ?? row.name ?? pickCell(row, ['이름', '성명', '고객명']) ?? '').trim(),
      consultingNumber: String(row._parsed_consultingNumber ?? row.consultingNumber ?? row.consulting_number ?? pickCell(row, ['컨설팅번호', '컨설팅 번호', '상담번호', '상담 번호']) ?? '').trim(),
      // 관리시스템 원본의 로켓견적확인/로켓요청/로켓방문요청은 '상태'가 아니라
      // '컨설팅타입' 칼럼에 저장된다. 상태 칼럼은 진행/완료 같은 처리 상태다.
      status: String(row.consultingType ?? row.consulting_type ?? pickCell(row, ['컨설팅타입', '컨설팅 타입', '상담타입', '상담 타입']) ?? row._parsed_consultingStatus ?? row.consultingStatus ?? row.consulting_status ?? '').trim(),
      registeredAt,
      date: normalizeDate(rawDate || registeredAt, new Date()),
      sequence,
    }
  }).filter((event: ConsultingStatusEvent) => Boolean(event.phone && /^01[0-9]{8,9}$/.test(event.phone) && event.status))
  if (MANAGEMENT_API_ENABLED) await writeManagementSnapshot('derived:status-events', events)
  return events
}

export function fetchConsultingStatusEvents(): Promise<ConsultingStatusEvent[]> {
  if (computedStatusEvents) return Promise.resolve(computedStatusEvents)
  if (!computedStatusEventsPromise) {
    const generation = computedDataGeneration
    const promise = fetchConsultingStatusEventsUncached()
      .then(events => {
        if (generation === computedDataGeneration) computedStatusEvents = events
        return events
      })
      .finally(() => { if (computedStatusEventsPromise === promise) computedStatusEventsPromise = null })
    computedStatusEventsPromise = promise
  }
  return computedStatusEventsPromise
}

function directSalesRawLookup(secondRawRows: any[]) {
  const lookup = new Map<string, { channel: Channel; subChannel: string; source_raw: string }>()
  secondRawRows.forEach((row: any) => {
    const consultingType = row.consultingType ?? row.consulting_type ?? row['컨설팅 타입'] ?? row.컨설팅타입 ?? row['상담 타입'] ?? row.상담타입 ?? ''
    if (!isDirectSalesText(consultingType)) return

    const phone = normalizePhone(row._parsed_phone ?? row.phone ?? row.연락처 ?? row.휴대폰번호 ?? row['휴대폰 번호'] ?? row['고객 번호'] ?? row.고객번호 ?? '')
    const date = normalizeDate(row._parsed_date ?? row.date ?? row.날짜 ?? row.등록일 ?? row.등록일시 ?? row['등록 일시'] ?? row.접수일시 ?? row['접수 일시'] ?? row.신청일시 ?? row['신청 일시'], new Date())
    if (!phone || !date) return
    lookup.set(`${phone}_second_${date}`, { channel: 'direct', subChannel: '직접영업', source_raw: String(consultingType) })
  })
  return lookup
}

function applyRawAttribution(lead: LeadRecord, lookup: Map<string, { channel: Channel; subChannel: string; source_raw: string }>) {
  const key = `${lead.phone}_${baseTier(lead.dbTier)}_${lead.date}`
  const attribution = lookup.get(key)
  if (!attribution) return lead
  return {
    ...lead,
    channel: attribution.channel,
    subChannel: attribution.subChannel,
    source_raw: attribution.source_raw || (lead as any).source_raw || '',
  } as LeadRecord
}

function buildRegisteredAtLookup(firstRawRows: any[], secondRawRows: any[]) {
  const lookup = new Map<string, string>()

  const add = (row: any) => {
    const phone = normalizePhone(row._parsed_phone ?? row.phone ?? row.연락처 ?? row.휴대폰번호 ?? row['휴대폰 번호'] ?? '')
    const date = normalizeDate(row._parsed_date ?? row.date ?? row.날짜 ?? row.등록일 ?? row.등록일시 ?? row['등록 일시'] ?? row.접수일시, new Date())
    const registeredAt = pickRegisteredAtFromRaw(row)

    if (!phone || !registeredAt) return

    lookup.set(`${phone}_${date}`, registeredAt)
    lookup.set(phone, registeredAt)
  }

  firstRawRows.forEach(add)
  secondRawRows.forEach(add)

  return lookup
}

function enrichRegisteredAtFromRaw(lead: LeadRecord, lookup: Map<string, string>): LeadRecord {
  const current = cleanRegisteredAtValue((lead as any).registeredAt)
  const fromRaw = lookup.get(`${lead.phone}_${lead.date}`) || lookup.get(lead.phone) || ''

  return {
    ...lead,
    registeredAt: current || fromRaw || lead.date,
  } as LeadRecord
}

function pickOperatorFromRaw(row: any): string {
  if (row._parsed_operator) return String(row._parsed_operator).trim()
  const operator = pickCell(row, ['접수자', '작업자', '처리자', '상담원', '상담담당자', '상담 담당자', '등록자'])
  if (operator) return String(operator).trim()
  // 컨설팅리스트 원본 기준: 작업자는 '영업담당자'가 아니라 '접수자'가 맞음.
  return String(row.operator ?? pickCell(row, ['접수자', '작업자', '처리자', '상담원', '상담담당자', '상담 담당자', '등록자']) ?? row.registrant ?? '').trim()
}

function pickSalesOwnerFromRaw(row: any): string {
  if (row._parsed_salesOwner) return String(row._parsed_salesOwner).trim()
  const salesOwner = pickCell(row, ['영업담당자', '영업 담당자', '영업 담당', '영업담당자명', '영업 담당자명', '배정담당자', '배정 담당자', '배정', '담당자', '지점장', '담당 지점장'])
  if (salesOwner) return String(salesOwner).trim()
  return String(row.salesOwner ?? pickCell(row, [
    '영업담당자',
    '영업 담당자',
    '영업 담당',
    '영업담당자명',
    '영업 담당자명',
    '배정담당자',
    '배정 담당자',
    '배정',
    '담당자',
    '지점장',
    '담당 지점장',
  ]) ?? row.manager ?? row.owner ?? '').trim()
}

type RawLeadMeta = {
  registeredAt?: string
  preferredVisitDate?: string
  operator?: string
  salesOwner?: string
  consultationResult?: string
  consultingStatus?: string
  memo?: string
}

function buildRawMetaLookup(firstRawRows: any[], secondRawRows: any[]) {
  const lookup = new Map<string, RawLeadMeta>()

  const add = (row: any) => {
    const phone = normalizePhone(row._parsed_phone ?? row.phone ?? pickCell(row, ['연락처', '전화번호', '휴대폰', '휴대폰번호', '휴대폰 번호', '고객 연락처']) ?? '')
    const consultingNumber = String(row.consultingNumber ?? pickCell(row, ['컨설팅번호', '컨설팅 번호', '상담번호', '상담 번호', 'consulting_number']) ?? '').trim()
    const rawDate = row._parsed_date ?? row.date ?? pickCell(row, ['날짜', '등록일', '등록일시', '등록 일시', '접수일시', '신청일시'])
    const date = String(rawDate ?? '').trim() ? normalizeDate(rawDate, new Date()) : ''
    if (!phone && !consultingNumber) return
    const meta = {
      registeredAt: pickRegisteredAtFromRaw(row),
      preferredVisitDate: normalizeOptionalDate(row.preferredVisitDate ?? row.preferred_visit_date ?? row['방문희망날짜'] ?? row['방문 희망 날짜'] ?? row['방문희망일'] ?? row['방문 희망일'] ?? row._parsed_preferredVisitDate),
      operator: pickOperatorFromRaw(row),
      salesOwner: pickSalesOwnerFromRaw(row),
      consultationResult: String(row.consultationResult ?? row['상담결과'] ?? row['상담 결과'] ?? row['상담상태'] ?? row['상담 상태'] ?? row['결과'] ?? '').trim(),
      consultingStatus: String(row.consultingStatus ?? row.consulting_status ?? row['컨설팅상태'] ?? row['컨설팅 상태'] ?? row['상담상태'] ?? row['상담 상태'] ?? row._parsed_consultingStatus ?? '').trim(),
      memo: String(row.memo ?? row['메모'] ?? row['특이사항'] ?? row['메모(특이사항)'] ?? row['비고'] ?? row['상담메모'] ?? '').trim(),
    }
    const byDateKey = date ? `${phone}_${date}` : ''
    const compactMeta = Object.fromEntries(Object.entries(meta).filter(([,v]) => Boolean(v)))
    if (byDateKey) lookup.set(byDateKey, { ...(lookup.get(byDateKey) || {}), ...compactMeta })
    if (phone) lookup.set(phone, { ...(lookup.get(phone) || {}), ...compactMeta })
    if (consultingNumber) lookup.set(`consulting:${consultingNumber}`, { ...(lookup.get(`consulting:${consultingNumber}`) || {}), ...compactMeta })
    const parsedConsultingNumber = String(row._parsed_consultingNumber || '').trim()
    if (parsedConsultingNumber) lookup.set(`consulting:${parsedConsultingNumber}`, { ...(lookup.get(`consulting:${parsedConsultingNumber}`) || {}), ...compactMeta })
  }

  firstRawRows.forEach(add)
  secondRawRows.forEach(add)
  return lookup
}

function enrichMetaFromRaw(lead: LeadRecord, lookup: Map<string, RawLeadMeta>): LeadRecord {
  const consultingNumber = String((lead as any).consultingNumber || '').trim()
  const meta = (consultingNumber ? lookup.get(`consulting:${consultingNumber}`) : undefined) || lookup.get(`${lead.phone}_${lead.date}`) || lookup.get(lead.phone) || {}
  const isManual = String((lead as any).source_file || '').toLowerCase() === 'manual'
  return {
    ...lead,
    registeredAt: cleanRegisteredAtValue((lead as any).registeredAt, isManual) || meta.registeredAt || lead.date,
    preferredVisitDate: (lead as any).preferredVisitDate || meta.preferredVisitDate || '',
    operator: (lead as any).operator || meta.operator || '',
    salesOwner: meta.salesOwner || (lead as any).salesOwner || '',
    consultationResult: (lead as any).consultationResult || meta.consultationResult || '',
    consultingStatus: (lead as any).consultingStatus || meta.consultingStatus || '',
    memo: (lead as any).memo || meta.memo || '',
  } as LeadRecord
}

// ─── Leads ──────────────────────────────────────────────
function isExplicitDateCorrectionLead(lead: LeadRecord) {
  const raw = ((lead as any).rawData || {}) as Record<string, unknown>
  const explicitFlag = (lead as any).dateOverride === true || String((lead as any).dateOverride || '').toLowerCase() === 'true'
  const clearFlag = (lead as any).dateOverrideClear === true || String((lead as any).dateOverrideClear || '').toLowerCase() === 'true'
  if (clearFlag) return true
  if (explicitFlag) return true

  const keys = Object.keys(raw)
  const keyText = keys.join('|').toLowerCase()
  const markerKeys = [
    'dateoverride',
    'date_override',
    'dateoverridereason',
    'date_override_reason',
    '수동보정',
    '날짜보정',
    '날짜 보정',
    '유입일보정',
    '유입일 보정',
    '실제유입일',
    '실제 유입일',
    'db유입일',
    'db 유입일',
    '보정유입일',
    '보정 유입일',
    '수동보정해제',
    '수동 보정 해제',
    '보정해제',
    '보정 해제',
    'dateoverrideclear',
    'date_override_clear',
  ]
  if (markerKeys.some((key) => keyText.includes(key.toLowerCase()))) return true

  const markerValues = [
    raw.dateOverride,
    raw.date_override,
    raw.dateOverrideReason,
    raw.date_override_reason,
    raw['수동보정'],
    raw['날짜보정'],
    raw['날짜 보정'],
    raw['유입일보정'],
    raw['유입일 보정'],
    raw['수동보정해제'],
    raw['수동 보정 해제'],
    raw['보정해제'],
    raw['보정 해제'],
    raw.dateOverrideClear,
    raw.date_override_clear,
  ]
  return markerValues.some((value) => {
    const text = String(value ?? '').trim().toLowerCase()
    return ['true', 'y', 'yes', '1', '수동보정', '보정', '날짜보정', '수동보정해제', '보정해제'].includes(text)
  })
}

function isDateCorrectionClearLead(lead: LeadRecord) {
  const raw = ((lead as any).rawData || {}) as Record<string, unknown>
  const explicitFlag = (lead as any).dateOverrideClear === true || String((lead as any).dateOverrideClear || '').toLowerCase() === 'true'
  if (explicitFlag) return true
  const keys = Object.keys(raw).join('|').toLowerCase()
  if (
    keys.includes('dateoverrideclear') ||
    keys.includes('date_override_clear') ||
    keys.includes('수동보정해제') ||
    keys.includes('수동 보정 해제') ||
    keys.includes('보정해제') ||
    keys.includes('보정 해제')
  ) return true

  const values = [
    raw.dateOverrideClear,
    raw.date_override_clear,
    raw['수동보정해제'],
    raw['수동 보정 해제'],
    raw['보정해제'],
    raw['보정 해제'],
  ]
  return values.some((value) => ['true', 'y', 'yes', '1', '수동보정해제', '보정해제'].includes(String(value ?? '').trim().toLowerCase()))
}

type UploadLeadsOptions = {
  mode?: 'normal' | 'utmAttributionCorrection'
}

export async function uploadLeads(leads: Omit<LeadRecord, 'id' | 'uploadedAt'>[], options: UploadLeadsOptions = {}) {
  const [mappings, uploadContext] = await Promise.all([
    fetchMappings(),
    fetchLeadUploadContext(leads),
  ])
  const existingRows = uploadContext.leads
  const firstRawRows = uploadContext.firstRaw
  // 기존 DASHBOARD_LEADS를 기준으로 중복/승격 판단
  const existing = existingRows.map((r, i) => normalizeLead(r, i, mappings))
  const utmEnrichmentByPhoneDate = new Map<string, LeadRecord>()
  firstRawRows.forEach((row, i) => {
    const normalized = normalizeLead({
      ...row,
      stage: row._parsed_stage || row.stage || row.dbTier || 'first',
      dbTier: row._parsed_stage || row.stage || row.dbTier || 'first',
      source_file: 'first_db',
      sourceKind: 'first_raw',
    }, i, mappings)
    if (!normalized.phone || !normalized.date) return
    const key = `${normalized.phone}_${normalized.date}`
    const previous = utmEnrichmentByPhoneDate.get(key)
    if (!previous || (!hasUsefulLeadEnrichment(previous) && hasUsefulLeadEnrichment(normalized))) {
      utmEnrichmentByPhoneDate.set(key, normalized)
    }
  })
  const byPhoneStageDate = new Map<string, LeadRecord>()
  const byPhoneDate = new Map<string, LeadRecord>()
  const stageSeenByPhone = new Map<string, Set<string>>()
  const bestByPhone = new Map<string, LeadRecord>()
  const byConsultingNumber = new Map<string, LeadRecord>()
  const byPhone = new Map<string, LeadRecord[]>()

  existing.forEach((r: LeadRecord) => {
    if (!r.phone) return
    const consultingNumber = String((r as any).consultingNumber || '').trim()
    if (consultingNumber) byConsultingNumber.set(consultingNumber, r)
    if (!byPhone.has(r.phone)) byPhone.set(r.phone, [])
    byPhone.get(r.phone)!.push(r)
    const b = baseTier(r.dbTier)
    byPhoneStageDate.set(`${r.phone}_${r.dbTier}_${r.date}`, r)
    byPhoneStageDate.set(`${r.phone}_${b}_${r.date}`, r)
    const phoneDateKey = `${r.phone}_${r.date}`
    const prevSameDate = byPhoneDate.get(phoneDateKey)
    if (!prevSameDate || tierRank(r.dbTier) > tierRank(prevSameDate.dbTier)) byPhoneDate.set(phoneDateKey, r)
    if (!stageSeenByPhone.has(r.phone)) stageSeenByPhone.set(r.phone, new Set())
    stageSeenByPhone.get(r.phone)!.add(b)
    const prevBest = bestByPhone.get(r.phone)
    if (!prevBest || tierRank(r.dbTier) > tierRank(prevBest.dbTier)) bestByPhone.set(r.phone, r)
  })

  const now = new Date().toISOString()
  const attributionCorrectionOnly = options.mode === 'utmAttributionCorrection'
  const dashboardToAppend: LeadRecord[] = []
  const correctionRows: any[] = []
  let changed = 0
  let refreshedExisting = 0

  const firstRaw: Omit<LeadRecord, 'id' | 'uploadedAt'>[] = []
  const secondRaw: Omit<LeadRecord, 'id' | 'uploadedAt'>[] = []

  const findCorrectionTarget = (lead: LeadRecord, allowAnyStage = false) => {
    const consultingNumber = String((lead as any).consultingNumber || '').trim()
    if (consultingNumber && byConsultingNumber.has(consultingNumber)) return byConsultingNumber.get(consultingNumber)
    const candidates = allowAnyStage
      ? (byPhone.get(lead.phone) || [])
      : (byPhone.get(lead.phone) || []).filter((row) => baseTier(row.dbTier) === baseTier(lead.dbTier))
    if (!candidates.length) return undefined
    const leadName = String((lead as any).name || '').trim()
    return candidates
      .slice()
      .sort((a, b) => {
        const aName = leadName && String(a.name || '').trim() === leadName ? 2 : 0
        const bName = leadName && String(b.name || '').trim() === leadName ? 2 : 0
        const aChannel = a.channel === lead.channel ? 1 : 0
        const bChannel = b.channel === lead.channel ? 1 : 0
        return (bName + bChannel + tierRank(b.dbTier)) - (aName + aChannel + tierRank(a.dbTier))
    })[0]
  }

  const findAttributionCorrectionTargets = (lead: LeadRecord) => {
    const targets: LeadRecord[] = []
    const seen = new Set<string>()
    const addTarget = (target?: LeadRecord) => {
      if (!target) return
      const key = [
        target.phone,
        target.dbTier,
        target.date,
        String((target as any).registeredAt || ''),
        String((target as any).consultingNumber || ''),
      ].join('_')
      if (seen.has(key)) return
      seen.add(key)
      targets.push(target)
    }

    const consultingNumber = String((lead as any).consultingNumber || '').trim()
    if (consultingNumber && byConsultingNumber.has(consultingNumber)) {
      addTarget(byConsultingNumber.get(consultingNumber))
      return targets
    }

    ;(byPhone.get(lead.phone) || [])
      .filter((row) => row.date === lead.date)
      .forEach(addTarget)

    return targets
  }

  const rememberLead = (lead: LeadRecord) => {
    const consultingNumber = String((lead as any).consultingNumber || '').trim()
    if (consultingNumber) byConsultingNumber.set(consultingNumber, lead)
    const list = byPhone.get(lead.phone) || []
    const idx = list.findIndex((row) => row.id === lead.id || (row.phone === lead.phone && baseTier(row.dbTier) === baseTier(lead.dbTier) && row.date === lead.date))
    if (idx >= 0) list[idx] = lead
    else list.push(lead)
    byPhone.set(lead.phone, list)
  }

  for (const lead of leads) {
    if (!lead.phone) continue
    const normalizedIncomingPhone = normalizePhone(lead.phone)
    const normalizedIncomingDate = normalizeDate(lead.date, new Date(now))
    const cachedUtm = !attributionCorrectionOnly && lead.sourceKind === 'second_raw'
      ? utmEnrichmentByPhoneDate.get(`${normalizedIncomingPhone}_${normalizedIncomingDate}`)
      : undefined
    const sourceLead = cachedUtm ? ({
      ...lead,
      channel: cachedUtm.channel || lead.channel,
      subChannel: (cachedUtm as any).subChannel || (lead as any).subChannel || '',
      source_raw: (cachedUtm as any).source_raw || (lead as any).source_raw || '',
      utm_source: (cachedUtm as any).utm_source || (lead as any).utm_source || '',
      utm_medium: (cachedUtm as any).utm_medium || (lead as any).utm_medium || '',
      utm_campaign: (cachedUtm as any).utm_campaign || (lead as any).utm_campaign || '',
      utm_content: (cachedUtm as any).utm_content || (lead as any).utm_content || '',
      utm_term: (cachedUtm as any).utm_term || (lead as any).utm_term || '',
      params: (cachedUtm as any).params || (lead as any).params || '',
      address: (lead as any).address || (cachedUtm as any).address || '',
      building: (lead as any).building || (cachedUtm as any).building || '',
      brand: (lead as any).brand || (cachedUtm as any).brand || '',
      pyeong: (lead as any).pyeong || (cachedUtm as any).pyeong || '',
    } as Omit<LeadRecord, 'id' | 'uploadedAt'>) : lead
    const incomingSourceRaw = sourceRawFromRow(sourceLead)

    const mapped = applyChannelMapping({
      channel: sourceLead.channel,
      subChannel: (sourceLead as any).subChannel,
      utm_source: (sourceLead as any).utm_source,
      source_raw: incomingSourceRaw,
      utm_medium: (sourceLead as any).utm_medium,
      utm_campaign: (sourceLead as any).utm_campaign,
      utm_content: (sourceLead as any).utm_content,
      utm_term: (sourceLead as any).utm_term,
    }, mappings)

    const normalizedLead: LeadRecord = {
      ...sourceLead,
      id: makeId('lead'),
      date: normalizedIncomingDate,
      phone: normalizedIncomingPhone,
      channel: mapped.channel,
      subChannel: sanitizeSubChannelForChannel(mapped.channel, mapped.subChannel, { source: (lead as any).utm_source, sourceRaw: incomingSourceRaw, medium: (lead as any).utm_medium, campaign: (lead as any).utm_campaign, content: (lead as any).utm_content, term: (lead as any).utm_term }),
      source_raw: incomingSourceRaw,
      uploadedAt: now,
    } as LeadRecord

    const consultingStatusTier = explicitConsultingStatusTier(normalizedLead)
    const bTier = baseTier(normalizedLead.dbTier)
    const incomingConsultingNumber = String((normalizedLead as any).consultingNumber || '').trim()

    if (attributionCorrectionOnly) {
      if (!hasUsefulAttribution(normalizedLead) && !hasUsefulLeadEnrichment(normalizedLead)) continue
      const rawCacheKey = `${normalizedLead.phone}_${normalizedLead.date}`
      const cachedRaw = utmEnrichmentByPhoneDate.get(rawCacheKey)
      if (!cachedRaw || (!hasUsefulLeadEnrichment(cachedRaw) && hasUsefulLeadEnrichment(normalizedLead))) {
        firstRaw.push(normalizedLead)
        utmEnrichmentByPhoneDate.set(rawCacheKey, normalizedLead)
      }
      const targets = findAttributionCorrectionTargets(normalizedLead)
      for (const target of targets) {
        if (!shouldRefreshExistingAttribution(target, normalizedLead)) continue
        const refreshed: LeadRecord = {
          ...target,
          channel: normalizedLead.channel || target.channel,
          subChannel: normalizedLead.subChannel || target.subChannel || '',
          source_raw: (normalizedLead as any).source_raw || (target as any).source_raw || '',
          utm_source: (normalizedLead as any).utm_source || (target as any).utm_source || '',
          utm_medium: (normalizedLead as any).utm_medium || (target as any).utm_medium || '',
          utm_campaign: (normalizedLead as any).utm_campaign || (target as any).utm_campaign || '',
          utm_content: (normalizedLead as any).utm_content || (target as any).utm_content || '',
          utm_term: (normalizedLead as any).utm_term || (target as any).utm_term || '',
          params: (normalizedLead as any).params || (target as any).params || '',
          address: (normalizedLead as any).address || (target as any).address || '',
          building: (normalizedLead as any).building || (target as any).building || '',
          brand: (normalizedLead as any).brand || (target as any).brand || '',
          pyeong: (normalizedLead as any).pyeong || (target as any).pyeong || '',
          preferredVisitDate: (normalizedLead as any).preferredVisitDate || (target as any).preferredVisitDate || '',
          updatedAt: now,
        } as LeadRecord

        correctionRows.push({
          phone: target.phone,
          stage: target.dbTier,
          matchDate: target.date,
          registeredAt: (target as any).registeredAt,
          consultingNumber: (target as any).consultingNumber,
          patch: {
            channel: refreshed.channel,
            subChannel: refreshed.subChannel,
            source_raw: (refreshed as any).source_raw,
            utm_source: (refreshed as any).utm_source,
            utm_medium: (refreshed as any).utm_medium,
            utm_campaign: (refreshed as any).utm_campaign,
            utm_content: (refreshed as any).utm_content,
            utm_term: (refreshed as any).utm_term,
            params: (refreshed as any).params,
            address: (refreshed as any).address,
            building: (refreshed as any).building,
            brand: (refreshed as any).brand,
            pyeong: (refreshed as any).pyeong,
            preferredVisitDate: (refreshed as any).preferredVisitDate,
            updatedBy: (normalizedLead as any).operator || 'UTM 보정',
            updatedAt: now,
          },
        })
        byPhoneStageDate.set(`${refreshed.phone}_${refreshed.dbTier}_${refreshed.date}`, refreshed)
        byPhoneStageDate.set(`${refreshed.phone}_${baseTier(refreshed.dbTier)}_${refreshed.date}`, refreshed)
        byPhoneDate.set(`${refreshed.phone}_${refreshed.date}`, refreshed)
        rememberLead(refreshed)
        changed++
        refreshedExisting++
      }
      continue
    }

    const explicitDateCorrection = isExplicitDateCorrectionLead(normalizedLead)
    const shouldClearDateOverride = isDateCorrectionClearLead(normalizedLead)
    const correctionTarget = findCorrectionTarget(normalizedLead, explicitDateCorrection)
    if (explicitDateCorrection && !correctionTarget) continue
    if (correctionTarget && explicitDateCorrection) {
      const consultingNumber = String(incomingConsultingNumber || (correctionTarget as any).consultingNumber || '').trim()
      const needsDateCorrection = explicitDateCorrection && Boolean(normalizedLead.date && normalizedLead.date !== correctionTarget.date)
      const needsConsultingNumber = Boolean(consultingNumber && consultingNumber !== String((correctionTarget as any).consultingNumber || '').trim())
      const needsDateOverrideClear = shouldClearDateOverride && Boolean((correctionTarget as any).dateOverride === true || String((correctionTarget as any).dateOverride || '').toLowerCase() === 'true')
      if (needsDateCorrection || needsConsultingNumber || needsDateOverrideClear) {
        const corrected: LeadRecord = {
          ...correctionTarget,
          date: needsDateCorrection ? normalizedLead.date : correctionTarget.date,
          originalDate: (correctionTarget as any).originalDate || correctionTarget.date,
          dateOverride: shouldClearDateOverride ? false : (needsDateCorrection || Boolean((correctionTarget as any).dateOverride)),
          dateOverrideReason: shouldClearDateOverride ? '' : (needsDateCorrection ? 'DB 업로드 실제 유입일 보정' : ((correctionTarget as any).dateOverrideReason || '')),
          dateOverrideBy: shouldClearDateOverride ? '' : ((normalizedLead as any).operator || (correctionTarget as any).operator || '업로드'),
          dateOverrideAt: shouldClearDateOverride ? '' : (needsDateCorrection ? now : ((correctionTarget as any).dateOverrideAt || '')),
          consultingNumber,
          channel: normalizedLead.channel || correctionTarget.channel,
          subChannel: normalizedLead.subChannel || correctionTarget.subChannel || '',
          source_raw: (normalizedLead as any).source_raw || (correctionTarget as any).source_raw || '',
          updatedAt: now,
        } as LeadRecord
        correctionRows.push({
          phone: correctionTarget.phone,
          stage: correctionTarget.dbTier,
          matchDate: correctionTarget.date,
          registeredAt: (correctionTarget as any).registeredAt,
          consultingNumber: corrected.consultingNumber,
          patch: {
            date: corrected.date,
            originalDate: corrected.originalDate,
            dateOverride: corrected.dateOverride,
            dateOverrideReason: corrected.dateOverrideReason,
            dateOverrideBy: corrected.dateOverrideBy,
            dateOverrideAt: corrected.dateOverrideAt,
            consultingNumber: corrected.consultingNumber,
            name: corrected.name,
            address: corrected.address,
            region: corrected.region,
            district: corrected.district,
            building: corrected.building,
            channel: corrected.channel,
            subChannel: corrected.subChannel,
            source_raw: corrected.source_raw,
            consultationResult: corrected.consultationResult,
            memo: corrected.memo,
            operator: corrected.operator,
            status: corrected.status || 'valid',
            updatedBy: corrected.operator || '',
            updatedAt: now,
          },
        })
        byPhoneStageDate.delete(`${correctionTarget.phone}_${correctionTarget.dbTier}_${correctionTarget.date}`)
        byPhoneStageDate.delete(`${correctionTarget.phone}_${baseTier(correctionTarget.dbTier)}_${correctionTarget.date}`)
        byPhoneDate.delete(`${correctionTarget.phone}_${correctionTarget.date}`)
        byPhoneStageDate.set(`${corrected.phone}_${corrected.dbTier}_${corrected.date}`, corrected)
        byPhoneStageDate.set(`${corrected.phone}_${baseTier(corrected.dbTier)}_${corrected.date}`, corrected)
        byPhoneDate.set(`${corrected.phone}_${corrected.date}`, corrected)
        rememberLead(corrected)
        changed++
      }
      continue
    }

    if (lead.sourceKind === 'second_raw') secondRaw.push(lead)
    else firstRaw.push(lead)

    const sameDayKey = `${normalizedLead.phone}_${bTier}_${normalizedLead.date}`
    const existingSameDay = byPhoneStageDate.get(sameDayKey)
    const existingSameDateAnyStage = byPhoneDate.get(`${normalizedLead.phone}_${normalizedLead.date}`)
    if (!existingSameDay && existingSameDateAnyStage) {
      const shouldCorrectStage = Boolean(consultingStatusTier && baseTier(existingSameDateAnyStage.dbTier) !== consultingStatusTier)
      if (shouldCorrectStage || shouldRefreshExistingAttribution(existingSameDateAnyStage, normalizedLead)) {
        const nextStage = shouldCorrectStage ? consultingStatusTier as DBTier : existingSameDateAnyStage.dbTier
        const refreshed: LeadRecord = {
          ...existingSameDateAnyStage,
          channel: normalizedLead.channel || existingSameDateAnyStage.channel,
          subChannel: normalizedLead.subChannel || existingSameDateAnyStage.subChannel || '',
          source_raw: (normalizedLead as any).source_raw || (existingSameDateAnyStage as any).source_raw || '',
          utm_source: (normalizedLead as any).utm_source || (existingSameDateAnyStage as any).utm_source || '',
          utm_medium: (normalizedLead as any).utm_medium || (existingSameDateAnyStage as any).utm_medium || '',
          utm_campaign: (normalizedLead as any).utm_campaign || (existingSameDateAnyStage as any).utm_campaign || '',
          utm_content: (normalizedLead as any).utm_content || (existingSameDateAnyStage as any).utm_content || '',
          utm_term: (normalizedLead as any).utm_term || (existingSameDateAnyStage as any).utm_term || '',
          params: (normalizedLead as any).params || (existingSameDateAnyStage as any).params || '',
          address: (normalizedLead as any).address || (existingSameDateAnyStage as any).address || '',
          building: (normalizedLead as any).building || (existingSameDateAnyStage as any).building || '',
          brand: (normalizedLead as any).brand || (existingSameDateAnyStage as any).brand || '',
          pyeong: (normalizedLead as any).pyeong || (existingSameDateAnyStage as any).pyeong || '',
          preferredVisitDate: (normalizedLead as any).preferredVisitDate || (existingSameDateAnyStage as any).preferredVisitDate || '',
          dbTier: nextStage,
          status: nextStage,
          updatedAt: now,
        } as LeadRecord

        correctionRows.push({
          phone: existingSameDateAnyStage.phone,
          stage: existingSameDateAnyStage.dbTier,
          matchDate: existingSameDateAnyStage.date,
          registeredAt: (existingSameDateAnyStage as any).registeredAt,
          consultingNumber: (refreshed as any).consultingNumber,
          patch: {
            stage: shouldCorrectStage ? nextStage : undefined,
            dbTier: shouldCorrectStage ? nextStage : undefined,
            channel: refreshed.channel,
            subChannel: refreshed.subChannel,
            source_raw: (refreshed as any).source_raw,
            utm_source: (refreshed as any).utm_source,
            utm_medium: (refreshed as any).utm_medium,
            utm_campaign: (refreshed as any).utm_campaign,
            utm_content: (refreshed as any).utm_content,
            utm_term: (refreshed as any).utm_term,
            params: (refreshed as any).params,
            address: (refreshed as any).address,
            building: (refreshed as any).building,
            brand: (refreshed as any).brand,
            pyeong: (refreshed as any).pyeong,
            preferredVisitDate: (refreshed as any).preferredVisitDate,
            status: shouldCorrectStage ? nextStage : (refreshed.status || 'valid'),
            updatedBy: (refreshed as any).operator || 'DB 업로드',
            updatedAt: now,
          },
        })
        byPhoneStageDate.delete(`${existingSameDateAnyStage.phone}_${existingSameDateAnyStage.dbTier}_${existingSameDateAnyStage.date}`)
        byPhoneStageDate.delete(`${existingSameDateAnyStage.phone}_${baseTier(existingSameDateAnyStage.dbTier)}_${existingSameDateAnyStage.date}`)
        byPhoneStageDate.set(`${refreshed.phone}_${refreshed.dbTier}_${refreshed.date}`, refreshed)
        byPhoneStageDate.set(`${refreshed.phone}_${baseTier(refreshed.dbTier)}_${refreshed.date}`, refreshed)
        byPhoneDate.set(`${refreshed.phone}_${refreshed.date}`, refreshed)
        rememberLead(refreshed)
        changed++
        refreshedExisting++
      }
      continue
    }
    if (existingSameDay) {
      if (shouldRefreshExistingAttribution(existingSameDay, normalizedLead)) {
        const refreshed: LeadRecord = {
          ...existingSameDay,
          channel: normalizedLead.channel || existingSameDay.channel,
          subChannel: normalizedLead.subChannel || existingSameDay.subChannel || '',
          source_raw: (normalizedLead as any).source_raw || (existingSameDay as any).source_raw || '',
          utm_source: (normalizedLead as any).utm_source || (existingSameDay as any).utm_source || '',
          utm_medium: (normalizedLead as any).utm_medium || (existingSameDay as any).utm_medium || '',
          utm_campaign: (normalizedLead as any).utm_campaign || (existingSameDay as any).utm_campaign || '',
          utm_content: (normalizedLead as any).utm_content || (existingSameDay as any).utm_content || '',
          utm_term: (normalizedLead as any).utm_term || (existingSameDay as any).utm_term || '',
          params: (normalizedLead as any).params || (existingSameDay as any).params || '',
          address: (normalizedLead as any).address || (existingSameDay as any).address || '',
          building: (normalizedLead as any).building || (existingSameDay as any).building || '',
          brand: (normalizedLead as any).brand || (existingSameDay as any).brand || '',
          pyeong: (normalizedLead as any).pyeong || (existingSameDay as any).pyeong || '',
          preferredVisitDate: (normalizedLead as any).preferredVisitDate || (existingSameDay as any).preferredVisitDate || '',
          updatedAt: now,
        } as LeadRecord

        correctionRows.push({
          phone: existingSameDay.phone,
          stage: existingSameDay.dbTier,
          matchDate: existingSameDay.date,
          registeredAt: (existingSameDay as any).registeredAt,
          consultingNumber: (refreshed as any).consultingNumber,
          patch: {
            channel: refreshed.channel,
            subChannel: refreshed.subChannel,
            source_raw: (refreshed as any).source_raw,
            utm_source: (refreshed as any).utm_source,
            utm_medium: (refreshed as any).utm_medium,
            utm_campaign: (refreshed as any).utm_campaign,
            utm_content: (refreshed as any).utm_content,
            utm_term: (refreshed as any).utm_term,
            params: (refreshed as any).params,
            address: (refreshed as any).address,
            building: (refreshed as any).building,
            brand: (refreshed as any).brand,
            pyeong: (refreshed as any).pyeong,
            preferredVisitDate: (refreshed as any).preferredVisitDate,
            status: refreshed.status || 'valid',
            updatedBy: (refreshed as any).operator || 'DB 업로드',
            updatedAt: now,
          },
        })
        byPhoneStageDate.set(`${refreshed.phone}_${refreshed.dbTier}_${refreshed.date}`, refreshed)
        byPhoneStageDate.set(`${refreshed.phone}_${baseTier(refreshed.dbTier)}_${refreshed.date}`, refreshed)
        byPhoneDate.set(`${refreshed.phone}_${refreshed.date}`, refreshed)
        rememberLead(refreshed)
        changed++
        refreshedExisting++
      }
      continue
    }

    const prevBest = bestByPhone.get(normalizedLead.phone)
    const hasSameStageBefore = stageSeenByPhone.get(normalizedLead.phone)?.has(bTier)
    if (hasSameStageBefore && (bTier === 'first' || bTier === 'second')) {
      normalizedLead.dbTier = reentryTier(bTier)
    }

    const finalLead = prevBest ? upgradeLead(prevBest, normalizedLead, now) : normalizedLead

    byPhoneStageDate.set(`${finalLead.phone}_${finalLead.dbTier}_${finalLead.date}`, finalLead)
    byPhoneStageDate.set(`${finalLead.phone}_${baseTier(finalLead.dbTier)}_${finalLead.date}`, finalLead)
    byPhoneDate.set(`${finalLead.phone}_${finalLead.date}`, finalLead)
    if (!stageSeenByPhone.has(finalLead.phone)) stageSeenByPhone.set(finalLead.phone, new Set())
    stageSeenByPhone.get(finalLead.phone)!.add(baseTier(finalLead.dbTier))
    const currentBest = bestByPhone.get(finalLead.phone)
    if (!currentBest || tierRank(finalLead.dbTier) > tierRank(currentBest.dbTier)) bestByPhone.set(finalLead.phone, finalLead)
    rememberLead(finalLead)
    dashboardToAppend.push(finalLead)
    changed++
  }

  // RAW 시트와 대시보드 원장은 서로 다른 시트이므로 병렬 저장한다.
  // 같은 DASHBOARD_LEADS를 수정하는 보정/신규 저장만 순서를 유지한다.
  const rawWrites: Promise<any>[] = []
  if (firstRaw.length) rawWrites.push(postSheetRows('firstRaw', rawRowsFromLeads(firstRaw), '/upload-db'))
  if (secondRaw.length) rawWrites.push(postSheetRows('secondRaw', rawRowsFromLeads(secondRaw), '/upload-db'))

  const dashboardWrite = (async () => {
    if (correctionRows.length) await postSheetRows('leadCorrections', correctionRows, '/upload-db')
    if (dashboardToAppend.length) await postSheetRows('leads', dashboardRowsFromLeads(dashboardToAppend), '/upload-db')
  })()

  await Promise.all([...rawWrites, dashboardWrite])

  notifyDataUpdated()
  return {
    changed,
    inserted: dashboardToAppend.length,
    refreshedExisting,
    dateCorrections: correctionRows.length,
    firstRaw: firstRaw.length,
    secondRaw: secondRaw.length,
    received: leads.length,
  }
}


function rawLeadSortValue(lead: LeadRecord): string {
  return String((lead as any).registeredAt || lead.date || '')
}

function hasLeadOwner(lead?: LeadRecord) {
  const owner = String((lead as any)?.salesOwner || '').trim()
  return !!owner && owner !== '-' && owner !== '미배정' && owner !== '시스템'
}

function chooseRawLeadForOwner(current: LeadRecord | undefined, next: LeadRecord) {
  if (!current) return next
  const currentHasOwner = hasLeadOwner(current)
  const nextHasOwner = hasLeadOwner(next)
  if (!currentHasOwner && nextHasOwner) return next
  if (currentHasOwner && !nextHasOwner) return current
  return rawLeadSortValue(next).localeCompare(rawLeadSortValue(current)) > 0 ? next : current
}

function managementStage(row: any): DBTier {
  const type = String(row.consultingType ?? row.consulting_type ?? '').toLowerCase().replace(/[\s_\-\/]/g, '')
  if (type.includes('리타겟') || type.includes('retarget')) return 'retarget'
  if (type.includes('로켓견적확인') || type.includes('견적확인') || type.includes('rocketestimate')) return 'first'
  // 방문요청만 먼저 들어온 예외도 기존 수동 업로드와 동일하게 2차 기반으로 보존하고,
  // 실제 3차 표시는 ConsultingStatusEvent에서 별도로 계산한다.
  return 'second'
}

function isManagementTestRow(row: any, phone: string) {
  const name = String(row.customerName ?? row.name ?? '').toLowerCase()
  const status = String(row.status ?? '').toLowerCase()
  const testPhones = new Set([
    '01012341234', '01000000000', '01011111111', '01099999999',
    '01022222222', '01033333333',
  ])
  return Boolean(
    row.isDeleted || row.isTest || EXCLUDED_LEAD_STATUSES.has(status) ||
    testPhones.has(phone) || /^0100{6,}$/.test(phone) ||
    name.includes('test') || name.includes('테스트') || name.includes('이음마케팅') ||
    name.includes('이음 마케팅') || name.includes('전환테스트') ||
    name.includes('이동일테스트') || name.includes('함형석')
  )
}

function addressRegion(address: unknown) {
  const parts = String(address ?? '').trim().split(/\s+/)
  const region = String(parts[0] || '')
    .replace('서울특별시', '서울').replace('부산광역시', '부산').replace('대구광역시', '대구')
    .replace('인천광역시', '인천').replace('광주광역시', '광주').replace('대전광역시', '대전')
    .replace('울산광역시', '울산').replace('세종특별자치시', '세종')
    .replace('경기도', '경기').replace('강원특별자치도', '강원').replace('강원도', '강원')
    .replace('충청북도', '충북').replace('충청남도', '충남')
    .replace('전북특별자치도', '전북').replace('전라북도', '전북').replace('전라남도', '전남')
    .replace('경상북도', '경북').replace('경상남도', '경남').replace('제주특별자치도', '제주')
  return { region, district: String(parts[1] || '') }
}

function buildLeadRowsFromManagementApi(utmRows: any[], consultingRows: any[], mappings: MappingRow[]): LeadRecord[] {
  const utmByConsulting = new Map<string, any>()
  const utmByPhoneDate = new Map<string, any>()
  utmRows.forEach((row: any) => {
    const consultingNumber = String(row.consultingNumber || '').trim()
    const phone = normalizePhone(row.phone)
    const date = normalizeDate(row.registeredAt || row.updatedAt, new Date())
    if (consultingNumber) utmByConsulting.set(consultingNumber, row)
    if (phone && date) utmByPhoneDate.set(`${phone}_${date}`, row)
  })

  const deduped = new Map<string, LeadRecord>()
  consultingRows
    .slice()
    .sort((a: any, b: any) => String(a.registeredAt || '').localeCompare(String(b.registeredAt || '')))
    .forEach((row: any, index: number) => {
      const phone = normalizePhone(row.phone)
      if (!/^01[0-9]{8,9}$/.test(phone) || isManagementTestRow(row, phone)) return
      const date = normalizeDate(row.registeredAt || row.updatedAt, new Date())
      const consultingNumber = String(row.consultingNumber || '').trim()
      const utm = utmByConsulting.get(consultingNumber) || utmByPhoneDate.get(`${phone}_${date}`) || {}
      const address = String(row.address || utm.address || '')
      const location = addressRegion(address)
      const stage = managementStage(row)
      const estimateAmount = row.externalWindowEstimateAmount ?? utm.externalWindowEstimateAmount ?? null
      const normalized = normalizeLead({
        ...utm,
        ...row,
        phone,
        name: row.customerName || utm.customerName || '',
        date,
        stage,
        dbTier: stage,
        status: stage,
        consultingStatusTier: stage,
        sourceKind: 'second_raw',
        source_file: 'management_api',
        source_raw: row.sourceRaw || utm.sourceRaw || '',
        utm_source: utm.utmSource || '',
        utm_medium: utm.utmMedium || '',
        utm_campaign: utm.utmCampaign || '',
        utm_content: utm.utmContent || '',
        utm_term: utm.utmTerm || '',
        params: utm.params || '',
        address,
        building: row.buildingName || utm.buildingName || '',
        region: location.region,
        district: location.district,
        operator: row.receptionist || '',
        salesOwner: row.salesOwner || '',
        preferredVisitDate: row.preferredVisitDate || '',
        consultingStatus: row.consultingStatus || '',
        externalWindowEstimateAmount: estimateAmount,
        externalWindowEstimateUpdatedAt: row.externalWindowEstimateUpdatedAt || '',
        externalWindowEstimateVatIncluded: row.externalWindowEstimateVatIncluded ?? utm.externalWindowEstimateVatIncluded,
        uploadedAt: row.updatedAt || row.registeredAt || new Date().toISOString(),
      }, index, mappings)

      const key = `${normalized.phone}_${baseTier(normalized.dbTier)}_${normalized.date}`
      const previous = deduped.get(key)
      if (!previous || rawLeadSortValue(normalized) >= rawLeadSortValue(previous)) deduped.set(key, normalized)
    })

  return Array.from(deduped.values()).sort((a, b) => rawLeadSortValue(a).localeCompare(rawLeadSortValue(b)))
}

function buildLeadRowsFromRaw(firstRawRows: any[], secondRawRows: any[], mappings: MappingRow[]): LeadRecord[] {
  const firstLeads = firstRawRows
    .map((row, i) => normalizeLead({
      ...row,
      stage: row._parsed_stage || row.stage || row.dbTier || 'first',
      dbTier: row._parsed_stage || row.stage || row.dbTier || 'first',
      source_file: 'first_db',
      sourceKind: 'first_raw',
    }, i, mappings))
    .filter((r: LeadRecord) => r.phone)
    .filter((r: LeadRecord) => !isExplicitDateCorrectionLead(r))
    .sort((a: LeadRecord, b: LeadRecord) => rawLeadSortValue(a).localeCompare(rawLeadSortValue(b)))

  const firstByPhone = new Map<string, LeadRecord>()
  firstLeads.forEach((lead: LeadRecord) => {
    firstByPhone.set(lead.phone, chooseRawLeadForOwner(firstByPhone.get(lead.phone), lead))
  })

  const secondLeads = secondRawRows
    .map((row, i) => normalizeLead({
      ...row,
      stage: row._parsed_stage || row.stage || row.dbTier || 'second',
      dbTier: row._parsed_stage || row.stage || row.dbTier || 'second',
      source_file: 'second_db',
      sourceKind: 'second_raw',
    }, i, mappings))
    .filter((r: LeadRecord) => r.phone)
    .filter((r: LeadRecord) => !isExplicitDateCorrectionLead(r))
    .map((lead: LeadRecord) => {
      const first = firstByPhone.get(lead.phone)
      if (!first) return lead
      return {
        ...lead,
        params: (lead as any).params || (first as any).params || '',
        address: (lead as any).address || (first as any).address || '',
        building: (lead as any).building || (first as any).building || '',
        brand: (lead as any).brand || (first as any).brand || '',
        pyeong: (lead as any).pyeong || (first as any).pyeong || '',
        salesOwner: (lead as any).salesOwner || (first as any).salesOwner || '',
        operator: (lead as any).operator || (first as any).operator || '',
      } as LeadRecord
    })

  const combined = [...firstLeads, ...secondLeads]
    .sort((a: LeadRecord, b: LeadRecord) => rawLeadSortValue(a).localeCompare(rawLeadSortValue(b)))

  // 중복 기준은 같은 연락처 + 같은 DB단계 + 같은 날짜만 제외.
  // 같은 연락처 + 같은 DB단계 + 다른 날짜는 재인입으로 반드시 살림.
  const seen = new Set<string>()
  const out: LeadRecord[] = []
  combined.forEach((lead: LeadRecord) => {
    const base = baseTier(lead.dbTier)
    const key = `${lead.phone}_${base}_${lead.date}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({ ...lead, dbTier: base } as LeadRecord)
  })
  return out
}

function mergeDashboardEdits(rawLeads: LeadRecord[], dashboardLeads: LeadRecord[]): LeadRecord[] {
  const editMap = new Map<string, LeadRecord>()
  dashboardLeads.forEach((lead: LeadRecord) => {
    const key = `${lead.phone}_${baseTier(lead.dbTier)}_${lead.date}`
    editMap.set(key, lead)
  })

  return rawLeads.map((lead: LeadRecord) => {
    const key = `${lead.phone}_${baseTier(lead.dbTier)}_${lead.date}`
    const edited = editMap.get(key)
    if (!edited) return lead
    return {
      ...lead,
      // 상담원이 화면에서 수정한 값은 유지
      consultationResult: (edited as any).consultationResult || (lead as any).consultationResult || '',
      memo: (edited as any).memo || (lead as any).memo || '',
    status: (edited as any).status || (lead as any).status || 'valid',
      // 작업자는 원본 접수자 기준이 우선. 단, 수기/수정으로 직접 입력된 경우만 유지 가능
      operator: (lead as any).operator || (edited as any).operator || '',
      salesOwner: (lead as any).salesOwner || (edited as any).salesOwner || '',
      changeHistory: (edited as any).changeHistory || (lead as any).changeHistory || '',
    } as LeadRecord
  })
}

function applyReentryClassification(leads: LeadRecord[]): LeadRecord[] {
  const asc = [...leads].sort((a, b) => {
    const ar = String((a as any).registeredAt || a.date || '')
    const br = String((b as any).registeredAt || b.date || '')
    return ar.localeCompare(br)
  })

  const seenDatesByPhoneStage = new Map<string, Set<string>>()

  return asc.map((lead) => {
    const base = baseTier(lead.dbTier)
    if (base !== 'first' && base !== 'second') return lead

    const key = `${lead.phone}_${base}`
    const seenDates = seenDatesByPhoneStage.get(key) || new Set<string>()
    const hasPreviousDifferentDate = Array.from(seenDates).some(d => d !== lead.date)
    seenDates.add(lead.date)
    seenDatesByPhoneStage.set(key, seenDates)

    if (!hasPreviousDifferentDate) {
      return { ...lead, dbTier: base } as LeadRecord
    }

    return { ...lead, dbTier: reentryTier(base) } as LeadRecord
  })
}

async function fetchConsultingRawLeadsUncached(startDate?: string, endDate?: string): Promise<LeadRecord[]> {
  const [managementConsultings, managementUtms] = await Promise.all([
    tryManagementRows('consultings'),
    tryManagementRows('consulting-utms'),
  ])
  if (managementConsultings && managementUtms) {
    const mappings = await fetchMappings()
    return applyReentryClassification(buildLeadRowsFromManagementApi(managementUtms, managementConsultings, mappings))
      .filter((row: LeadRecord) => inRange(row.date, startDate, endDate))
      .sort((a, b) => String(b.registeredAt || b.date).localeCompare(String(a.registeredAt || a.date)))
  }

  const [mappings, firstRawRows, secondRawRows] = await Promise.all([
    fetchMappings(),
    getSheetRows('firstRaw').catch(() => []),
    getSheetRows('secondRaw').catch(() => []),
  ])
  const rawLeads = buildLeadRowsFromRaw(firstRawRows, secondRawRows, mappings)
  const rawMetaLookup = buildRawMetaLookup(firstRawRows, secondRawRows)
  const rawAttributionLookup = directSalesRawLookup(secondRawRows)
  return applyReentryClassification(rawLeads)
    .filter((r: LeadRecord) => !EXCLUDED_LEAD_STATUSES.has(String(r.status || '').toLowerCase()))
    .map((r: LeadRecord) => rawMetaLookup.size ? enrichMetaFromRaw(r, rawMetaLookup) : r)
    .map((r: LeadRecord) => rawAttributionLookup.size ? applyRawAttribution(r, rawAttributionLookup) : r)
    .filter((r: LeadRecord) => inRange(r.date, startDate, endDate))
    .sort((a: LeadRecord, b: LeadRecord) => String((b as any).registeredAt || b.date).localeCompare(String((a as any).registeredAt || a.date)))
}

export function fetchConsultingRawLeads(startDate?: string, endDate?: string): Promise<LeadRecord[]> {
  const cacheable = !startDate && !endDate
  if (!cacheable) return fetchConsultingRawLeadsUncached(startDate, endDate)
  if (computedRawLeads) return Promise.resolve(computedRawLeads)
  if (!computedRawLeadsPromise) {
    const generation = computedDataGeneration
    const promise = fetchConsultingRawLeadsUncached()
      .then(leads => {
        if (generation === computedDataGeneration) computedRawLeads = leads
        return leads
      })
      .finally(() => { if (computedRawLeadsPromise === promise) computedRawLeadsPromise = null })
    computedRawLeadsPromise = promise
  }
  return computedRawLeadsPromise
}

async function fetchLeadsUncached(startDate?: string, endDate?: string, options: { includeRawMeta?: boolean; includeRawAttribution?: boolean } = {}): Promise<LeadRecord[]> {
  const canUseDerivedSnapshot = MANAGEMENT_API_ENABLED && !startDate && !endDate && !options.includeRawMeta && !options.includeRawAttribution
  if (canUseDerivedSnapshot) {
    const persisted = await readDerivedSnapshot<LeadRecord>('derived:leads')
    if (persisted) return persisted
  }
  const [managementConsultings, managementUtms] = await Promise.all([
    tryManagementRows('consultings'),
    tryManagementRows('consulting-utms'),
  ])
  if (managementConsultings && managementUtms) {
    const mappings = await fetchMappings()
    const result = applyReentryClassification(buildLeadRowsFromManagementApi(managementUtms, managementConsultings, mappings))
      .filter((row: LeadRecord) => !EXCLUDED_LEAD_STATUSES.has(String(row.status || '').toLowerCase()))
      .filter((row: LeadRecord) => inRange(row.date, startDate, endDate))
      .sort((a, b) => String(b.registeredAt || b.date).localeCompare(String(a.registeredAt || a.date)))
    if (canUseDerivedSnapshot) await writeManagementSnapshot('derived:leads', result)
    return result
  }

  let mappings: MappingRow[] = []
  let leadRows: any[] = []
  let firstRawRows: any[] = []
  let secondRawRows: any[] = []

  if (options.includeRawMeta) {
    ;[mappings, leadRows, firstRawRows, secondRawRows] = await Promise.all([
      fetchMappings(),
      getSheetRows('leads'),
      getSheetRows('firstRaw').catch(() => []),
      getSheetRows('secondRaw').catch(() => []),
    ])
  } else if (options.includeRawAttribution) {
    ;[mappings, leadRows, secondRawRows] = await Promise.all([
      fetchMappings(),
      getSheetRows('leads'),
      getSheetRows('secondRaw').catch(() => []),
    ])
  } else {
    ;[mappings, leadRows] = await Promise.all([fetchMappings(), getSheetRows('leads')])
  }

  if (leadRows.length === 0 && firstRawRows.length === 0 && secondRawRows.length === 0) {
    ;[firstRawRows, secondRawRows] = await Promise.all([
      getSheetRows('firstRaw').catch(() => []),
      getSheetRows('secondRaw').catch(() => []),
    ])
  }

  let sourceRows = leadRows

  // 안전장치: DASHBOARD_LEADS가 비어 있는데 RAW만 쌓인 경우에만 1회 재생성한다.
  // 이 조건이 아니면 RAW를 매번 읽지 않아서 새로고침/DB관리 로딩이 빨라진다.
  if (!leadRows || leadRows.length === 0) {
    if (firstRawRows.length > 0 || secondRawRows.length > 0) {
      const rebuilt = buildLeadRowsFromRaw(firstRawRows, secondRawRows, mappings)
      sourceRows = dashboardRowsFromLeads(rebuilt)
      try {
        await postSheetRows('leads', sourceRows)
      } catch (err) {
        console.error('DASHBOARD_LEADS 자동 재생성 저장 실패:', err)
      }
    }
  }

  const rawMetaLookup = options.includeRawMeta || firstRawRows.length > 0 || secondRawRows.length > 0 ? buildRawMetaLookup(firstRawRows, secondRawRows) : new Map<string, any>()
  const rawAttributionLookup = options.includeRawAttribution || options.includeRawMeta ? directSalesRawLookup(secondRawRows) : new Map<string, { channel: Channel; subChannel: string; source_raw: string }>()
  const normalizedAll = sourceRows
    .map((row, i) => normalizeLead(row, i, mappings))
    .filter((r: LeadRecord) => r.phone)
    .filter((r: LeadRecord) => !EXCLUDED_LEAD_STATUSES.has(String(r.status || '').toLowerCase()))
    .map((r: LeadRecord) => rawMetaLookup.size ? enrichMetaFromRaw(r, rawMetaLookup) : r)
    .map((r: LeadRecord) => rawAttributionLookup.size ? applyRawAttribution(r, rawAttributionLookup) : r)

  // 재인입 표시/집계는 저장된 DASHBOARD_LEADS 기준으로 가볍게 보정한다.
  // 같은 번호 + 같은 단계 + 다른 날짜가 있으면 first_reentry / second_reentry로 분류된다.
  const classifiedAll = applyReentryClassification(normalizedAll)

  return classifiedAll
    .filter((r: LeadRecord) => inRange(r.date, startDate, endDate))
    .sort((a: LeadRecord, b: LeadRecord) => String((b as any).registeredAt || b.date).localeCompare(String((a as any).registeredAt || a.date)))
}

export function fetchLeads(startDate?: string, endDate?: string, options: { includeRawMeta?: boolean; includeRawAttribution?: boolean } = {}): Promise<LeadRecord[]> {
  const cacheable = !startDate && !endDate && !options.includeRawMeta && !options.includeRawAttribution
  const richCacheable = !startDate && !endDate && options.includeRawMeta && !options.includeRawAttribution
  if (richCacheable) {
    if (computedRichLeads) return Promise.resolve(computedRichLeads)
    if (!computedRichLeadsPromise) {
      const generation = computedDataGeneration
      const promise = fetchLeadsUncached(undefined, undefined, options)
        .then(leads => {
          if (generation === computedDataGeneration) computedRichLeads = leads
          return leads
        })
        .finally(() => { if (computedRichLeadsPromise === promise) computedRichLeadsPromise = null })
      computedRichLeadsPromise = promise
    }
    return computedRichLeadsPromise
  }
  if (!cacheable) return fetchLeadsUncached(startDate, endDate, options)
  if (computedLeads) return Promise.resolve(computedLeads)
  if (!computedLeadsPromise) {
    const generation = computedDataGeneration
    const promise = fetchLeadsUncached()
      .then(leads => {
        if (generation === computedDataGeneration) computedLeads = leads
        return leads
      })
      .finally(() => { if (computedLeadsPromise === promise) computedLeadsPromise = null })
    computedLeadsPromise = promise
  }
  return computedLeadsPromise
}

// ─── Ad Spend ────────────────────────────────────────────
export async function uploadAdSpend(records: Omit<AdSpend, 'id'>[], options: { replaceExisting?: boolean } = {}) {
  const mappings = await fetchMappings()
  const rows = records.map((r) => {
    const spend = normalizeSpend(r, 0, mappings)
    return {
      date: spend.date,
      channel: spend.channel,
      subChannel: spend.subChannel || '',
      campaign: spend.campaign || '',
      amount: spend.amount,
      memo: spend.memo || '',
      registrant: spend.registrant || '',
    }
  })

  if (rows.length > 0) await postSheetRows(options.replaceExisting ? 'adSpendReplace' : 'adSpend', rows)
  notifyDataUpdated()
}

function adSpendIdentity(spend: Pick<AdSpend, 'date' | 'channel' | 'subChannel' | 'campaign'>) {
  return {
    date: spend.date,
    channel: spend.channel,
    subChannel: spend.subChannel || '',
    campaign: spend.campaign || '',
  }
}

export async function updateAdSpendRecord(original: AdSpend, next: Omit<AdSpend, 'id'>) {
  const normalized = normalizeSpend(next)
  const res = await fetch(SHEET_API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({
      type: 'updateAdSpend',
      token: getAuthToken(),
      menu: currentMenu(),
      original: adSpendIdentity(original),
      patch: {
        date: normalized.date,
        channel: normalized.channel,
        subChannel: normalized.subChannel || '',
        campaign: normalized.campaign || '',
        amount: normalized.amount,
        memo: normalized.memo || '',
        registrant: normalized.registrant || '',
      },
    }),
  })
  if (!res.ok) throw new Error('광고비 수정에 실패했습니다.')
  const data = await res.json()
  if (data?.error === 'Invalid type') throw new Error('광고비 관리 기능을 사용하려면 Apps Script를 최신 코드로 다시 배포해야 합니다.')
  if (data?.error === 'duplicate ad spend') throw new Error('같은 날짜·매체·상세매체·캠페인의 광고비가 이미 있습니다.')
  handleDataError(data)
  invalidateSheetCache('adSpend')
  notifyDataUpdated()
  return data
}

export async function deleteAdSpendRecord(original: AdSpend) {
  const res = await fetch(SHEET_API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ type: 'deleteAdSpend', token: getAuthToken(), menu: currentMenu(), original: adSpendIdentity(original) }),
  })
  if (!res.ok) throw new Error('광고비 삭제에 실패했습니다.')
  const data = await res.json()
  if (data?.error === 'Invalid type') throw new Error('광고비 관리 기능을 사용하려면 Apps Script를 최신 코드로 다시 배포해야 합니다.')
  handleDataError(data)
  invalidateSheetCache('adSpend')
  notifyDataUpdated()
  return data
}

export async function fetchAdSpend(startDate?: string, endDate?: string): Promise<AdSpend[]> {
  const [mappings, spendRows] = await Promise.all([fetchMappings(), getSheetRows('adSpend')])
  return spendRows
    .map((row, i) => normalizeSpend(row, i, mappings))
    .filter((r: AdSpend) => inRange(r.date, startDate, endDate))
    .sort((a: AdSpend, b: AdSpend) => b.date.localeCompare(a.date))
}

function projectRowsFromProjects(projects: Omit<ProjectRecord, 'id' | 'uploadedAt'>[]) {
  const uploadedAt = new Date().toISOString()
  return projects.map(project => ({
    projectNumber: project.projectNumber || '',
    consultingNumber: project.consultingNumber || '',
    contractDate: project.contractDate,
    depositDate: project.depositDate || '',
    customerName: project.customerName,
    phone: project.phone,
    region: project.region || '',
    district: project.district || '',
    address: project.address || '',
    contractAmount: project.contractAmount || 0,
    salesOwner: project.salesOwner || '',
    paymentStatus: project.paymentStatus || '',
    rawStatus: project.rawStatus || '',
    status: project.status,
    channel: project.channel || '',
    subChannel: project.subChannel || '',
    sourceRaw: project.sourceRaw || '',
    matchKey: project.matchKey || project.consultingNumber || project.phone || project.projectNumber || '',
    uploadedAt,
  }))
}

export async function saveProjects(projects: Omit<ProjectRecord, 'id' | 'uploadedAt'>[]) {
  const rows = projectRowsFromProjects(projects)
  if (rows.length > 0) await postSheetRows('projectsReplace', rows, '/upload-projects')
  notifyDataUpdated()
}

export async function uploadProjectFile(file: File) {
  const { parseProjectsExcel } = await import('./projectParser')
  const parsed = await parseProjectsExcel(file)
  await saveProjects(parsed.valid)
  return parsed
}

async function fetchProjectsUncached(startDate?: string, endDate?: string): Promise<ProjectRecord[]> {
  const managementProjects = await tryManagementRows('projects')
  if (managementProjects) {
    const mappings = await fetchMappings()
    return managementProjects
      .map((row, index) => normalizeProject({
        ...row,
        rawStatus: row.projectStatus || '',
        status: row.isTest ? 'test' : (row.isCanceled || row.isDeleted ? 'canceled' : (row.depositDate ? 'contracted' : 'pending')),
        uploadedAt: row.updatedAt || new Date().toISOString(),
      }, index, mappings))
      .filter(project => project.contractDate && inRange(project.contractDate, startDate, endDate))
      .sort((a, b) => b.contractDate.localeCompare(a.contractDate))
  }

  const [mappings, rows] = await Promise.all([fetchMappings(), getSheetRows('projects')])
  return rows
    .map((row, i) => normalizeProject(row, i, mappings))
    .filter(project => project.contractDate && inRange(project.contractDate, startDate, endDate))
    .sort((a, b) => b.contractDate.localeCompare(a.contractDate))
}

export function fetchProjects(startDate?: string, endDate?: string): Promise<ProjectRecord[]> {
  const cacheable = !startDate && !endDate
  if (!cacheable) return fetchProjectsUncached(startDate, endDate)
  if (computedProjects) return Promise.resolve(computedProjects)
  if (!computedProjectsPromise) {
    const generation = computedDataGeneration
    const promise = fetchProjectsUncached()
      .then(projects => {
        if (generation === computedDataGeneration) computedProjects = projects
        return projects
      })
      .finally(() => { if (computedProjectsPromise === promise) computedProjectsPromise = null })
    computedProjectsPromise = promise
  }
  return computedProjectsPromise
}

export type DashboardContractDaily = {
  date: string
  contractCount: number
  contractAmount: number
}

async function fetchDashboardContractsUncached(): Promise<DashboardContractDaily[]> {
  if (MANAGEMENT_API_ENABLED) {
    const persisted = await readDerivedSnapshot<DashboardContractDaily>('derived:dashboard-contracts')
    if (persisted) return persisted
    const projects = await fetchProjects()
    if (projects.length) {
      const daily = new Map<string, DashboardContractDaily>()
      projects
        .filter(project => project.status === 'contracted' && Boolean(project.depositDate))
        .forEach(project => {
          const date = String(project.depositDate)
          const current = daily.get(date) || { date, contractCount: 0, contractAmount: 0 }
          current.contractCount += 1
          current.contractAmount += Number(project.contractAmount) || 0
          daily.set(date, current)
        })
      const result = Array.from(daily.values()).sort((a, b) => a.date.localeCompare(b.date))
      await writeManagementSnapshot('derived:dashboard-contracts', result)
      return result
    }
  }

  const rows = await getSheetRows('dashboardContracts')
  return rows
    .map(row => ({
      date: normalizeDate(row.date),
      contractCount: Number(row.contractCount) || 0,
      contractAmount: Number(row.contractAmount) || 0,
    }))
    .filter(row => /^\d{4}-\d{2}-\d{2}$/.test(row.date))
    .sort((a, b) => a.date.localeCompare(b.date))
}

export function fetchDashboardContracts(): Promise<DashboardContractDaily[]> {
  if (computedDashboardContracts) return Promise.resolve(computedDashboardContracts)
  if (!computedDashboardContractsPromise) {
    const generation = computedDataGeneration
    const promise = fetchDashboardContractsUncached()
      .then(rows => {
        if (generation === computedDataGeneration) computedDashboardContracts = rows
        return rows
      })
      .finally(() => { if (computedDashboardContractsPromise === promise) computedDashboardContractsPromise = null })
    computedDashboardContractsPromise = promise
  }
  return computedDashboardContractsPromise
}

export async function fetchKpiTargets(): Promise<KpiTarget[]> {
  const rows = await getSheetRows('kpiTargets')
  return rows
    .map(row => ({
      month: String(row.month || '').slice(0, 7),
      minDaily: Number(String(row.minDaily || '').replace(/[^0-9.]/g, '')) || 0,
      stretchDaily: Number(String(row.stretchDaily || '').replace(/[^0-9.]/g, '')) || 0,
      targetCpl: Number(String(row.targetCpl || '').replace(/[^0-9.]/g, '')) || 0,
      updatedBy: String(row.updatedBy || ''),
      updatedAt: String(row.updatedAt || ''),
    }))
    .filter(row => /^\d{4}-\d{2}$/.test(row.month))
}

export async function saveKpiTarget(target: KpiTarget) {
  const res = await fetch(SHEET_API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({
      type: 'saveKpiTarget',
      token: getAuthToken(),
      menu: currentMenu(),
      target,
    }),
  })
  if (!res.ok) throw new Error('KPI 목표 저장에 실패했습니다.')
  const data = await res.json()
  if (data?.error === 'Invalid type') throw new Error('KPI 목표 저장 기능을 사용하려면 최신 Apps Script를 배포해야 합니다.')
  handleDataError(data)
  invalidateSheetCache('kpiTargets')
  notifyDataUpdated()
  return data
}
