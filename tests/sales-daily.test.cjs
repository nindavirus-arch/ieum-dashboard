const assert = require('node:assert/strict')
const test = require('node:test')
const { buildSalesDailyReport, day } = require('../server/salesDailyReport')

test('counts a November lead assigned in December and uses the Seoul date', () => {
  const report = buildSalesDailyReport({
    consultings: [
      { payload: { phone: '01022223333', registeredAt: '2026-11-29', assignedAt: '2026-11-30T15:10:00Z', salesOwner: '서울' } },
      { payload: { phone: '01022224444', registeredAt: '2026-12-02', salesOwner: '경기' } },
      { payload: { phone: '01022225555', registeredAt: '2026-12-02', salesOwner: '경기', assignmentStatus: '배정취소' } },
      { payload: { phone: '01022226666', registeredAt: '2026-12-02', salesOwner: '테스트', isTest: true } },
      { payload: { phone: '01022227777', registeredAt: '2026-12-01', assignedAt: '2026-12-05', salesOwner: '서울' } },
    ],
    projects: [
      { payload: { depositDate: '2026-12-03', contractAmount: '10,000,000원' }, consulting_owner: '경기' },
      { payload: { depositDate: '2026-12-03', contractAmount: 2, isCanceled: true } },
      { payload: { createdAt: '2026-12-03', contractAmount: 9 } },
    ],
    states: [
      { last_success_at: '2026-12-03T06:00:00Z' },
      { last_success_at: '2026-12-03T06:30:00Z' },
    ],
  }, '2026-12-01', '2026-12-03')

  assert.equal(report.totals.rawDb, 4)
  assert.equal(report.totals.recognizedDb, 3)
  assert.equal(report.totals.assignedDb, 2)
  assert.equal(report.totals.assignmentCanceledDb, 1)
  assert.equal(report.totals.contractCount, 1)
  assert.equal(report.totals.contractAmount, 10_000_000)
  assert.equal(report.bySalesManager.find(row => row.salesManager === '경기').contractCount, 1)
  assert.equal(report.lastUpdatedAt, '2026-12-03T06:00:00.000Z')
  assert.deepEqual(report.assignmentCoverage, { dated: 1, usingRegisteredDate: 1 })
  assert.doesNotMatch(JSON.stringify(report), /0102222/)
})

test('rejects invalid dates and keeps a Seoul date-only value', () => {
  assert.equal(day('2026-02-30'), '')
  assert.equal(day('2026.12.3'), '2026-12-03')
  assert.equal(day('2026-12-03T23:45:00+09:00'), '2026-12-03')
})
