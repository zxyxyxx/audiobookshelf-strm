// IPv4-first resolution: an overseas server with a broken IPv6 path to a CN CDN
// burns ~2.5s per request in happy-eyeballs before ETIMEDOUT.
const test = require('node:test')
const assert = require('node:assert')
const dns = require('dns')

const { loadStrmModules } = require('./helpers/strmStubs')

function fresh(env = {}) {
  for (const key of ['STRM_DNS_IPV4_FIRST']) delete process.env[key]
  Object.assign(process.env, env)
  return loadStrmModules()
}

test('默认把 DNS 结果顺序设为 ipv4first', () => {
  dns.setDefaultResultOrder('verbatim')
  fresh({})
  assert.strictEqual(dns.getDefaultResultOrder(), 'ipv4first')
})

test('STRM_DNS_IPV4_FIRST=0 时不动默认顺序', () => {
  dns.setDefaultResultOrder('verbatim')
  fresh({ STRM_DNS_IPV4_FIRST: '0' })
  assert.strictEqual(dns.getDefaultResultOrder(), 'verbatim')
  dns.setDefaultResultOrder('verbatim')
})
