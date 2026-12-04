// 2026-12-04 00:31: track 1193 was requested as a whole file at 00:00 (and the
// log said "caching track to disk") yet was still a cache miss 30 minutes later.
// The player buffers ahead and closes the socket, so the tee never reached 100%.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const Path = require('path')
const { PassThrough } = require('stream')

const tmpRoot = fs.mkdtempSync(Path.join(os.tmpdir(), 'strm-complete-'))
global.MetadataPath = tmpRoot

const { loadStrmModules, makeRes, makeReq, streamOf } = require('./helpers/strmStubs')

const ENV_KEYS = ['STRM_DISK_CACHE', 'STRM_DISK_CACHE_MB', 'STRM_DISK_CACHE_MIN_RATIO', 'STRM_HEDGE_MS', 'STRM_STREAM_RETRY', 'STRM_URL_CACHE_MAX']

function fresh(env = {}) {
  for (const key of ENV_KEYS) delete process.env[key]
  process.env.STRM_URL_CACHE_MAX = '50'
  Object.assign(process.env, env)
  return loadStrmModules()
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('客户端读一半就断开 → 后台补齐剩余字节并落盘', async () => {
  const { strmUtils: S, axios } = fresh({ STRM_HEDGE_MS: '0' })
  const body = 'ABCDEFGHIJ' // 10 bytes
  const url = 'https://openlist.local/dav/half.m4a'
  let calls = 0
  axios.setHandler(async (config) => {
    calls++
    if (calls === 1) {
      // 第一次：完整文件，但客户端只读前 6 字节就断
      return {
        status: 206,
        headers: { 'content-range': 'bytes 0-9/10', 'content-length': '10' },
        data: streamOf(body),
        request: { res: { responseUrl: 'https://cdn.example.com/half.m4b' } }
      }
    }
    // 后台补齐：从第 6 字节继续
    const range = String(config.headers.Range || '')
    assert.strictEqual(range, 'bytes=6-9')
    return {
      status: 206,
      headers: { 'content-range': 'bytes 6-9/10' },
      data: streamOf(body.slice(6)),
      request: { res: { responseUrl: 'https://cdn.example.com/half.m4b' } }
    }
  })

  const res = makeRes()
  // 让下游只消费一部分然后关闭，模拟播放器断开
  const fakeRes = Object.assign(res, {
    write: () => true,
    end: () => {},
    destroy: () => {}
  })
  const promise = S.proxyRemoteStream(url, makeReq({ range: 'bytes=0-9' }), fakeRes)
  await wait(30)
  // 模拟客户端断开：触发上游流的 aborted
  await promise
  await wait(400)

  const cached = S.getCachedTrack(url)
  assert.ok(cached, '后台补齐后应存在完整缓存')
  assert.strictEqual(cached.size, 10)
  assert.strictEqual(fs.readFileSync(cached.path, 'utf8'), body)
})

test('读得太少（低于 STRM_DISK_CACHE_MIN_RATIO）不补全，直接丢弃', async () => {
  const { strmUtils: S } = fresh({ STRM_DISK_CACHE_MIN_RATIO: '0.9' })
  const stream = new PassThrough()
  const target = { dir: Path.join(tmpRoot, 'strm-cache'), key: 'tiny', size: 1000 }
  fs.mkdirSync(target.dir, { recursive: true })
  S.startCacheWrite(target, stream, 'https://cdn.example.com/x.m4b')
  stream.write(Buffer.alloc(100))
  stream.destroy() // 提前断开
  await wait(150)
  assert.ok(!fs.existsSync(Path.join(target.dir, 'tiny.bin')), '不该生成缓存')
})

test('落盘未完成时，已下载的字节直接从 .part 提供（不再抢上游）', () => {
  const { strmUtils: S } = fresh({})
  const part = Path.join(tmpRoot, 'inflight.part')
  fs.writeFileSync(part, Buffer.alloc(2 * 1024 * 1024, 65)) // 2MB 已下载
  const state = { tmpPath: part, size: 6518836, written: 2 * 1024 * 1024 }

  const res = makeRes()
  const ok = S.servePartialCache(makeReq({ range: 'bytes=1048576-6518835' }), res, state, 'https://x/y.m4a')
  assert.strictEqual(ok, true, '应命中半成品缓存')
  assert.strictEqual(res.statusCode, 206)
  assert.strictEqual(res.headers['content-range'], 'bytes 1048576-2097151/6518836')
  assert.strictEqual(res.headers['content-length'], 1048576)
})

test('请求的起点还没下载到 → 交回上游', () => {
  const { strmUtils: S } = fresh({})
  const part = Path.join(tmpRoot, 'inflight2.part')
  fs.writeFileSync(part, Buffer.alloc(1024 * 1024, 65)) // 只有 1MB
  const state = { tmpPath: part, size: 6518836, written: 1024 * 1024 }
  const res = makeRes()
  assert.strictEqual(S.servePartialCache(makeReq({ range: 'bytes=5000000-6518835' }), res, state, 'https://x/y.m4a'), false)
})

test('已下载不足 STRM_PARTIAL_CACHE_MIN_KB → 交回上游', () => {
  const { strmUtils: S } = fresh({})
  const part = Path.join(tmpRoot, 'inflight3.part')
  fs.writeFileSync(part, Buffer.alloc(100 * 1024, 65)) // 100KB < 256KB
  const state = { tmpPath: part, size: 6518836, written: 100 * 1024 }
  const res = makeRes()
  assert.strictEqual(S.servePartialCache(makeReq({ range: 'bytes=0-6518835' }), res, state, 'https://x/y.m4a'), false)
})
