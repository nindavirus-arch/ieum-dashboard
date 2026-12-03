const { timingSafeEqual } = require('node:crypto')
const { readSalesReportRows } = require('../server/managementStore')
const { buildSalesDailyReport, day } = require('../server/salesDailyReport')

function sendJson(res, status, data) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store, max-age=0')
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Report-Token')
  res.end(JSON.stringify(data))
}

function firstQueryValue(value) {
  return Array.isArray(value) ? value[0] : value
}

function hasProxyAccess(req) {
  const expected = process.env.REPORT_PROXY_TOKEN
  if (!expected) return false

  const queryToken =
    firstQueryValue(req.query?.token) ||
    firstQueryValue(req.query?.reportToken) ||
    firstQueryValue(req.query?.readToken)
  const headerToken = req.headers['x-report-token']
  const supplied = Buffer.from(String(queryToken || headerToken || ''))
  const required = Buffer.from(expected)
  return supplied.length === required.length && timingSafeEqual(supplied, required)
}

module.exports = async function salesDailyProxy(req, res) {
  if (req.method === 'OPTIONS') return sendJson(res, 200, { success: true })
  if (req.method !== 'GET') return sendJson(res, 405, { success: false, error: 'method not allowed' })
  if (!hasProxyAccess(req)) return sendJson(res, 403, { success: false, error: 'forbidden' })

  const from = day(firstQueryValue(req.query?.from))
  const to = day(firstQueryValue(req.query?.to))
  if (!from || !to) {
    return sendJson(res, 400, { success: false, error: 'from/to required. Use YYYY-MM-DD.' })
  }
  if (from > to) return sendJson(res, 400, { success: false, error: 'invalid range' })

  try {
    const source = await readSalesReportRows(from, to)
    if (source.states.length !== 2 || source.states.some(state => !state.last_success_at)) {
      return sendJson(res, 503, { success: false, error: '관리시스템 컨설팅·프로젝트의 최초 동기화가 필요합니다.' })
    }
    const report = buildSalesDailyReport(source, from, to)
    const syncDelayed = source.states.some(state => Boolean(state.last_error))
    return sendJson(res, 200, { ...report, syncDelayed, proxiedBy: 'vercel',
      proxyPrivacy: { appsScriptTokenExposed: false, personalDataIncluded: false },
    })
  } catch (error) {
    console.error('management sales report unavailable', error?.code || error?.name || 'unknown')
    return sendJson(res, 503, { success: false, error: '관리시스템 영업 집계를 불러오지 못했습니다.' })
  }
}
