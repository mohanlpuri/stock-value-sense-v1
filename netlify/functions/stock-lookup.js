const SHEET_ID     = process.env.GOOGLE_SHEET_ID_TRACKER
const CLIENT_EMAIL = process.env.GOOGLE_CLIENT_EMAIL
const PRIVATE_KEY  = (process.env.GOOGLE_PRIVATE_KEY || '').replace(/\\n/g, '\n')
const FINNHUB_KEY  = process.env.FINNHUB_API_KEY

// ─── Google JWT auth ───────────────────────────────────────────────────────────
async function getAccessToken() {
  const header = { alg: 'RS256', typ: 'JWT' }
  const now    = Math.floor(Date.now() / 1000)
  const claim  = {
    iss: CLIENT_EMAIL,
    scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now
  }
  const encode   = obj => Buffer.from(JSON.stringify(obj)).toString('base64url')
  const unsigned = encode(header) + '.' + encode(claim)
  const crypto   = require('crypto')
  const sign     = crypto.createSign('RSA-SHA256')
  sign.update(unsigned)
  const jwt = unsigned + '.' + sign.sign(PRIVATE_KEY, 'base64url')

  const res  = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + jwt
  })
  const data = await res.json()
  return data.access_token
}

// ─── Get the real sheetId (gid) of Sheet1 ────────────────────────────────────
async function getSheetId(token) {
  const url  = 'https://sheets.googleapis.com/v4/spreadsheets/' + SHEET_ID + '?fields=sheets.properties'
  const res  = await fetch(url, { headers: { 'Authorization': 'Bearer ' + token } })
  const data = await res.json()
  return data.sheets?.[0]?.properties?.sheetId ?? 0
}

// ─── Read all rows from Google Sheet ──────────────────────────────────────────
// Columns: A=Date B=Ticker C=Price D=52WH E=52WL F=PE G=BV H=PB I=PEG J=EV/EBITDA K=Analyst L=DivYield M=TipRanks N=Morningstar O=AISummary P=RevGrowth3Y Q=EPSGrowth3Y R=DebtToEquity S=FCF($M) T=ROIC U=Payout V=ForwardPE W=PriceTarget
async function readSheet(token) {
  const url  = 'https://sheets.googleapis.com/v4/spreadsheets/' + SHEET_ID + '/values/Sheet1!A:W'
  const res  = await fetch(url, { headers: { 'Authorization': 'Bearer ' + token } })
  const data = await res.json()
  return data.values || []
}

// ─── Color helpers ─────────────────────────────────────────────────────────────
const GREEN  = { red: 0.78, green: 0.93, blue: 0.78 }
const YELLOW = { red: 1.00, green: 0.95, blue: 0.70 }
const NONE   = { red: 1.00, green: 1.00, blue: 1.00 }

function makeColorRequest(sheetId, rowIndex, colIndex, color) {
  return {
    repeatCell: {
      range: {
        sheetId:          sheetId,
        startRowIndex:    rowIndex,
        endRowIndex:      rowIndex + 1,
        startColumnIndex: colIndex,
        endColumnIndex:   colIndex + 1
      },
      cell: { userEnteredFormat: { backgroundColor: color } },
      fields: 'userEnteredFormat.backgroundColor'
    }
  }
}

// ─── Apply cell highlighting via batchUpdate ───────────────────────────────────
async function applyHighlighting(token, sheetId, rowIndex, stock) {
  const requests = []

  if (stock.peRatio != null && stock.peRatio !== '') {
    const pe = parseFloat(stock.peRatio)
    if (!isNaN(pe)) requests.push(makeColorRequest(sheetId, rowIndex, 5, pe < 20 ? GREEN : pe > 40 ? YELLOW : NONE))
  }
  if (stock.pbRatio != null && stock.pbRatio !== '') {
    const pb = parseFloat(stock.pbRatio)
    if (!isNaN(pb)) requests.push(makeColorRequest(sheetId, rowIndex, 7, pb < 3 ? GREEN : pb > 10 ? YELLOW : NONE))
  }
  if (stock.pegRatio != null && stock.pegRatio !== '') {
    const peg = parseFloat(stock.pegRatio)
    if (!isNaN(peg)) requests.push(makeColorRequest(sheetId, rowIndex, 8, peg < 1 ? GREEN : NONE))
  }
  if (stock.evEbitda != null && stock.evEbitda !== '') {
    const ev = parseFloat(stock.evEbitda)
    if (!isNaN(ev)) requests.push(makeColorRequest(sheetId, rowIndex, 9, ev < 8 ? GREEN : NONE))
  }
  if (stock.tipRanks != null && stock.tipRanks !== '') {
    const tr = parseFloat(stock.tipRanks)
    if (!isNaN(tr)) requests.push(makeColorRequest(sheetId, rowIndex, 12, tr >= 8 ? GREEN : NONE))
  }
  if (stock.morningstar != null && stock.morningstar !== '') {
    const ms = parseInt(stock.morningstar)
    if (!isNaN(ms)) requests.push(makeColorRequest(sheetId, rowIndex, 13, ms >= 4 ? GREEN : NONE))
  }

  // 3-year growth: green at 10% or more a year, yellow if shrinking
  const growthColor = g => g >= 10 ? GREEN : g < 0 ? YELLOW : NONE
  const revG = parseFloat(stock.revGrowth3Y)
  const epsG = parseFloat(stock.epsGrowth3Y)
  requests.push(makeColorRequest(sheetId, rowIndex, 15, growthColor(revG)))
  requests.push(makeColorRequest(sheetId, rowIndex, 16, growthColor(epsG)))

  // Debt/equity: green at 1 or less, yellow above 2 or if equity is negative
  const de   = parseFloat(stock.debtToEquity)
  const fcf  = parseFloat(stock.freeCashFlow)
  const roic = parseFloat(stock.roic)
  requests.push(makeColorRequest(sheetId, rowIndex, 17, de < 0 || de > 2 ? YELLOW : de <= 1 ? GREEN : NONE))
  requests.push(makeColorRequest(sheetId, rowIndex, 18, fcf > 0 ? GREEN : fcf < 0 ? YELLOW : NONE))
  requests.push(makeColorRequest(sheetId, rowIndex, 19, growthColor(roic)))

  // Payout: green up to 60%, yellow above 90% or if negative (paying while losing money)
  const payout = parseFloat(stock.payoutRatio)
  const fpe    = parseFloat(stock.forwardPE)
  const upside = (parseFloat(stock.priceTarget) / parseFloat(stock.price) - 1) * 100
  requests.push(makeColorRequest(sheetId, rowIndex, 20, payout < 0 || payout > 90 ? YELLOW : payout > 0 && payout <= 60 ? GREEN : NONE))
  requests.push(makeColorRequest(sheetId, rowIndex, 21, fpe < 0 || fpe > 40 ? YELLOW : fpe < 20 ? GREEN : NONE))
  requests.push(makeColorRequest(sheetId, rowIndex, 22, growthColor(upside)))

  if (requests.length === 0) return

  const url  = 'https://sheets.googleapis.com/v4/spreadsheets/' + SHEET_ID + ':batchUpdate'
  const res  = await fetch(url, {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ requests })
  })
  const result = await res.json()
  console.log('batchUpdate result:', JSON.stringify(result).slice(0, 300))
}

// ─── Find the newest row for a ticker (rows are added at the bottom) ─────────
function findLatestRow(rows, ticker) {
  for (let i = rows.length - 1; i > 0; i--) {
    if (rows[i][1] === ticker) return i
  }
  return -1
}

// ─── Save / update row in Google Sheet ────────────────────────────────────────
async function saveToSheet(token, sheetId, stock) {
  // Netlify runs on UTC, so set the time zone or evening lookups get tomorrow's date
  const date = new Date().toLocaleDateString('en-US', { timeZone: 'America/New_York' })
  const row  = [
    date,
    stock.ticker,
    stock.price         != null ? stock.price.toFixed(2)         : '',
    stock.week52High    != null ? stock.week52High.toFixed(2)     : '',
    stock.week52Low     != null ? stock.week52Low.toFixed(2)      : '',
    stock.peRatio       != null ? stock.peRatio.toFixed(2)        : '',
    stock.bookValue     != null ? stock.bookValue.toFixed(2)      : '',
    stock.pbRatio       != null ? stock.pbRatio.toFixed(2)        : '',
    stock.pegRatio      != null ? stock.pegRatio.toFixed(2)       : '',
    stock.evEbitda      != null ? stock.evEbitda.toFixed(2)       : '',
    stock.analystRating != null ? stock.analystRating             : '',
    stock.dividendYield != null ? stock.dividendYield.toFixed(2) + '%' : '',
    '',
    '',
    '',
    stock.revGrowth3Y   != null ? stock.revGrowth3Y.toFixed(2) + '%' : '',
    stock.epsGrowth3Y   != null ? stock.epsGrowth3Y.toFixed(2) + '%' : '',
    stock.debtToEquity  != null ? stock.debtToEquity.toFixed(2)   : '',
    stock.freeCashFlow  != null ? stock.freeCashFlow.toFixed(1)   : '',
    stock.roic          != null ? stock.roic.toFixed(2) + '%'      : '',
    stock.payoutRatio   != null ? stock.payoutRatio.toFixed(2) + '%' : '',
    stock.forwardPE     != null ? stock.forwardPE.toFixed(2)      : '',
    ''
  ]

  const existing    = await readSheet(token)
  const existingIdx = findLatestRow(existing, stock.ticker)

  var rowIndex

  // Your own ratings carry over from the newest row for this ticker
  const latest = existingIdx > 0 ? existing[existingIdx] : []
  row[12] = latest[12] || ''
  row[13] = latest[13] || ''
  row[22] = latest[22] || ''

  if (existingIdx > 0 && latest[0] === date) {
    // Same day: update today's row and keep its AI summary
    row[14] = latest[14] || ''
    rowIndex     = existingIdx
    const rowNum = existingIdx + 1
    const url    = 'https://sheets.googleapis.com/v4/spreadsheets/' + SHEET_ID + '/values/Sheet1!A' + rowNum + ':W' + rowNum + '?valueInputOption=RAW'
    await fetch(url, {
      method: 'PUT',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ values: [row] })
    })
  } else {
    // New day or new ticker: add a row; the AI summary starts blank
    rowIndex  = existing.length
    const url = 'https://sheets.googleapis.com/v4/spreadsheets/' + SHEET_ID + '/values/Sheet1!A:W:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS'
    await fetch(url, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ values: [row] })
    })
  }

  await applyHighlighting(token, sheetId, rowIndex, Object.assign({}, stock, { tipRanks: row[12], morningstar: row[13], priceTarget: row[22] }))
  return row[22] !== '' ? parseFloat(row[22]) : null
}

// ─── Newest value from a Finnhub history list, or null ───────────────────────
function latestValue(list) {
  if (!Array.isArray(list)) return null
  const valid = list.filter(function(x) { return x && typeof x.v === 'number' })
  if (valid.length === 0) return null
  return valid.reduce(function(a, b) { return b.period > a.period ? b : a }).v
}

// ─── Forward P/E from the earnings calendar: price / next 4 quarters' EPS ───
// Used only when Finnhub does not send forwardPE. Returns null unless all
// 4 estimates are there, so a partial year never looks like a full one.
async function forwardPEFromCalendar(ticker, price) {
  try {
    const day  = function(ms) { return new Date(ms).toISOString().slice(0, 10) }
    const now  = Date.now()
    const url  = 'https://finnhub.io/api/v1/calendar/earnings?symbol=' + ticker +
                 '&from=' + day(now) + '&to=' + day(now + 400 * 86400000) + '&token=' + FINNHUB_KEY
    const data = await (await fetch(url)).json()
    const next = (data.earningsCalendar || [])
      .filter(function(q) { return q.epsActual == null && typeof q.epsEstimate === 'number' })
      .sort(function(a, b) { return a.date < b.date ? -1 : 1 })
      .slice(0, 4)
    const eps  = next.reduce(function(sum, q) { return sum + q.epsEstimate }, 0)
    return next.length === 4 && eps > 0 ? price / eps : null
  } catch (e) {
    return null
  }
}

// ─── Fetch stock data from Finnhub ────────────────────────────────────────────
async function fetchStock(ticker) {
  const base = 'https://finnhub.io/api/v1'

  const [quoteRes, metricsRes, profileRes, recRes] = await Promise.all([
    fetch(base + '/quote?symbol=' + ticker + '&token=' + FINNHUB_KEY),
    fetch(base + '/stock/metric?symbol=' + ticker + '&metric=all&token=' + FINNHUB_KEY),
    fetch(base + '/stock/profile2?symbol=' + ticker + '&token=' + FINNHUB_KEY),
    fetch(base + '/stock/recommendation?symbol=' + ticker + '&token=' + FINNHUB_KEY)
  ])

  const [quote, metricsData, profile, recData] = await Promise.all([
    quoteRes.json(),
    metricsRes.json(),
    profileRes.json(),
    recRes.json()
  ])

  const metrics = metricsData.metric || {}
  const price   = quote.c || quote.pc || 0
  if (!price || price <= 0) return null

  const bookValue = metrics['bookValuePerShareAnnual'] || metrics['bookValuePerShareQuarterly'] || null
  const pbRatio   = (price && bookValue && bookValue > 0) ? price / bookValue : null

  const pe        = metrics['peBasicExclExtraTTM'] || metrics['peAnnual'] || null
  const epsGrowth = metrics['epsGrowthTTMYoy']     || metrics['epsGrowth3Y'] || null
  const pegRatio  = (pe && epsGrowth && pe > 0 && epsGrowth > 0)
    ? parseFloat((pe / epsGrowth).toFixed(2))
    : null

  const evEbitdaRaw = metrics['enterpriseValueEbitdaTTM'] || metrics['evEbitdaTTM'] || metrics['evEBITDA'] || null
  const evEbitda    = evEbitdaRaw != null ? parseFloat(evEbitdaRaw.toFixed(2)) : null

  const quarterly = metricsData.series?.quarterly || {}
  const annual    = metricsData.series?.annual    || {}

  // Debt to equity, as a ratio (1.5 = $1.50 of debt per $1 of equity)
  const debtToEquity = latestValue(quarterly.totalDebtToEquity) ?? latestValue(annual.totalDebtToEquity)

  // Free cash flow, last 12 months, in $ millions: market cap / (price-to-FCF),
  // or FCF per share x shares when that ratio is missing
  const marketCap   = metrics['marketCapitalization'] || profile.marketCapitalization || null
  const pfcf        = metrics['pfcfShareTTM'] || null
  const fcfPerShare = latestValue(quarterly.fcfPerShareTTM)
  const shares      = profile.shareOutstanding || null
  const freeCashFlow = (marketCap && pfcf)               ? marketCap / pfcf
                     : (fcfPerShare != null && shares)   ? fcfPerShare * shares
                     : null

  // Return on invested capital, as a percent (Finnhub sends 0.12 for 12%)
  const roicRaw = latestValue(quarterly.roicTTM) ?? latestValue(annual.roic)
  const roic    = roicRaw != null ? roicRaw * 100 : null

  // Dividend payout ratio, as a percent of earnings
  const payoutRatio = metrics['payoutRatioTTM'] ?? metrics['payoutRatioAnnual'] ?? null
  const forwardPE   = metrics['forwardPE'] ?? await forwardPEFromCalendar(ticker, price)

  var analystRating = null
  if (Array.isArray(recData) && recData.length > 0) {
    const latest     = recData[0]
    const totalCount = (latest.strongBuy || 0) + (latest.buy || 0) + (latest.hold || 0) + (latest.sell || 0) + (latest.strongSell || 0)
    const buyScore   = ((latest.strongBuy || 0) * 2 + (latest.buy || 0)) / Math.max(totalCount, 1)
    var label = '3 - Hold'
    if (buyScore >= 1.2)      label = '1 - Strong Buy'
    else if (buyScore >= 0.8) label = '2 - Buy'
    else if (buyScore < 0.4)  label = '4 - Sell'
    analystRating = label + ' (' + totalCount + ')'
  }

  return {
    ticker:        ticker,
    name:          profile.name || ticker,
    sector:        profile.finnhubIndustry || '',
    price:         price,
    week52High:    metrics['52WeekHigh']              || null,
    week52Low:     metrics['52WeekLow']               || null,
    peRatio:       pe,
    bookValue:     bookValue,
    pbRatio:       pbRatio,
    pegRatio:      pegRatio,
    evEbitda:      evEbitda,
    analystRating: analystRating,
    dividendYield: metrics['currentDividendYieldTTM'] || null,
    revGrowth3Y:   metrics['revenueGrowth3Y'] ?? null,
    epsGrowth3Y:   metrics['epsGrowth3Y']     ?? null,
    debtToEquity:  debtToEquity,
    freeCashFlow:  freeCashFlow,
    roic:          roic,
    payoutRatio:   payoutRatio,
    forwardPE:     forwardPE
  }
}

// ─── Generate AI summary via Anthropic API ────────────────────────────────────
async function generateAISummary(stock) {
  const lines = [
    'You are a concise stock analyst. Given the following data for ' + stock.ticker + ' (' + stock.name + '), write a structured analysis in exactly 3 sections with these exact labels:',
    '',
    'ABOUT: [2-3 sentences describing what the company does, its business model, and sector.]',
    '',
    'POSITIVES: [2-3 sentences on what is going well - strong metrics, growth, valuation advantages, analyst sentiment, dividend, or competitive position.]',
    '',
    'WATCHLIST: [2-3 sentences on concerns or risks - high valuation, weak metrics, sector headwinds, or anything an investor should monitor closely.]',
    '',
    'Be factual and balanced. Do not give buy/sell advice. Use only the data provided.',
    '',
    'Stock data:',
    '- Ticker: ' + stock.ticker,
    '- Company: ' + stock.name,
    '- Sector: ' + (stock.sector || 'Unknown'),
    '- Price: $' + (stock.price != null ? stock.price.toFixed(2) : 'N/A'),
    '- 52W High: $' + (stock.week52High != null ? stock.week52High.toFixed(2) : 'N/A'),
    '- 52W Low: $' + (stock.week52Low != null ? stock.week52Low.toFixed(2) : 'N/A'),
    '- P/E Ratio: ' + (stock.peRatio != null ? stock.peRatio.toFixed(1) : 'N/A'),
    '- Book Value/Share: $' + (stock.bookValue != null ? stock.bookValue.toFixed(2) : 'N/A'),
    '- P/B Ratio: ' + (stock.pbRatio != null ? stock.pbRatio.toFixed(2) : 'N/A'),
    '- PEG Ratio: ' + (stock.pegRatio != null ? stock.pegRatio.toFixed(2) : 'N/A'),
    '- EV/EBITDA: ' + (stock.evEbitda != null ? stock.evEbitda.toFixed(2) : 'N/A'),
    '- Analyst Rating: ' + (stock.analystRating || 'N/A'),
    '- Dividend Yield: ' + (stock.dividendYield != null ? stock.dividendYield.toFixed(2) + '%' : 'N/A'),
    '- Revenue Growth (3-year, per year): ' + (stock.revGrowth3Y != null ? stock.revGrowth3Y.toFixed(1) + '%' : 'N/A'),
    '- EPS Growth (3-year, per year): ' + (stock.epsGrowth3Y != null ? stock.epsGrowth3Y.toFixed(1) + '%' : 'N/A'),
    '- Debt-to-Equity: ' + (stock.debtToEquity != null ? stock.debtToEquity.toFixed(2) : 'N/A'),
    '- Free Cash Flow (last 12 months): ' + (stock.freeCashFlow != null ? '$' + stock.freeCashFlow.toFixed(0) + ' million' : 'N/A'),
    '- Return on Invested Capital: ' + (stock.roic != null ? stock.roic.toFixed(1) + '%' : 'N/A'),
    '- Dividend Payout Ratio: ' + (stock.payoutRatio != null ? stock.payoutRatio.toFixed(1) + '%' : 'N/A'),
    '- Forward P/E: ' + (stock.forwardPE != null ? stock.forwardPE.toFixed(1) : 'N/A'),
    '- Analyst Price Target: ' + (stock.priceTarget != null ? '$' + Number(stock.priceTarget).toFixed(2) : 'N/A')
  ]

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type':      'application/json',
      'x-api-key':         process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model:      'claude-haiku-4-5-20251001',
      max_tokens: 500,
      messages:   [{ role: 'user', content: lines.join('\n') }]
    })
  })

  const data = await res.json()
  return data.content?.[0]?.text || 'Summary unavailable.'
}

// ─── Handler ──────────────────────────────────────────────────────────────────
exports.handler = async function(event) {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' }
  }

  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Content-Type': 'application/json'
  }

  try {
    const body    = JSON.parse(event.body)
    const token   = await getAccessToken()
    const sheetId = await getSheetId(token)

    if (body.action === 'history') {
      const rows = await readSheet(token)
      return { statusCode: 200, headers, body: JSON.stringify({ rows }) }
    }

    if (body.action === 'saveRatings') {
      const ticker      = (body.ticker || '').trim().toUpperCase()
      const existing    = await readSheet(token)
      const existingIdx = findLatestRow(existing, ticker)

      if (existingIdx < 1) {
        return { statusCode: 404, headers, body: JSON.stringify({ error: 'Ticker not found in sheet. Evaluate first.' }) }
      }

      const rowNum  = existingIdx + 1
      const current = existing[existingIdx]
      while (current.length < 23) current.push('')
      current[12] = body.tipRanks    != null ? String(body.tipRanks)    : (current[12] || '')
      current[13] = body.morningstar != null ? String(body.morningstar) : (current[13] || '')
      current[22] = body.priceTarget != null ? String(body.priceTarget) : (current[22] || '')

      const putUrl = 'https://sheets.googleapis.com/v4/spreadsheets/' + SHEET_ID + '/values/Sheet1!A' + rowNum + ':W' + rowNum + '?valueInputOption=RAW'
      await fetch(putUrl, {
        method: 'PUT',
        headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ values: [current] })
      })

      await applyHighlighting(token, sheetId, existingIdx, {
        peRatio:     current[5],
        pbRatio:     current[7],
        pegRatio:    current[8],
        evEbitda:    current[9],
        tipRanks:    current[12],
        morningstar: current[13],
        revGrowth3Y: current[15],
        epsGrowth3Y: current[16],
        debtToEquity: current[17],
        freeCashFlow: current[18],
        roic:         current[19],
        payoutRatio:  current[20],
        forwardPE:    current[21],
        priceTarget:  current[22],
        price:        current[2]
      })

      return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) }
    }

    if (body.action === 'saveAISummary') {
      const ticker      = (body.ticker || '').trim().toUpperCase()
      const existing    = await readSheet(token)
      const existingIdx = findLatestRow(existing, ticker)

      if (existingIdx < 1) {
        return { statusCode: 404, headers, body: JSON.stringify({ error: 'Ticker not found in sheet. Evaluate first.' }) }
      }

      const rowNum  = existingIdx + 1
      const current = existing[existingIdx]
      while (current.length < 23) current.push('')
      current[14] = body.aiSummary || ''

      const putUrl = 'https://sheets.googleapis.com/v4/spreadsheets/' + SHEET_ID + '/values/Sheet1!A' + rowNum + ':W' + rowNum + '?valueInputOption=RAW'
      await fetch(putUrl, {
        method: 'PUT',
        headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ values: [current] })
      })
      return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) }
    }

    if (body.action === 'aiSummary') {
      const summary = await generateAISummary(body.stock)
      return { statusCode: 200, headers, body: JSON.stringify({ summary }) }
    }

    const ticker = (body.ticker || '').trim().toUpperCase()
    if (!ticker) {
      return { statusCode: 400, headers, body: JSON.stringify({ error: 'Ticker is required' }) }
    }

    const stock = await fetchStock(ticker)
    if (!stock) {
      return { statusCode: 404, headers, body: JSON.stringify({ error: 'Stock not found: ' + ticker }) }
    }

    stock.priceTarget = await saveToSheet(token, sheetId, stock)
    return { statusCode: 200, headers, body: JSON.stringify({ stock }) }

  } catch(e) {
    console.log('Error:', e.message)
    return { statusCode: 500, headers, body: JSON.stringify({ error: e.message }) }
  }
}
