const seoulDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
})

function day(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? seoulDate.format(value) : ''
  const text = String(value ?? '').trim()
  const match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?=$|[ T])/.exec(text)
  if (!match) return ''
  const date = `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`
  if (!Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) return ''
  if (/T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) return day(new Date(text))
  return date
}

function first(row, keys) {
  for (const key of keys) {
    const value = row[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

function salesOwner(value) {
  const owner = String(value ?? '').trim()
  return /^(?:[-—]|없음|공란|미배정|미지정|시스템|배정.?취소|배정.?제외|테스트|unassigned)$/i.test(owner) ? '' : owner
}

function amount(value) {
  const number = Number(typeof value === 'string' ? value.replace(/[,\s원₩]/g, '') : value)
  return Number.isFinite(number) && number > 0 ? number : 0
}

function metrics() {
  return {
    rawDb: 0, recognizedDb: 0, assignedDb: 0, explicitAssignmentCanceledDb: 0,
    blankOwnerExcludedDb: 0, assignmentCanceledOrExcludedDb: 0, pendingAssignmentDb: 0,
    assignmentCanceledDb: 0, trulyUnassignedDb: 0, ownerMappingFailedDb: 0, otherUnassignedDb: 0,
    contractCount: 0, contractAmount: 0, excluded: { duplicate: 0, test: 0, invalid: 0, deleted: 0 },
    quoteSentCount: 'unavailable', measurementCompletedCount: 'unavailable',
  }
}

function exclusion(row) {
  const status = String(row.status || '').trim().toLowerCase()
  const phone = String(row.phone ?? '').replace(/\D/g, '')
  const name = String(row.customerName ?? row.name ?? '')
  if (row.isDeleted === true || status === 'deleted') return 'deleted'
  if (row.isTest === true || status === 'test' || /테스트|test|이음\s*마케팅|함형석/i.test(name) ||
      /^(?:0100{8}|01012341234|010([1-3])\1{7})$/.test(phone)) return 'test'
  if (status === 'duplicate') return 'duplicate'
  if (status === 'invalid' || !/^01[0-9]{8,9}$/.test(phone)) return 'invalid'
  return ''
}

function buildSalesDailyReport({ consultings, projects, states }, from, to) {
  const totals = metrics()
  const daily = new Map()
  const managers = new Map()
  const isInPeriod = date => date >= from && date <= to
  const today = day(new Date())
  const assignmentCoverage = { dated: 0, usingRegisteredDate: 0 }

  const bucket = (map, key, dimensions) => {
    if (!map.has(key)) map.set(key, { ...dimensions, ...metrics() })
    return map.get(key)
  }
  const cells = (date, owner) => {
    const salesManager = owner || '미배정'
    return [
      totals,
      bucket(daily, JSON.stringify([date, salesManager]), { date, salesManager }),
      bucket(managers, salesManager, { salesManager }),
    ]
  }
  const bump = (targets, field, value = 1) => {
    for (const target of targets) target[field] += value
  }

  for (const { payload: row } of consultings) {
    const owner = salesOwner(first(row, ['salesOwner', 'salesManagerName', '영업담당자']))
    const assignmentDate = day(first(row, [
      'assignedAt', 'assignmentDate', 'assignedDate', 'assignmentAt',
      'assignmentDatetime', 'salesAssignedAt', '배정일시', '배정일',
    ]))
    const date = (owner && assignmentDate) || day(row.registeredAt)
    if (!isInPeriod(date)) continue

    const targets = cells(date, owner)
    bump(targets, 'rawDb')
    const reason = exclusion(row)
    if (reason) {
      for (const target of targets) target.excluded[reason]++
      continue
    }
    bump(targets, 'recognizedDb')
    const status = [row.assignmentStatus, row.consultingStatus, row.status, row.salesOwner].join(' ')
    if (row.isAssignmentCanceled === true || /배정\s*취소|assignment[_ -]cancell?ed/i.test(status)) {
      bump(targets, 'explicitAssignmentCanceledDb')
      bump(targets, 'assignmentCanceledDb')
      bump(targets, 'assignmentCanceledOrExcludedDb')
    } else if (owner) {
      bump(targets, 'assignedDb')
      assignmentCoverage[assignmentDate ? 'dated' : 'usingRegisteredDate']++
    } else if (/미배정|\bunassigned\b/i.test(status)) {
      bump(targets, 'trulyUnassignedDb')
    } else if (date === today) {
      bump(targets, 'pendingAssignmentDb')
    } else {
      bump(targets, 'blankOwnerExcludedDb')
      bump(targets, 'assignmentCanceledOrExcludedDb')
    }
  }

  for (const { payload: row, consulting_owner: consultingOwner } of projects) {
    const depositDate = day(row.depositDate ?? row.deposit_date)
    const status = [row.projectStatus, row.rawStatus, row.status].join(' ')
    if (!isInPeriod(depositDate) || row.isTest === true || row.isDeleted === true || row.isCanceled === true ||
        /취소|환불|테스트|중복|무효|\b(?:cancell?ed|deleted|test|duplicate|invalid)\b/i.test(status)) continue
    const targets = cells(depositDate, salesOwner(row.salesOwner) || salesOwner(consultingOwner))
    bump(targets, 'contractCount')
    bump(targets, 'contractAmount', amount(row.contractAmount ?? row.totalAmount))
  }

  const lastUpdatedAt = states.map(state => new Date(state.last_success_at).toISOString()).sort()[0]
  return {
    success: true, report: 'sales-daily', timezone: 'Asia/Seoul', range: { from, to, inclusive: true },
    lastUpdatedAt, totals, bySalesManager: [...managers.values()], rows: [...daily.values()],
    assignmentCoverage,
    assignmentSummary: Object.fromEntries(Object.entries(totals).filter(([key]) =>
      /assignment|^assignedDb$|^blankOwner|^trulyUnassigned|^ownerMapping|^otherUnassigned/i.test(key))),
    availability: { quoteSentCount: 'unavailable', measurementCompletedCount: 'unavailable' },
    criteria: {
      source: '관리시스템 API 동기화 DB',
      datePolicy: '배정일이 있는 배정 건은 배정일, 그 외 컨설팅은 접수일, 계약은 계약금입금일 기준입니다.',
      contractPolicy: '계약금입금일이 확인된 프로젝트의 건수와 계약금액입니다.',
    },
    privacy: { personalDataIncluded: false },
  }
}

module.exports = { buildSalesDailyReport, day }
