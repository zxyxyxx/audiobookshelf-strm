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
  for (const key of ['STRM_DISK_CACHE', 'STRM_DISK_CACHE_MB', 'STRM_DISK_CACHE_MAX_FILE_MB', 'STRM_DISK_CACHE_TTL_HOURS', 'STRM_HEDGE_MS', 'STRM_STREAM_RETRY', 'STRM_URL_CACHE_MAX']) delete process.env[key]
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

test('缓存 meta 里记录源 URL（便于按文件名精准清缓存）', async () => {
  const { strmUtils: S, axios } = fresh({ STRM_HEDGE_MS: '0' })
  const url = 'https://openlist.local/dav/诡秘之主 1187 考古队（下）.m4a'
  axios.setHandler(async (config) => okFullResponse(config.url, 'ABCD'))

  const res = makeRes()
  await S.proxyRemoteStream(url, makeReq({ range: 'bytes=0-3' }), res)
  await wait(120)

  const entry = S.getCachedTrack(url)
  assert.ok(entry)
  const meta = JSON.parse(fs.readFileSync(entry.path.replace(/\.bin$/, '.json'), 'utf8'))
  assert.strictEqual(meta.url, url, 'meta 应记录源 URL')
  assert.strictEqual(meta.size, 4)
})

test('TTL 过期后当作未命中并删除文件', async () => {
  const { strmUtils: S, axios } = fresh({ STRM_HEDGE_MS: '0' })
  const url = 'https://openlist.local/dav/ttl.m4a'
  axios.setHandler(async (config) => okFullResponse(config.url, 'ABCDEF'))
  const res = makeRes()
  await S.proxyRemoteStream(url, makeReq({ range: 'bytes=0-5' }), res)
  await wait(120)
  const entry = S.getCachedTrack(url)
  assert.ok(entry, '先要有缓存')

  // 把 cachedAt 改成 8 天前（默认 TTL 7 天）
  const metaPath = entry.path.replace(/\.bin$/, '.json')
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
  meta.cachedAt = Date.now() - 8 * 24 * 60 * 60 * 1000
  fs.writeFileSync(metaPath, JSON.stringify(meta))

  assert.strictEqual(S.getCachedTrack(url), null, '过期应视为未命中')
  assert.ok(!fs.existsSync(metaPath), '过期条目应被删除')
})

test('STRM_DISK_CACHE_TTL_HOURS=0 时永不过期', async () => {
  const { strmUtils: S, axios } = fresh({ STRM_HEDGE_MS: '0', STRM_DISK_CACHE_TTL_HOURS: '0' })
  const url = 'https://openlist.local/dav/forever.m4a'
  axios.setHandler(async (config) => okFullResponse(config.url, 'XYZW'))
  const res = makeRes()
  await S.proxyRemoteStream(url, makeReq({ range: 'bytes=0-3' }), res)
  await wait(120)
  const entry = S.getCachedTrack(url)
  assert.ok(entry)

  const metaPath = entry.path.replace(/\.bin$/, '.json')
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
  meta.cachedAt = Date.now() - 365 * 24 * 60 * 60 * 1000
  fs.writeFileSync(metaPath, JSON.stringify(meta))

  assert.ok(S.getCachedTrack(url), 'TTL=0 时一年前的缓存仍可用')
})
