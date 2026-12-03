// 2026-12-03 21:54: the upstream answered HTTP 500 for ten minutes straight.
// Retrying 3x per request with 12-20s timeouts turned that outage into 36-68s
// hangs per track, while tracks already on disk played instantly.
const test = require('node:test')
const assert = require('node:assert')

const { loadStrmModules, makeRes, makeReq, streamOf } = require('./helpers/strmStubs')

const ENV_KEYS = [
  'STRM_BREAKER_THRESHOLD',
  'STRM_BREAKER_COOLDOWN_MS',
  'STRM_STREAM_RETRY',
  'STRM_STREAM_TIMEOUT_MS',
  'STRM_RESOLVE_TIMEOUT_MS',
  'STRM_HEDGE_MS',
  'STRM_RESOLVE_HEDGE_MS',
  'STRM_DISK_CACHE',
  'STRM_URL_CACHE_MAX'
]

function fresh(env = {}) {
  for (const key of ENV_KEYS) delete process.env[key]
  process.env.STRM_URL_CACHE_MAX = '50'
  process.env.STRM_DISK_CACHE = '0'
  Object.assign(process.env, env)
  return loadStrmModules()
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('连续 3 次 5xx 后熔断：后续请求直接 503，不再打上游', async () => {
  const { strmUtils: S, axios } = fresh({ STRM_STREAM_RETRY: '0', STRM_HEDGE_MS: '0', STRM_RESOLVE_HEDGE_MS: '0' })
  let calls = 0
  axios.setHandler(async () => {
    calls++
    const error = new Error('boom')
    error.response = { status: 500 }
    throw error
  })

  for (let i = 0; i < 3; i++) {
    const res = makeRes()
    await S.proxyRemoteStream(`https://openlist.local/dav/f${i}.m4a`, makeReq(), res)
    assert.strictEqual(res.statusCode, 500, '前 3 次应把上游的 500 透传')
  }
  assert.strictEqual(calls, 3)

  const res = makeRes()
  await S.proxyRemoteStream('https://openlist.local/dav/f4.m4a', makeReq(), res)
  assert.strictEqual(res.statusCode, 503, '熔断后应快速 503')
  assert.strictEqual(calls, 3, '熔断期间不应再请求上游')
})

test('冷却期过后放一个请求探路，成功即恢复', async () => {
  const { strmUtils: S, axios } = fresh({ STRM_STREAM_RETRY: '0', STRM_HEDGE_MS: '0', STRM_RESOLVE_HEDGE_MS: '0', STRM_BREAKER_COOLDOWN_MS: '40' })
  let calls = 0
  let failing = true
  axios.setHandler(async (config) => {
    calls++
    if (failing) {
      const error = new Error('boom')
      error.response = { status: 500 }
      throw error
    }
    return { status: 200, headers: {}, data: streamOf('ok'), request: { res: { responseUrl: config.url } } }
  })

  for (let i = 0; i < 3; i++) {
    await S.proxyRemoteStream(`https://openlist.local/dav/g${i}.m4a`, makeReq(), makeRes())
  }
  assert.strictEqual(S.isBreakerOpen(), true, '应处于熔断状态')

  await wait(60)
  failing = false
  const res = makeRes()
  await S.proxyRemoteStream('https://openlist.local/dav/g9.m4a', makeReq(), res)
  assert.strictEqual(res.statusCode, 200, '冷却后探路成功')
  assert.strictEqual(S.isBreakerOpen(), false)
})

test('中途成功会清零失败计数', async () => {
  const { strmUtils: S, axios } = fresh({ STRM_STREAM_RETRY: '0', STRM_HEDGE_MS: '0', STRM_RESOLVE_HEDGE_MS: '0' })
  let mode = 'fail'
  axios.setHandler(async (config) => {
    if (mode === 'fail') {
      const error = new Error('boom')
      error.response = { status: 500 }
      throw error
    }
    return { status: 200, headers: {}, data: streamOf('ok'), request: { res: { responseUrl: config.url } } }
  })

  await S.proxyRemoteStream('https://openlist.local/dav/h1.m4a', makeReq(), makeRes())
  await S.proxyRemoteStream('https://openlist.local/dav/h2.m4a', makeReq(), makeRes())
  mode = 'ok'
  await S.proxyRemoteStream('https://openlist.local/dav/h3.m4a', makeReq(), makeRes())
  mode = 'fail'
  await S.proxyRemoteStream('https://openlist.local/dav/h4.m4a', makeReq(), makeRes())
  await S.proxyRemoteStream('https://openlist.local/dav/h5.m4a', makeReq(), makeRes())

  assert.strictEqual(S.isBreakerOpen(), false, '中间成功过，就不该熔断')
})

test('STRM_BREAKER_THRESHOLD=0 时不熔断', async () => {
  const { strmUtils: S, axios } = fresh({ STRM_STREAM_RETRY: '0', STRM_HEDGE_MS: '0', STRM_RESOLVE_HEDGE_MS: '0', STRM_BREAKER_THRESHOLD: '0' })
  axios.setHandler(async () => {
    const error = new Error('boom')
    error.response = { status: 500 }
    throw error
  })

  for (let i = 0; i < 5; i++) {
    const res = makeRes()
    await S.proxyRemoteStream(`https://openlist.local/dav/i${i}.m4a`, makeReq(), res)
    assert.strictEqual(res.statusCode, 500)
  }
  assert.strictEqual(S.isBreakerOpen(), false)
})
