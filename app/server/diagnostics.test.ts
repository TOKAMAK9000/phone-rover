import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sanitizeDiagnostic } from '../shared/diagnostics.ts'
import { startServer } from './index.ts'

test('诊断保留未知字段和任意正文，只压缩大型媒体块', () => {
  const raw = { event_type: 'error', error: { code: 'a:b /c', message: '原文', data: 'x'.repeat(8000) } }
  assert.deepEqual(sanitizeDiagnostic(raw), raw)
  assert.deepEqual(sanitizeDiagnostic({ event_type: 'input.video.append', data: 'x'.repeat(8000), extra: raw }),
    { event_type: 'input.video.append', data: { base64Length: 8000 }, extra: raw })

  const big = 'A'.repeat(5000)
  const wake = {
    event_type: 'input',
    content: [
      { type: 'image', mime_type: 'image/jpeg', data: big },
      { type: 'text', text: 'x'.repeat(5000) },
    ],
  }
  const sanitizedWake = sanitizeDiagnostic(wake)
  assert.deepEqual(sanitizedWake, {
    event_type: 'input',
    content: [
      { type: 'image', mime_type: 'image/jpeg', data: { base64Length: 5000 } },
      { type: 'text', text: 'x'.repeat(5000) },
    ],
  })
  assert.equal(wake.content[0].data, big)

  const fnResult = {
    event_type: 'function_result',
    call_id: 'call-1',
    name: 'look',
    is_error: false,
    result: [
      { type: 'text', text: '{"view_azimuth_deg":47}' },
      { type: 'image', mime_type: 'image/jpeg', data: big },
    ],
  }
  const sanitizedResult = sanitizeDiagnostic(fnResult)
  assert.deepEqual(sanitizedResult, {
    event_type: 'function_result',
    call_id: 'call-1',
    name: 'look',
    is_error: false,
    result: [
      { type: 'text', text: '{"view_azimuth_deg":47}' },
      { type: 'image', mime_type: 'image/jpeg', data: { base64Length: 5000 } },
    ],
  })
  assert.equal(fnResult.result[1].data, big)

  const shortResult = {
    event_type: 'function_result',
    call_id: 'call-2',
    name: 'look',
    is_error: false,
    result: [{ type: 'image', mime_type: 'image/jpeg', data: 'BAUG' }],
  }
  assert.equal(sanitizeDiagnostic(shortResult), shortResult)
})

test('通过 HTTP 连续落盘超过 300 个原始事件，保留 512 KiB 以内的大包及结束原因', async t => {
  const certDir = await mkdtemp(join(tmpdir(), 'rover-diag-'))
  const diagPath = join(certDir, 'live-session.log')
  const app = await startServer({ production: true, mode: 'mock', certDir, diagPath, httpPort: 0, httpsPort: 0,
    gemini: { apiKey: '', model: 'offline' }, openai: { apiKey: '' } })
  t.after(async () => { await app.close(); await rm(certDir, { recursive: true, force: true }) })
  const log = t.mock.method(console, 'info', () => {})
  const post = (body: unknown) => fetch('http://127.0.0.1:' + app.httpPort + '/api/diag', {
    method: 'POST', headers: { 'sec-fetch-site': 'cross-site' }, body: JSON.stringify(body),
  })
  const events = [
    { event_type: 'step.start', step: { type: 'function_call', name: 'look', id: 'a' } },
    { event_type: 'step.delta', delta: { arguments: '{"angle_deg":30}' } },
    { event_type: 'step.stop', step_usage: { unknown: 42 } },
    { event_type: 'interaction.status_update', usage: { total: 87 }, status: '自定义' },
    { event_type: 'error', error: { code: 'A/123', message: '原始错误'.repeat(30000) } },
    { event: 'call_end', reason: '保留自定义原因' },
  ]
  for (const raw of events) assert.equal((await post(raw)).status, 200)
  for (let i = 0; i < 301; i++) assert.equal((await post({ i })).status, 200)
  assert.equal((await post({ value: 'x'.repeat(512 * 1024) })).status, 413)
  await app.close()
  const rows = (await readFile(diagPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.equal(rows.length, 307)
  assert.equal(log.mock.callCount(), rows.length)
  assert.deepEqual(rows.slice(0, events.length).map(({ ts, ...detail }) => detail), events)
})
