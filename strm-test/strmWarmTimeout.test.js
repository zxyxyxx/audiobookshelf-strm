// 2026-12-03: "Warm failed: timeout of 30000ms exceeded" appeared constantly.
// A warm runs the same directory walk as a play resolve, so a 30s cap cut it off
// before the walk finished whenever STRM_RESOLVE_TIMEOUT_MS was raised.
const test = require('node:test')
const assert = require('node:assert')

const { loadStrmModules } = require('./helpers/strmStubs')

const ENV_KEYS = ['STRM_RESOLVE_TIMEOUT_MS', 'STRM_WARM_TIMEOUT_MS', 'STRM_STREAM_TIMEOUT_MS', 'STRM_URL_CACHE_MAX']

function fresh(env = {}) {
  for (const key of ENV_KEYS) delete process.env[key]
  process.env.STRM_URL_CACHE_MAX = '50'
  Object.assign(process.env, env)
  return loadStrmModules()
}

test('默认预热超时 = 解析超时 + 10s（不会在翻目录途中被掐断）', () => {
  const { strmUtils: S } = fresh({ STRM_RESOLVE_TIMEOUT_MS: '45000' })
  assert.strictEqual(S.UPSTREAM_TIMEOUTS.resolve, 45000)
  assert.strictEqual(S.UPSTREAM_TIMEOUTS.warm, 55000)
})

test('解析超时调大时，预热超时自动跟着变大', () => {
  const { strmUtils: S } = fresh({ STRM_RESOLVE_TIMEOUT_MS: '90000' })
  assert.strictEqual(S.UPSTREAM_TIMEOUTS.warm, 100000)
})

test('显式设置 STRM_WARM_TIMEOUT_MS 时以它为准', () => {
  const { strmUtils: S } = fresh({ STRM_RESOLVE_TIMEOUT_MS: '45000', STRM_WARM_TIMEOUT_MS: '70000' })
  assert.strictEqual(S.UPSTREAM_TIMEOUTS.warm, 70000)
})
