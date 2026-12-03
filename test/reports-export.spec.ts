// Phase 5.4 WP-6 — CSV export, GET /api/v1/organizations/:id/reports/export (plan §9.1, §10). The rows are the JSON
// report's rows; expected values are hand-calculated from reports-fixture.ts.
import { school, student, testApp, wipe, type TestApp } from './helpers'
import { csvCell, csvLine, percentOrUnavailable } from '../src/reports/reports.csv'
import { A, asUser, platformAdmin, reportPath, reportWorld } from './reports-fixture'

let t: TestApp
beforeAll(async () => { t = await testApp() })
afterAll(async () => { await t.close() })
beforeEach(async () => { await wipe(t.prisma) })

/** Read a CSV response as text, whatever its content type. */
const csv = (r: { text?: string; body: unknown }) => (typeof r.text === 'string' ? r.text : String(r.body))
const exportPath = (org: string, reportType: string, q: Record<string, string> = {}) => reportPath(org, 'export', { reportType, ...q })
/** Minimal RFC 4180 parser for the tests (quoted fields, doubled quotes, CRLF). */
function parse(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  const s = text.replace(/^﻿/, '')
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') { cell += '"'; i++ } else if (ch === '"') quoted = false
      else cell += ch
    } else if (ch === '"') quoted = true
    else if (ch === ',') { row.push(cell); cell = '' } else if (ch === '\r' && s[i + 1] === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; i++ } else cell += ch
  }
  if (cell || row.length) { row.push(cell); rows.push(row) }
  return rows
}

describe('WP-6 CSV encoding — pure', () => {
  test('escaping: quotes, delimiters and newlines; formula injection neutralised; numbers stay numbers', () => {
    expect(csvCell('plain')).toBe('plain')
    expect(csvCell('a,b')).toBe('"a,b"')
    expect(csvCell('say "hi"')).toBe('"say ""hi"""')
    expect(csvCell('line1\nline2')).toBe('"line1\nline2"')
    expect(['=SUM(A1)', '+1', '-2', '@cmd', '\tx', '\rx'].map(csvCell)).toEqual(["'=SUM(A1)", "'+1", "'-2", "'@cmd", "'\tx", "\"'\rx\""])
    expect(csvCell('=HYPERLINK("http://x","y")')).toBe('"\'=HYPERLINK(""http://x"",""y"")"')
    expect([csvCell(-3), csvCell(0.25), csvCell(null), csvCell(undefined), csvCell(true), csvCell(Number.NaN)]).toEqual(['-3', '0.25', '', '', 'yes', ''])
    expect(csvLine(['a', 1, null])).toBe('a,1,\r\n')
    expect([percentOrUnavailable({ value: 0.25 }), percentOrUnavailable({ value: null }), percentOrUnavailable(null), percentOrUnavailable({ value: 1 / 3 })]).toEqual([25, 'unavailable', 'unavailable', 33.3])
  })
})

describe('WP-6 CSV export — content', () => {
  test('summary: header block, the same figures as the JSON summary, unavailable metrics and limitations', async () => {
    const w = await reportWorld(t)
    const r = await asUser(t, w.s.teacher).get(exportPath(w.s.org.id, 'summary'))
    expect(r.status).toBe(200)
    expect(r.headers['content-type']).toMatch(/^text\/csv; charset=utf-8/)
    expect(r.headers['content-disposition']).toMatch(/^attachment; filename="edubot-summary-\d{4}-\d{2}-\d{2}-to-\d{4}-\d{2}-\d{2}\.csv"$/)
    const text = csv(r)
    expect(text.startsWith('﻿')).toBe(true)
    const rows = parse(text)
    const val = (label: string) => rows.find((x) => x[0] === label)
    expect(val('Report')?.[1]).toBe('Organization summary')
    expect(val('Organization')?.[1]).toBe('tessa school')
    expect(val('Scope')?.[1]).toBe('Organization (admin)')
    expect(val('Time zone')?.[1]).toBe('UTC')
    expect(val('Filters')?.[1]).toBe('archived classes: include')
    expect(val('Generated at (UTC)')?.[1]).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    const json = (await asUser(t, w.s.teacher).get(reportPath(w.s.org.id, 'summary'))).body
    // current kid, twin, idle, cee, mover = 5; participation kid, twin, cee = 3 of 5 = 60 %.
    expect([val('Current learners')?.[1], json.learners.current]).toEqual(['5', 5])
    expect(val('Participation rate (%)')?.slice(1, 5)).toEqual(['60', '3', '5', expect.stringMatching(/Distinct current learners/)])
    // A1 × {kid, twin} + B1 × {twin, idle, mover} = 5 pairs; kid and mover handed in → 40 %.
    expect(val('Assignment completion rate (%)')?.slice(1, 4)).toEqual(['40', '2', '5'])
    expect(val('Hand-in events in the period')?.[1]).toBe(String(json.handIns.events))
    expect(rows.some((x) => x[0] === 'Unavailable metrics')).toBe(true)
    expect(rows.some((x) => x[0] === 'xpInPeriod')).toBe(true)
    expect(text).toMatch(/Limitations/)
  })

  test('classes: one row per class with the JSON figures; archived class rates and participation "unavailable"', async () => {
    const w = await reportWorld(t)
    const rows = parse(csv(await asUser(t, w.s.teacher).get(exportPath(w.s.org.id, 'classes'))))
    const header = rows.findIndex((x) => x[0] === 'Class')
    const table = rows.slice(header + 1, rows.findIndex((x, i) => i > header && x.length === 1))
    expect(table.map((x) => x[0])).toEqual(['Class B', 'Class C', 'tessa class'])
    const col = (name: string) => rows[header].indexOf(name)
    const c = table[1]
    expect([c[col('Status')], c[col('Current learners')], c[col('Completion rate (%)')], c[col('Hand-in rate (%)')], c[col('Participation')]]).toEqual(['archived', '1', 'unavailable', 'unavailable', 'unavailable'])
    const a = table[2]
    expect([a[col('Current learners')], a[col('Former learners')], a[col('Completion rate (%)')], a[col('Hand-ins class ambiguous')]]).toEqual(['2', '2', '50', '2'])
    // Filters are applied exactly as in the JSON report.
    const active = parse(csv(await asUser(t, w.s.teacher).get(exportPath(w.s.org.id, 'classes', { status: 'active', archived: 'exclude' }))))
    expect(active.filter((x) => ['Class B', 'Class C', 'tessa class'].includes(x[0])).map((x) => x[0])).toEqual(['Class B', 'tessa class'])
    expect(active.find((x) => x[0] === 'Filters')?.[1]).toBe('archived classes: exclude; status: active')
  })

  test('formula injection and escaping in exported names', async () => {
    const s = await school(t)
    for (const name of ['=HYPERLINK("http://evil","x")', '+SUM(1)', '-1+2', '@cmd', 'Class, with "quotes"']) await asUser(t, s.teacher).post('/classes', { organizationId: s.org.id, name })
    const text = csv(await asUser(t, s.teacher).get(exportPath(s.org.id, 'classes')))
    expect(text).toContain('"\'=HYPERLINK(""http://evil"",""x"")"')
    expect(text).toContain("'+SUM(1)")
    expect(text).toContain("'-1+2")
    expect(text).toContain("'@cmd")
    expect(text).toContain('"Class, with ""quotes"""')
    expect(text).not.toMatch(/(^|\r\n)[=+\-@]/) // no line starts with a formula character
    const names = parse(text).map((x) => x[0])
    expect(names).toEqual(expect.arrayContaining(["'=HYPERLINK(\"http://evil\",\"x\")", 'Class, with "quotes"']))
  })

  test('R5: an allowed browser origin can read the export file name (Content-Disposition exposed); others get no CORS grant', async () => {
    const w = await reportWorld(t)
    const allowed = await t.http().get(`${A}${exportPath(w.s.org.id, 'summary')}`).set(w.s.teacher.auth).set('Origin', 'http://localhost:5173')
    expect(allowed.status).toBe(200)
    expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:5173')
    expect(String(allowed.headers['access-control-expose-headers'] ?? '').toLowerCase()).toContain('content-disposition')
    expect(allowed.headers['content-disposition']).toMatch(/^attachment; filename="edubot-summary-\d{4}-\d{2}-\d{2}-to-\d{4}-\d{2}-\d{2}\.csv"$/)
    const other = await t.http().get(`${A}${exportPath(w.s.org.id, 'summary')}`).set(w.s.teacher.auth).set('Origin', 'https://evil.example')
    expect(other.headers['access-control-allow-origin']).toBeUndefined()
  })

  test('learners: admin with current progress columns; teacher without them and only own classes; streams more than one page', async () => {
    const w = await reportWorld(t)
    const admin = parse(csv(await asUser(t, w.s.teacher).get(exportPath(w.s.org.id, 'learners'))))
    const h = admin.find((x) => x[0] === 'Learner')!
    expect(h).toEqual(expect.arrayContaining(['Classification', 'XP (current)', 'Lessons completed (current)']))
    const kid = admin.find((x) => x[0] === 'kid')!
    expect([kid[h.indexOf('Classification')], kid[h.indexOf('XP (current)')], kid[h.indexOf('Handed in')]]).toEqual(['Current learner', '35', '1'])
    expect(admin.find((x) => x[0] === 'orphan')?.[h.indexOf('Classification')]).toBe('Unclassified enrollment')
    const mover = admin.find((x) => x[0] === 'mover')!
    expect(mover[h.indexOf('Classes in scope')]).toMatch(/^tessa class \(left \d{4}-\d{2}-\d{2}\); Class B$/)
    const teacher = parse(csv(await asUser(t, w.tom).get(exportPath(w.s.org.id, 'learners'))))
    const th = teacher.find((x) => x[0] === 'Learner')!
    expect(th).not.toContain('XP (current)')
    expect(teacher.filter((x) => ['idle', 'mover', 'twin', 'kid', 'cee'].includes(x[0])).map((x) => x[0])).toEqual(['idle', 'mover', 'twin'])
    expect(teacher.find((x) => x[0] === 'progress')?.[1]).toMatch(/teacher scope/)
    // R1: the same split as the JSON rows — twin's hand-ins are class ambiguous in tom's scope, never counted as his.
    const tTwin = teacher.find((x) => x[0] === 'twin')!
    expect([tTwin[th.indexOf('Hand-ins in period')], tTwin[th.indexOf('Hand-ins in period, class ambiguous')]]).toEqual(['0', '2'])
    const aTwin = admin.find((x) => x[0] === 'twin')!
    expect([aTwin[h.indexOf('Hand-ins in period')], aTwin[h.indexOf('Hand-ins in period, class ambiguous')]]).toEqual(['2', '0'])
    // 1,005 learners in one class: the export pages internally (1,000 per page) and contains every one exactly once.
    const s2 = await school(t, 'bulk')
    const ids = Array.from({ length: 1005 }, (_, i) => `usr_bulk_${String(i).padStart(4, '0')}`)
    await t.prisma.user.createMany({ data: ids.map((id) => ({ id, displayName: id, color: '#2563EB' })) })
    await t.prisma.membership.createMany({ data: ids.map((userId, i) => ({ id: `mem_bulk_${i}`, organizationId: s2.org.id, userId, role: 'student' as const })) })
    await t.prisma.enrollment.createMany({ data: ids.map((userId, i) => ({ id: `enr_bulk_${i}`, classId: s2.cls.id, userId })) })
    const bulk = parse(csv(await asUser(t, s2.teacher).get(exportPath(s2.org.id, 'learners'))))
    const bulkNames = bulk.map((x) => x[0]).filter((n) => n.startsWith('usr_bulk_'))
    expect([bulkNames.length, new Set(bulkNames).size, bulkNames[0], bulkNames[1004]]).toEqual([1005, 1005, 'usr_bulk_0000', 'usr_bulk_1004'])
    // The public endpoint still caps a page at 200 rows.
    expect((await asUser(t, s2.teacher).get(reportPath(s2.org.id, 'learners', { limit: '999' }))).body.items).toHaveLength(200)
  })

  test('teachers: admin rows; platform oversight totals only, no names', async () => {
    const w = await reportWorld(t)
    const admin = csv(await asUser(t, w.s.teacher).get(exportPath(w.s.org.id, 'teachers')))
    expect(parse(admin).find((x) => x[0] === 'tessa')?.slice(2)).toEqual(['admin', '1', '1', '2', '1'])
    const pa = await platformAdmin(t)
    const r = await asUser(t, pa).get(exportPath(w.s.org.id, 'teachers'))
    expect(r.status).toBe(200)
    const rows = parse(csv(r))
    expect(rows.find((x) => x[0] === 'Total teachers')).toBeTruthy()
    expect(rows[rows.findIndex((x) => x[0] === 'Total teachers') + 1]).toEqual(['2', '3', '2'])
    expect(csv(r)).not.toMatch(/tessa,|tom,|Username/)
    for (const id of w.allIds) expect(csv(r)).not.toContain(id)
    expect(rows.find((x) => x[0] === 'Scope')?.[1]).toBe('Aggregate (platform oversight)')
    // Platform summary and class exports are aggregate; no people in them.
    for (const type of ['summary', 'classes']) {
      const x = await asUser(t, pa).get(exportPath(w.s.org.id, type))
      expect(x.status).toBe(200)
      for (const id of w.allIds) expect(csv(x)).not.toContain(id)
    }
  })

  test('an empty report: header row, no data rows, the notes', async () => {
    const s = await school(t)
    const rows = parse(csv(await asUser(t, s.teacher).get(exportPath(s.org.id, 'learners'))))
    const h = rows.findIndex((x) => x[0] === 'Learner')
    expect(rows[h + 1]).toEqual(['']) // blank line straight after the header: no learners
    expect(rows.some((x) => x[0] === 'Limitations')).toBe(true)
  })

  test('the organization time zone sets the period boundaries of the export', async () => {
    const s = await school(t)
    expect((await asUser(t, s.teacher).patch(`/organizations/${s.org.id}`, { timeZone: 'Pacific/Auckland' })).status).toBe(200)
    const times = ['2026-03-14T10:59:59.999Z', '2026-03-14T11:00:00.000Z', '2026-03-15T10:59:59.999Z', '2026-03-15T11:00:00.000Z']
    for (const [i, at] of times.entries()) {
      const a = (await asUser(t, s.teacher).post('/assignments', { classId: s.cls.id, title: `T${i}`, projectType: 'programming' })).body
      await t.prisma.assignment.update({ where: { id: a.id }, data: { createdAt: new Date(at) } })
    }
    const rows = parse(csv(await asUser(t, s.teacher).get(exportPath(s.org.id, 'classes', { from: '2026-03-15', to: '2026-03-15' }))))
    const h = rows.find((x) => x[0] === 'Class')!
    expect(rows.find((x) => x[0] === 'Time zone')?.[1]).toBe('Pacific/Auckland')
    expect(rows.find((x) => x[0] === 'tessa class')?.[h.indexOf('Assignments created in period')]).toBe('2')
  })
})

describe('WP-6 CSV export — permissions and validation', () => {
  test('platform: no learner export; learners 403; other organizations 404; 401; teacher export limited to own scope', async () => {
    const w = await reportWorld(t)
    const org = w.s.org.id
    const pa = await platformAdmin(t)
    const refused = await asUser(t, pa).get(exportPath(org, 'learners'))
    expect([refused.status, refused.headers['content-type']]).toEqual([403, expect.stringMatching(/json/)])
    expect((await asUser(t, w.kid).get(exportPath(org, 'summary'))).status).toBe(403)
    expect((await asUser(t, w.tom).get(exportPath(org, 'teachers'))).status).toBe(403)
    expect((await asUser(t, w.tom).get(exportPath(org, 'classes', { classId: w.classA.id }))).status).toBe(404)
    const other = await school(t, 'otto')
    await student(t, 'ottokid', other.cls.joinCode)
    expect((await asUser(t, other.teacher).get(exportPath(org, 'summary'))).status).toBe(404)
    expect((await t.http().get(`${A}${exportPath(org, 'summary')}`)).status).toBe(401)
    const tc = parse(csv(await asUser(t, w.tom).get(exportPath(org, 'classes'))))
    expect(tc.filter((x) => ['Class B', 'Class C', 'tessa class'].includes(x[0])).map((x) => x[0])).toEqual(['Class B'])
  })

  test('validation: report type, per-type status, teacher export takes a period only, period rules → 400 JSON errors', async () => {
    const s = await school(t)
    const org = s.org.id
    const bad = [
      exportPath(org, 'everything'),
      exportPath(org, 'summary', { status: 'active' }),
      exportPath(org, 'classes', { status: 'current' }),
      exportPath(org, 'learners', { status: 'archived' }),
      exportPath(org, 'teachers', { archived: 'exclude' }),
      exportPath(org, 'summary', { from: '2026-03-02', to: '2026-03-01' }),
      exportPath(org, 'summary', { cursor: 'x' }),
    ]
    for (const p of bad) {
      const r = await asUser(t, s.teacher).get(p)
      expect([p, r.status, typeof r.body?.error?.message]).toEqual([p, 400, 'string'])
    }
  })
})
