// 2026-12-04 16:19: the tee for a 6.2MB track and the player's range request
// downloaded the same file concurrently; the cloud drive stalled both and the
// stream moved zero bytes for 58 seconds ("播不出来").
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const Path = require('path')
const { PassThrough } = require('stream')

const tmpRoot = fs.mkdtempSync(Path.join(os.tmpdir(), 'strm-pause-'))
global.MetadataPath = tmpRoot

const { loadStrmModules, makeRes, makeReq, streamOf } = require('./helpers/strmStubs')

const ENV_KEYS = ['STRM_HEDGE_MS', 'STRM_RESOLVE_HEDGE_MS', 'STRM_STREAM_RETRY', 'STRM_DISK_CACHE', 'STRM_URL_CACHE_MAX']

function fresh(env = {}) {
  for (const key of ENV_KEYS) delete process.env[key]
  process.env.STRM_URL_CACHE_MAX = '50'
  Object.assign(process.env, env)
  return loadStrmModules()
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('同一轨的第二个请求会暂停落盘（避免并发下载被云盘掐流）', async () => {
  const { strmUtils: S, axios, logs } = fresh({ STRM_HEDGE_MS: '0' })
  const url = 'https://openlist.local/dav/pause.m4a'
  const signed = `https://cdn.example.com/pause.m4b?Expires=${Math.floor(Date.now() / 1000) + 3600}`
  const slow = new PassThrough()

  axios.setHandler(async (config) => {
    const range = String(config.headers.Range || '')
    if (range === 'bytes=0-9') {
      return { status: 206, headers: { 'content-range': 'bytes 0-9/10' }, data: slow, request: { res: { responseUrl: signed } } }
    }
    return { status: 206, headers: { 'content-range': 'bytes 5-9/10' }, data: streamOf('56789'), request: { res: { responseUrl: signed } } }
  })

  const resA = makeRes()
  const pendingA = S.proxyRemoteStream(url, makeReq({ range: 'bytes=0-9' }), resA)
  slow.write(Buffer.from('01234'))
  await wait(30)

  const started = logs.some((entry) => String(entry.message).includes('caching track to disk'))
  assert.ok(started, '第一个请求应该开始落盘')

  const resB = makeRes()
  await S.proxyRemoteStream(url, makeReq({ range: 'bytes=5-9' }), resB)
  const paused = logs.some((entry) => String(entry.message).includes('pausing its disk cache write'))
  assert.ok(paused, '第二个请求到来时应暂停落盘')

  slow.end(Buffer.from('56789'))
  await pendingA
  assert.strictEqual(resB.statusCode, 206)
})
