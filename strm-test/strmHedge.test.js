// Hedged requests: on a lossy cross-border link a blackholed connection only
// surfaces when the timeout fires (8s), so the player spins. After
// STRM_HEDGE_MS without response headers a second request is opened on a fresh
// socket and the first answer wins (the loser is cancelled).
const test = require('node:test')
const assert = require('node:assert')

const { loadStrmModules, makeRes, makeReq, streamOf } = require('./helpers/strmStubs')

const ENV_KEYS = ['STRM_HEDGE_MS', 'STRM_RESOLVE_HEDGE_MS', 'STRM_STREAM_TIMEOUT_MS', 'STRM_RESOLVE_TIMEOUT_MS', 'STRM_STREAM_RETRY', 'STRM_URL_CACHE_MAX']

function fresh(env = {}) {
  for (const key of ENV_KEYS) delete process.env[key]
  process.env.STRM_URL_CACHE_MAX = '50'
  Object.assign(process.env, env)
  return loadStrmModules()
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function okResponse(url) {
  return { status: 206, headers: { 'content-range': 'bytes 0-1023/2048' }, data: streamOf('abc'), request: { res: { responseUrl: url } } }
}

test('对冲：第一条不回音，2.5s 后开第二条，第二条成功', async () => {
  const { strmUtils: S, axios } = fresh({ STRM_HEDGE_MS: '60' })
  const url = 'https://openlist.local/dav/hedge.m4a'
  const signed = `https://cdn.example.com/hedge.m4b?Expires=${Math.floor(Date.now() / 1000) + 3600}`
  S.cacheRemoteUrl(url, signed)

  const cancelled = []
  let calls = 0
  axios.setHandler(async (config) => {
    const id = ++calls
    config.cancelToken.promise.catch(() => cancelled.push(id))
    if (calls === 1) return new Promise(() => {}) // 第一条永远不回音（黑洞）
    return okResponse(config.url)
  })

  const startedAt = Date.now()
  const res = makeRes()
  await S.proxyRemoteStream(url, makeReq({ range: 'bytes=0-1023' }), res)
  const elapsed = Date.now() - startedAt

  assert.strictEqual(res.statusCode, 206)
  assert.strictEqual(calls, 2, '应发出两条请求')
  assert.deepStrictEqual(cancelled, [1], '第二条流仍在播放，只应取消第一条')
  assert.ok(elapsed < 2000, `应在对冲延迟后很快返回，实际 ${elapsed}ms`)
})

test('对冲关闭（STRM_HEDGE_MS=0）时只发一条请求', async () => {
  const { strmUtils: S, axios } = fresh({ STRM_HEDGE_MS: '0', STRM_STREAM_TIMEOUT_MS: '300', STRM_STREAM_RETRY: '0' })
  const url = 'https://openlist.local/dav/nohedge.m4a'
  const signed = `https://cdn.example.com/nohedge.m4b?Expires=${Math.floor(Date.now() / 1000) + 3600}`
  S.cacheRemoteUrl(url, signed)

  let calls = 0
  axios.setHandler(async () => {
    calls++
    await wait(50)
    const error = new Error('timeout')
    error.code = 'ECONNABORTED'
    throw error
  })

  const res = makeRes()
  await S.proxyRemoteStream(url, makeReq(), res)
  assert.strictEqual(calls, 1, '关闭对冲后不应有第二条并行请求')
})

test('resolve 路径响应快时不对冲（只有一条解析请求）', async () => {
  const { strmUtils: S, axios } = fresh({ STRM_HEDGE_MS: '30', STRM_RESOLVE_HEDGE_MS: '30' })
  let calls = 0
  axios.setHandler(async (config) => {
    calls++
    await wait(10) // 比对冲延迟还快
    return okResponse(config.url)
  })

  const res = makeRes()
  await S.proxyRemoteStream('https://openlist.local/dav/resolve.m4a', makeReq(), res)

  assert.strictEqual(res.statusCode, 206)
  assert.strictEqual(calls, 1, '解析很快就回来，不该再发第二条')
})

test('resolve 卡死时会对冲（17:37 那 4 轨连续 504 的场景）', async () => {
  const { strmUtils: S, axios } = fresh({ STRM_RESOLVE_HEDGE_MS: '40', STRM_RESOLVE_TIMEOUT_MS: '5000' })
  let calls = 0
  axios.setHandler(async (config) => {
    calls++
    if (calls === 1) return new Promise(() => {}) // 第一次解析永远不回音
    return okResponse(config.url)
  })

  const startedAt = Date.now()
  const res = makeRes()
  await S.proxyRemoteStream('https://openlist.local/dav/resolve-dead.m4a', makeReq(), res)
  const elapsed = Date.now() - startedAt

  assert.strictEqual(res.statusCode, 206)
  assert.strictEqual(calls, 2, '应并行发起第二次解析')
  assert.ok(elapsed < 2000, `不该等到 5s 超时，实际 ${elapsed}ms`)
})

test('第一条失败时若对冲已在飞，等对冲而不是再开第三条（2026-12-02 20:58）', async () => {
  const { strmUtils: S, axios } = fresh({ STRM_HEDGE_MS: '40', STRM_STREAM_RETRY: '2' })
  const url = 'https://openlist.local/dav/race3.m4a'
  const signed = `https://cdn.example.com/race3.m4b?Expires=${Math.floor(Date.now() / 1000) + 3600}`
  S.cacheRemoteUrl(url, signed)

  let calls = 0
  axios.setHandler(async () => {
    calls++
    if (calls === 1) {
      // 第一条：对冲已经起来之后才失败
      await wait(60)
      const error = new Error('timeout')
      error.code = 'ETIMEDOUT'
      throw error
    }
    await wait(40)
    return okResponse(signed)
  })

  const res = makeRes()
  await S.proxyRemoteStream(url, makeReq(), res)

  assert.strictEqual(res.statusCode, 206)
  assert.strictEqual(calls, 2, '对冲在飞时不应再让重试循环开第三条连接')
})

test('两条都失败时正常返回错误状态', async () => {
  const { strmUtils: S, axios } = fresh({ STRM_HEDGE_MS: '30', STRM_STREAM_RETRY: '0' })
  const url = 'https://openlist.local/dav/both.m4a'
  const signed = `https://cdn.example.com/both.m4b?Expires=${Math.floor(Date.now() / 1000) + 3600}`
  S.cacheRemoteUrl(url, signed)

  axios.setHandler(async () => {
    await wait(10)
    const error = new Error('reset')
    error.code = 'ECONNRESET'
    throw error
  })

  const res = makeRes()
  await S.proxyRemoteStream(url, makeReq(), res)
  assert.strictEqual(res.statusCode, 502)
})
