// The 2026-12-01 log showed two problems with the diagnostics themselves:
//  1. the "same track requested 4 times" warning fired on a track that played
//     fine, because a healthy player issues several *different* range requests;
//  2. the retry after a 15s timeout reused the same pooled socket, so it failed
//     identically ("Retry failed: 504").
const test = require('node:test')
const assert = require('node:assert')

const { loadStrmModules, makeRes, makeReq, streamOf } = require('./helpers/strmStubs')

function fresh(env = {}) {
  for (const key of ['STRM_STREAM_RETRY', 'STRM_RETRY_FAST_FAIL_MS', 'STRM_KEEPALIVE', 'STRM_URL_CACHE_MAX']) delete process.env[key]
  process.env.STRM_URL_CACHE_MAX = '50'
  Object.assign(process.env, env)
  return loadStrmModules()
}

test('noteTrackRequest: 健康的多种 Range 请求不告警（2026-12-01 的误报场景）', () => {
  const { strmUtils: S } = fresh({})
  const sid = 'session-a'
  // Exactly what the log showed for track 1168, which played fine.
  const seq = ['bytes=0-1', 'bytes=0-6207013', 'bytes=32768-6207013', 'bytes=11609-32767', 'bytes=52565-65535']
  const results = seq.map((range, i) => S.noteTrackRequest(sid, 1168, range, 1000 + i * 400))
  assert.deepStrictEqual(results.map((r) => r.warn), [false, false, false, false, false])
  assert.strictEqual(results[4].count, 5)
  assert.strictEqual(results[4].repeatedRange, 1)
})

test('noteTrackRequest: 同一个 Range 重复 3 次（重试循环）才告警', () => {
  const { strmUtils: S } = fresh({})
  const sid = 'session-b'
  const results = [0, 1, 2, 3].map((i) => S.noteTrackRequest(sid, 42, 'bytes=0-', 1000 + i * 1000))
  assert.deepStrictEqual(results.map((r) => r.warn), [false, false, true, true])
  assert.strictEqual(results[3].restarts, 4)
  assert.strictEqual(results[3].repeatedRange, 4)
})

test('noteTrackRequest: 只探测两次不告警', () => {
  const { strmUtils: S } = fresh({})
  const sid = 'session-c'
  const a = S.noteTrackRequest(sid, 7, 'bytes=0-', 1000)
  const b = S.noteTrackRequest(sid, 7, 'bytes=0-', 2000)
  assert.deepStrictEqual([a.warn, b.warn], [false, false])
})

test('noteTrackRequest: 超过 10s 窗口重新计数', () => {
  const { strmUtils: S } = fresh({})
  const sid = 'session-d'
  S.noteTrackRequest(sid, 9, 'bytes=0-', 1000)
  S.noteTrackRequest(sid, 9, 'bytes=0-', 2000)
  S.noteTrackRequest(sid, 9, 'bytes=0-', 3000)
  const after = S.noteTrackRequest(sid, 9, 'bytes=0-', 30000)
  assert.strictEqual(after.count, 1, '窗口过期后应重新计数')
  assert.strictEqual(after.warn, false)
})

test('重试用全新连接（no keep-alive），不复用死 socket', async () => {
  const { strmUtils: S, axios } = fresh({ STRM_RETRY_FAST_FAIL_MS: '20000' })
  let attempts = 0
  axios.setHandler(async (config) => {
    attempts++
    if (attempts === 1) {
      const error = new Error('timeout')
      error.code = 'ETIMEDOUT'
      throw error
    }
    return { status: 200, headers: {}, data: streamOf('ok'), request: { res: { responseUrl: 'https://cdn.example.com/x.m4a' } } }
  })

  const res = makeRes()
  await S.proxyRemoteStream('https://openlist.local/dav/x.m4a', makeReq(), res)

  assert.strictEqual(res.statusCode, 200)
  assert.strictEqual(attempts, 2)
  const first = axios.calls[0]
  const retry = axios.calls[1]
  assert.notStrictEqual(retry.httpsAgent, first.httpsAgent, '重试必须换一个新的 agent')
  assert.strictEqual(retry.httpsAgent.keepAlive, false, '重试的连接不能复用池')
})

test('STRM_KEEPALIVE=0 时首连也不复用连接', async () => {
  const { strmUtils: S, axios } = fresh({ STRM_KEEPALIVE: '0' })
  axios.setHandler(async () => ({ status: 200, headers: {}, data: streamOf('ok'), request: { res: { responseUrl: 'https://cdn.example.com/y.m4a' } } }))
  await S.proxyRemoteStream('https://openlist.local/dav/y.m4a', makeReq(), makeRes())
  assert.strictEqual(axios.calls[0].httpsAgent.keepAlive, false)
})
