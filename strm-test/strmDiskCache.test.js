// On-disk track cache: a player issues 4-6 overlapping range requests per track
// and every one of them costs 4-9s on a slow cross-border link. Once a complete
// track is cached, seeks and replays are served locally.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const Path = require('path')

const tmpRoot = fs.mkdtempSync(Path.join(os.tmpdir(), 'strm-diskcache-'))
global.MetadataPath = tmpRoot

const { loadStrmModules, makeRes, makeReq, streamOf } = require('./helpers/strmStubs')

function fresh(env = {}) {
  for (const key of ['STRM_DISK_CACHE', 'STRM_DISK_CACHE_MB', 'STRM_DISK_CACHE_MAX_FILE_MB', 'STRM_HEDGE_MS', 'STRM_STREAM_RETRY', 'STRM_URL_CACHE_MAX']) delete process.env[key]
  process.env.STRM_URL_CACHE_MAX = '50'
  Object.assign(process.env, env)
  return loadStrmModules()
}

function okFullResponse(url, body) {
  return {
    status: 206,
    headers: { 'content-range': `bytes 0-${body.length - 1}/${body.length}`, 'content-length': String(body.length) },
    data: streamOf(body),
    request: { res: { responseUrl: url } }
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('第一次播放落盘，第二次直接从磁盘服务（不再打上游）', async () => {
  const { strmUtils: S, axios } = fresh({ STRM_HEDGE_MS: '0' })
  const body = 'ABCDEFGHIJ'
  const url = 'https://openlist.local/dav/track1.m4a'
  axios.setHandler(async (config) => okFullResponse(config.url, body))

  // First request: streams upstream and caches
  const res1 = makeRes()
  await S.proxyRemoteStream(url, makeReq({ range: 'bytes=0-9' }), res1)
  await wait(120) // let the write stream finish
  const cached = S.getCachedTrack(url)
  assert.ok(cached, '应已写入磁盘缓存')
  assert.strictEqual(cached.size, body.length)

  // Second request: served from disk, no upstream call
  const callsBefore = axios.calls.length
  const res2 = makeRes()
  await S.proxyRemoteStream(url, makeReq({ range: 'bytes=2-5' }), res2)
  await wait(60)

  assert.strictEqual(axios.calls.length, callsBefore, '命中磁盘缓存后不应再请求上游')
  assert.strictEqual(res2.statusCode, 206)
  assert.strictEqual(res2.headers['content-range'], `bytes 2-5/${body.length}`)
  assert.strictEqual(res2.headers['content-length'], 4)
})

test('磁盘缓存支持后缀 Range（bytes=-N）', () => {
  const { strmUtils: S } = fresh({})
  const file = Path.join(tmpRoot, 'suffix.bin')
  fs.writeFileSync(file, '0123456789')
  const res = makeRes()
  const ok = S.serveCachedTrack(makeReq({ range: 'bytes=-3' }), res, { path: file, size: 10 }, 'https://x/y.m4a')
  assert.strictEqual(ok, true)
  assert.strictEqual(res.statusCode, 206)
  assert.strictEqual(res.headers['content-range'], 'bytes 7-9/10')
})

test('越界 Range 返回 416', () => {
  const { strmUtils: S } = fresh({})
  const file = Path.join(tmpRoot, 'oob.bin')
  fs.writeFileSync(file, '0123456789')
  const res = makeRes()
  S.serveCachedTrack(makeReq({ range: 'bytes=20-30' }), res, { path: file, size: 10 }, 'https://x/y.m4a')
  assert.strictEqual(res.statusCode, 416)
  assert.strictEqual(res.headers['content-range'], 'bytes */10')
})

test('只缓存完整文件：部分 206 不落盘', async () => {
  const { strmUtils: S, axios } = fresh({ STRM_HEDGE_MS: '0' })
  const url = 'https://openlist.local/dav/partial.m4a'
  axios.setHandler(async (config) => ({
    status: 206,
    headers: { 'content-range': 'bytes 100-199/1000' },
    data: streamOf('x'.repeat(100)),
    request: { res: { responseUrl: config.url } }
  }))

  const res = makeRes()
  await S.proxyRemoteStream(url, makeReq({ range: 'bytes=100-199' }), res)
  await wait(80)
  assert.strictEqual(S.getCachedTrack(url), null, '部分内容不能进缓存')
})

test('STRM_DISK_CACHE=0 时完全不缓存', async () => {
  const { strmUtils: S, axios } = fresh({ STRM_DISK_CACHE: '0', STRM_HEDGE_MS: '0' })
  const url = 'https://openlist.local/dav/nocache.m4a'
  axios.setHandler(async (config) => okFullResponse(config.url, 'ABCD'))

  const res = makeRes()
  await S.proxyRemoteStream(url, makeReq({ range: 'bytes=0-3' }), res)
  await wait(80)
  assert.strictEqual(S.getCachedTrack(url), null)
})

test('getCacheTarget 只认完整区间', () => {
  const { strmUtils: S } = fresh({})
  assert.ok(S.getCacheTarget({ status: 206, headers: { 'content-range': 'bytes 0-99/100' } }, 'https://x/a.m4a'))
  assert.strictEqual(S.getCacheTarget({ status: 206, headers: { 'content-range': 'bytes 10-99/100' } }, 'https://x/a.m4a'), null)
  assert.ok(S.getCacheTarget({ status: 200, headers: { 'content-length': '100' } }, 'https://x/a.m4a'))
  assert.strictEqual(S.getCacheTarget({ status: 200, headers: {} }, 'https://x/a.m4a'), null)
})
