// 2026-12-02 03:31: a cache-miss attempt timed out at STRM_RESOLVE_TIMEOUT_MS
// (45s) and the hard-coded STRM_RETRY_FAST_FAIL_MS (20s) then aborted the
// retry loop: "Attempt 2/3 burned 45002ms ... giving up" -> 52s wait, then 504.
// The per-attempt timeout already bounds each attempt, so that guard must be
// opt-in and, when set, larger than the resolve timeout.
const test = require('node:test')
const assert = require('node:assert')

const { loadStrmModules, makeRes, makeReq, streamOf } = require('./helpers/strmStubs')

const ENV_KEYS = ['STRM_STREAM_RETRY', 'STRM_RETRY_FAST_FAIL_MS', 'STRM_STREAM_TIMEOUT_MS', 'STRM_RESOLVE_TIMEOUT_MS', 'STRM_URL_CACHE_MAX']

function fresh(env = {}) {
  for (const key of ENV_KEYS) delete process.env[key]
  process.env.STRM_URL_CACHE_MAX = '50'
  Object.assign(process.env, env)
  return loadStrmModules()
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('默认关闭快失败门槛：慢失败仍会重试（复刻 2026-12-02 03:31 的 52 秒 504）', async () => {
  const { strmUtils: S, axios } = fresh({})
  let attempts = 0
  axios.setHandler(async () => {
    attempts++
    await wait(30) // 比默认门槛更长，模拟「一次慢尝试」
    const error = new Error('timeout of 20000ms exceeded')
    error.code = 'ECONNABORTED'
    throw error
  })

  const res = makeRes()
  await S.proxyRemoteStream('https://openlist.local/dav/slow.m4a', makeReq(), res)

  assert.strictEqual(res.statusCode, 504)
  assert.strictEqual(attempts, 2, 'STRM_STREAM_RETRY=1 → 2 次尝试，不该被耗时门槛砍掉')
})

test('显式设置 STRM_RETRY_FAST_FAIL_MS 时才生效', async () => {
  const { strmUtils: S, axios } = fresh({ STRM_RETRY_FAST_FAIL_MS: '10' })
  let attempts = 0
  axios.setHandler(async () => {
    attempts++
    await wait(30)
    const error = new Error('timeout')
    error.code = 'ECONNABORTED'
    throw error
  })

  const res = makeRes()
  await S.proxyRemoteStream('https://openlist.local/dav/slow2.m4a', makeReq(), res)

  assert.strictEqual(res.statusCode, 504)
  assert.strictEqual(attempts, 1, '显式门槛生效后不再重试')
})

test('STRM_STREAM_RETRY=2 → 最多 3 次尝试', async () => {
  const { strmUtils: S, axios } = fresh({ STRM_STREAM_RETRY: '2' })
  let attempts = 0
  axios.setHandler(async () => {
    attempts++
    const error = new Error('reset')
    error.code = 'ECONNRESET'
    throw error
  })

  const res = makeRes()
  await S.proxyRemoteStream('https://openlist.local/dav/x.m4a', makeReq(), res)

  assert.strictEqual(res.statusCode, 502)
  assert.strictEqual(attempts, 3)
})

test('第三次尝试成功（1/3 → 2/3 → 成功）', async () => {
  const { strmUtils: S, axios } = fresh({ STRM_STREAM_RETRY: '2' })
  let attempts = 0
  axios.setHandler(async () => {
    attempts++
    if (attempts < 3) {
      const error = new Error('timeout')
      error.code = 'ETIMEDOUT'
      throw error
    }
    return { status: 200, headers: {}, data: streamOf('ok'), request: { res: { responseUrl: 'https://cdn.example.com/z.m4b' } } }
  })

  const res = makeRes()
  await S.proxyRemoteStream('https://openlist.local/dav/z.m4a', makeReq(), res)

  assert.strictEqual(res.statusCode, 200)
  assert.strictEqual(attempts, 3)
})
