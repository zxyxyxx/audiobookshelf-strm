// 2026-12-04 11:16: the detail page started a warm, the user pressed play five
// seconds later, and the play request *cancelled* the warm and walked the cloud
// directory again - 23.9s before the first byte, with two directory walks.
const test = require('node:test')
const assert = require('node:assert')

const { loadStrmModules, makeRes, makeReq, streamOf } = require('./helpers/strmStubs')

const ENV_KEYS = ['STRM_WAIT_WARM_MS', 'STRM_HEDGE_MS', 'STRM_RESOLVE_HEDGE_MS', 'STRM_STREAM_RETRY', 'STRM_DISK_CACHE', 'STRM_URL_CACHE_MAX']

function fresh(env = {}) {
  for (const key of ENV_KEYS) delete process.env[key]
  process.env.STRM_URL_CACHE_MAX = '50'
  process.env.STRM_DISK_CACHE = '0'
  Object.assign(process.env, env)
  return loadStrmModules()
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('播放请求等待同 URL 的预热，不再重复翻目录', async () => {
  const { strmUtils: S, axios } = fresh({ STRM_WAIT_WARM_MS: '3000', STRM_HEDGE_MS: '0' })
  const url = 'https://openlist.local/dav/warmwait.m4a'
  const signed = `https://cdn.example.com/w.m4b?Expires=${Math.floor(Date.now() / 1000) + 3600}`
  let directoryWalks = 0

  axios.setHandler(async (config) => {
    const ua = String(config.headers['User-Agent'] || '')
    if (ua.includes('Preload')) {
      directoryWalks++
      await wait(150)
      return { status: 206, headers: { 'content-range': 'bytes 0-1/100' }, data: streamOf('ab'), request: { res: { responseUrl: signed } } }
    }
    return { status: 206, headers: { 'content-range': 'bytes 0-99/100' }, data: streamOf('x'.repeat(100)), request: { res: { responseUrl: config.url } } }
  })

  const warm = S.warmRemoteUrl(url, { priority: true })
  await wait(20)

  const res = makeRes()
  await S.proxyRemoteStream(url, makeReq({ range: 'bytes=0-99' }), res)
  await warm

  assert.strictEqual(res.statusCode, 206)
  assert.strictEqual(directoryWalks, 1, '预热翻过目录后，播放请求不该再翻一次')
  assert.ok(S.getCachedRemoteUrl(url), '播放请求应复用预热拿到的签名 URL')
})

test('预热超时后才取消并自行解析', async () => {
  const { strmUtils: S, axios } = fresh({ STRM_WAIT_WARM_MS: '50', STRM_HEDGE_MS: '0' })
  const url = 'https://openlist.local/dav/warmslow.m4a'
  const signed = `https://cdn.example.com/s.m4b?Expires=${Math.floor(Date.now() / 1000) + 3600}`
  let walks = 0

  axios.setHandler(async (config) => {
    const ua = String(config.headers['User-Agent'] || '')
    walks++
    if (ua.includes('Preload')) {
      await wait(2000) // 预热卡住
      return { status: 206, headers: {}, data: streamOf('ab'), request: { res: { responseUrl: signed } } }
    }
    return { status: 206, headers: { 'content-range': 'bytes 0-99/100' }, data: streamOf('y'.repeat(100)), request: { res: { responseUrl: signed } } }
  })

  const warm = S.warmRemoteUrl(url, { priority: true }).catch(() => {})
  await wait(10)
  const res = makeRes()
  await S.proxyRemoteStream(url, makeReq({ range: 'bytes=0-99' }), res)
  await warm

  assert.strictEqual(res.statusCode, 206)
  assert.ok(walks >= 2, '预热超时后应自行解析')
})
