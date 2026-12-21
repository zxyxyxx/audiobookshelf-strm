const test = require('node:test')
const assert = require('node:assert/strict')
const { PassThrough } = require('node:stream')
const { finished } = require('node:stream/promises')
const { setTimeout: wait } = require('node:timers/promises')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { loadStrmModules, makeRes, makeReq, streamOf } = require('./helpers/strmStubs')

const url = 'https://list.example/book/1.m4a'
const signed = 'https://cdn.example/audio.m4a'
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-strm-v3-'))
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }))

function setup(env = {}) {
  global.MetadataPath = fs.mkdtempSync(path.join(root, 'case-'))
  Object.assign(process.env, {
    STRM_STREAM_RETRY: '0', STRM_HEDGE_MS: '0', STRM_DISK_CACHE: '1', STRM_PRELOAD_NEXT: '1',
    STRM_BREAKER_THRESHOLD: '3', STRM_BREAKER_COOLDOWN_MS: '30000', STRM_WARM_RETRY_MS: '0', ...env
  })
  return loadStrmModules()
}

function response(range, data) {
  return { status: 206, headers: { 'content-range': 'bytes ' + range + '/10' }, data, request: { res: { responseUrl: signed } } }
}

async function until(check) {
  for (let i = 0; i < 100; i++) {
    if (check()) return
    await wait(10)
  }
  assert.fail('Timed out waiting for disk or stream state')
}

test('seek preempts the tee without launching a third request', async () => {
  const { strmUtils: s, axios } = setup()
  const initial = new PassThrough()
  axios.setHandler(async ({ headers }) => headers.Range === 'bytes=0-9' ? response('0-9', initial) : response('5-9', streamOf('56789')))
  const a = makeRes()
  const b = makeRes()
  await s.proxyRemoteStream(url, makeReq({ range: 'bytes=0-9' }), a)
  initial.write('01234')
  const dir = path.join(global.MetadataPath, 'strm-cache')
  await until(() => fs.readdirSync(dir).some((name) => fs.statSync(path.join(dir, name)).size === 5))
  await s.proxyRemoteStream(url, makeReq({ range: 'bytes=5-9' }), b)
  initial.end('56789')
  await Promise.all([finished(a), finished(b)])
  await until(() => !fs.readdirSync(dir).some((file) => file.endsWith('.part')))
  assert.deepEqual(axios.calls.map((c) => c.headers.Range), ['bytes=0-9', 'bytes=5-9'])
  assert.equal(a.body(), '0123456789')
  assert.equal(b.body(), '56789')
})

test('aborted listener can still populate a complete, byte-exact cache', async () => {
  const { strmUtils: s, axios } = setup()
  const initial = new PassThrough()
  axios.setHandler(async ({ headers }) => headers.Range === 'bytes=0-9' ? response('0-9', initial) : response('5-9', streamOf('56789')))
  const res = makeRes()
  await s.proxyRemoteStream(url, makeReq({ range: 'bytes=0-9' }), res)
  initial.write('01234')
  res.destroy()
  await until(() => s.getCachedTrack(url))
  assert.equal(fs.readFileSync(s.getCachedTrack(url).path, 'utf8'), '0123456789')
  assert.equal(axios.calls.length, 2)
  assert.equal(axios.calls[1].headers.Range, 'bytes=5-9')
})

test('an already running background fill yields to a foreground seek', async () => {
  const { strmUtils: s, axios } = setup()
  const initial = new PassThrough()
  const fill = new PassThrough()
  axios.setHandler(async ({ headers }) => {
    if (headers.Range === 'bytes=0-9') return response('0-9', initial)
    if (headers['User-Agent'].endsWith('Cache')) return response('5-9', fill)
    return response('6-9', streamOf('6789'))
  })
  const res = makeRes()
  await s.proxyRemoteStream(url, makeReq({ range: 'bytes=0-9' }), res)
  initial.write('01234')
  res.destroy()
  await until(() => fill.readableFlowing)
  const seek = makeRes()
  await s.proxyRemoteStream(url, makeReq({ range: 'bytes=6-9' }), seek)
  await finished(seek)
  assert.equal(fill.destroyed, true)
  assert.equal(seek.body(), '6789')
  assert.equal(s.getCachedTrack(url), null)
})

test('finish and close on one listener preserve the other active listener', async () => {
  const { strmUtils: s, axios, logs } = setup()
  const first = new PassThrough()
  axios.setHandler(async ({ headers }) => {
    if (headers.Range === 'bytes=2-9') return response('2-9', first)
    if (headers.Range === 'bytes=1-4') return response('1-4', streamOf('1234'))
    return response('0-9', streamOf('0123456789'))
  })
  const a = makeRes()
  const b = makeRes()
  const c = makeRes()
  await s.proxyRemoteStream(url, makeReq({ range: 'bytes=2-9' }), a)
  await s.proxyRemoteStream(url, makeReq({ range: 'bytes=1-4' }), b)
  await finished(b)
  await s.proxyRemoteStream(url, makeReq({ range: 'bytes=0-9' }), c)
  assert.ok(logs.some((l) => l.message.includes('skipping disk cache')))
  first.end('23456789')
  await Promise.all([finished(a), finished(c)])
})

test('a cacheable response without Axios redirect fields still plays', async () => {
  const { strmStream, axios, strmUtils: s } = setup()
  axios.setHandler(async () => ({ status: 200, headers: { 'content-length': '2' }, data: streamOf('ok') }))
  const res = makeRes()
  await strmStream.serveStrmStream(makeReq(), res, url)
  await finished(res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.body(), 'ok')
  await until(() => s.getCachedTrack(url))
})

test('a failing prewarm chain retries only once', async () => {
  const { strmUtils: s, axios } = setup({ STRM_WARM_RETRY_MS: '15' })
  axios.setHandler(async () => { throw new Error('offline') })
  await s.warmRemoteUrl(url)
  await until(() => axios.calls.length >= 2)
  await wait(70)
  assert.equal(axios.calls.length, 2)
})

test('a failed origin cannot block other services and only one recovery probe runs', async () => {
  const { strmUtils: s, axios } = setup({ STRM_BREAKER_THRESHOLD: '1', STRM_BREAKER_COOLDOWN_MS: '50' })
  const probe = Promise.withResolvers()
  axios.setHandler(async (config) => {
    if (config.url !== url) return response('0-1', streamOf('ok'))
    if (axios.calls.length === 1) throw Object.assign(new Error('offline'), { response: { status: 500 } })
    return probe.promise
  })
  await s.proxyRemoteStream(url, makeReq(), makeRes())
  const other = makeRes()
  await s.proxyRemoteStream('https://other.example/a.mp3', makeReq(), other)
  assert.equal(other.statusCode, 206)
  await wait(60)
  const recovering = s.proxyRemoteStream(url, makeReq(), makeRes())
  const blocked = makeRes()
  await s.proxyRemoteStream(url, makeReq(), blocked)
  assert.equal(blocked.statusCode, 503)
  probe.resolve(response('0-1', streamOf('ok')))
  await recovering
  assert.equal(s.isBreakerOpen(), false)
})

test('mapped paths use HTTP for size and priority warm even if next-track preloading is off', async () => {
  const { strmUtils: s, axios } = setup({ STRM_DIRECT_URL_MAP: '/cloud=https://list.example', STRM_PRELOAD_NEXT: '0' })
  axios.setHandler(async () => ({ status: 200, headers: { 'content-length': '10' }, data: streamOf('ok') }))
  const target = '/cloud/book/1.m4a'
  assert.equal(await s.getStrmTargetSize(target), 10)
  await s.warmRemoteUrl(await s.resolveRemoteTarget(target), { trigger: 'detail', priority: true })
  assert.deepEqual(axios.calls.map((c) => c.url), [url, url])
})
