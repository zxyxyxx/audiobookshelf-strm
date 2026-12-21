const axios = require('axios')
const http = require('http')
const https = require('https')
const dns = require('dns')
const crypto = require('crypto')
const Path = require('path')
const { pipeline } = require('stream/promises')
const fs = require('../libs/fsExtra')
const Logger = require('../Logger')
const { filePathToPOSIX } = require('./fileUtils')

// Prefer IPv4 for upstream connections.
//
// An overseas server often has a broken IPv6 path to a CN CDN. Node then tries
// every resolved address (happy-eyeballs, 250ms each) and gives up with
// ETIMEDOUT after ~2.5s — exactly the "ETIMEDOUT after 2511-3138ms" failures in
// the 2026-12-02 03:17 log, which were all connection-level, not response-level.
// IPv4-first skips the dead path entirely. Disable with STRM_DNS_IPV4_FIRST=0.
if (process.env.STRM_DNS_IPV4_FIRST !== '0') {
  try {
    dns.setDefaultResultOrder('ipv4first')
  } catch (error) {
    // Node without setDefaultResultOrder: nothing to do.
  }
}

const STRM_COMMENT_PREFIXES = ['#', '//']
const DEFAULT_PROBE_SKIP_PREFIXES = ['/CloudNAS']

// --- HTTP agents -------------------------------------------------------------
// Keep-alive matters for first-byte latency: every cold play used to pay a fresh
// TCP + TLS handshake to OpenList and to the CDN, which is 100-500 ms over WAN
// (more with cold DNS). Sharing one agent per protocol removes that cost from
// the warm path, the refresh path and the streaming path.
//
// But a cross-border link can blackhole a pooled socket: the request goes out and
// nothing ever comes back (the 2026-12-01 log shows 15.001s timeouts interleaved
// with 0.5s successes). So every retry uses throw-away, non-keep-alive agents —
// a retry on the same dead socket is guaranteed to fail again.
// STRM_KEEPALIVE=0 disables pooling entirely (slowest, most robust).
const HTTP_MAX_SOCKETS = Number(process.env.STRM_HTTP_MAX_SOCKETS) || 64
const KEEPALIVE_ENABLED = process.env.STRM_KEEPALIVE !== '0'
const KEEPALIVE_MSECS = Number(process.env.STRM_KEEPALIVE_MSECS) || 15000
const httpAgent = new http.Agent({ keepAlive: KEEPALIVE_ENABLED, keepAliveMsecs: KEEPALIVE_MSECS, maxSockets: HTTP_MAX_SOCKETS })
const httpsAgent = new https.Agent({ keepAlive: KEEPALIVE_ENABLED, keepAliveMsecs: KEEPALIVE_MSECS, maxSockets: HTTP_MAX_SOCKETS })
const AGENT_CONFIG = { httpAgent, httpsAgent }

// One-shot agents for retries: no pooling, so the retry always opens a new socket.
const FRESH_AGENT_CONFIG = {
  httpAgent: new http.Agent({ keepAlive: false }),
  httpsAgent: new https.Agent({ keepAlive: false })
}

// --- Upstream tuning ---------------------------------------------------------
// A cross-border deployment (overseas ARM server reaching a domestic cloud
// drive) needs longer timeouts than a LAN NAS: 15s is often not enough for a
// cold Quark/115 API call from another continent.
const UPSTREAM_TIMEOUTS = {
  // Cache HIT: the request only talks to the CDN. Keep this short so a
  // blackholed cross-border connection is detected fast and retried.
  stream: Number(process.env.STRM_STREAM_TIMEOUT_MS) || 15000,
  // Cache MISS: resolving a path on a cloud drive is not a single API call.
  // OpenList has to LIST the parent directory to find the file's id, and a
  // 1500-track audiobook folder means 15+ paginated calls to Quark
  // (`method=list&page_index=14&page_size=100` in the 2026-12-03 log). 45s lets
  // that walk finish; cutting it at 12s aborts the walk mid-way, OpenList
  // answers 500 ("context canceled"), and every retry restarts the walk.
  resolve: Number(process.env.STRM_RESOLVE_TIMEOUT_MS) || 45000,
  probe: Number(process.env.STRM_PROBE_TIMEOUT_MS) || 10000,
  // A warm runs the *same* resolution walk as a play request, so it must be
  // allowed at least as long. With a hard-coded 30s the warm was cut off before
  // the walk finished on a big folder and logged
  // "Warm failed: timeout of 30000ms exceeded" every time (2026-12-03 log),
  // leaving the next track cold right when playback needed it.
  warm: Number(process.env.STRM_WARM_TIMEOUT_MS) || 0
}
UPSTREAM_TIMEOUTS.warm = UPSTREAM_TIMEOUTS.warm || UPSTREAM_TIMEOUTS.resolve + 10000
// Extra attempts for transient upstream failures (5xx / connection resets).
const STREAM_RETRY_COUNT = Number(process.env.STRM_STREAM_RETRY ?? 1)
// Optional early-abort guard: stop retrying once a single attempt has burned
// more than this. Default 0 = disabled, because the per-attempt timeout already
// bounds each attempt and a hard-coded threshold silently disables retries on
// the slow (cache-miss) path: with STRM_RESOLVE_TIMEOUT_MS=45000 a timed-out
// resolution always exceeded the old 20s default, so the retry never happened
// (2026-12-02 03:31: 52s wait, then 504).
const RETRY_FAST_FAIL_MS = Number(process.env.STRM_RETRY_FAST_FAIL_MS) || 0

// Hedged requests: after this long without response headers, open a second
// connection in parallel and take the first answer (see requestWithHedge).
// 0 disables hedging.
const HEDGE_MS = process.env.STRM_HEDGE_MS === '0' ? 0 : Number(process.env.STRM_HEDGE_MS) || 2500
// Same idea for the resolve path (STRM -> OpenList -> CDN), but with a longer
// delay: a legitimate cold resolve takes ~15s, and doubling every resolution
// would hammer OpenList/Quark. 0 disables resolve hedging.
// Hedging is OFF by default on the resolve path: a resolve makes OpenList walk
// the cloud directory listing (15+ paginated Quark calls for a 1500-track
// folder), so a second parallel resolve doubles that walk and is exactly what
// drives Quark into rate limiting (2026-12-03 21:54 outage). Opt in with
// STRM_RESOLVE_HEDGE_MS=<ms> only if your cloud drive lists quickly.
const RESOLVE_HEDGE_MS = Number(process.env.STRM_RESOLVE_HEDGE_MS) || 0

/**
 * Optional egress proxy for upstream requests.
 *   STRM_UPSTREAM_PROXY=http://user:pass@proxy:7890
 *   STRM_UPSTREAM_PROXY=direct   → ignore HTTP_PROXY/HTTPS_PROXY from the environment
 * Unset → axios keeps its default behaviour (honours HTTP_PROXY/HTTPS_PROXY/NO_PROXY).
 */
const UPSTREAM_PROXY_CONFIG = (() => {
  const raw = (process.env.STRM_UPSTREAM_PROXY || '').trim()
  if (!raw) return {}
  if (['direct', 'off', 'none', 'false'].includes(raw.toLowerCase())) return { proxy: false }
  try {
    const parsed = new URL(raw)
    const config = {
      proxy: {
        protocol: parsed.protocol.replace(':', ''),
        host: parsed.hostname,
        port: Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80)
      }
    }
    if (parsed.username) {
      config.proxy.auth = { username: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password) }
    }
    return config
  } catch (error) {
    Logger.warn('[STRM-PLAY] Ignoring invalid STRM_UPSTREAM_PROXY')
    return {}
  }
})()

// --- Remote signed-URL cache -------------------------------------------------
// Bounded LRU: a large library can reference thousands of STRM targets and the
// cache used to grow without limit. Entries are evicted oldest-first once the
// configured cap is exceeded.
const REMOTE_URL_CACHE_MAX = Number(process.env.STRM_URL_CACHE_MAX) || 500
const remoteUrlCache = new Map()

// Refresh a cached signed URL this long before it expires, in the background, so
// the next play never pays the resolution cost.
const REFRESH_AHEAD_MS = Number(process.env.STRM_URL_REFRESH_AHEAD_MS ?? 60_000)
const refreshTimers = new Map()

// URLs currently being pre-warmed (dedupes concurrent warms).
const warmingUrls = new Set()

// URLs that already got their one background warm retry (see warmRemoteUrl).
const warmRetried = new Set()

// A failed warm leaves the *next* track cold, so its resolve then happens during
// playback (a full directory walk in the critical path). Retry once in the
// background after this delay; 0 disables the retry.
const WARM_RETRY_DELAY_MS = Number(process.env.STRM_WARM_RETRY_MS ?? 8000) || 0

// Cancellation handles for in-flight warms, so a real playback request can kill
// a speculative warm that is competing for the same upstream connection.
// (axios 0.27 has no AbortSignal support, so CancelToken is used.)
const warmInflight = new Map()

// Per-URL serialization of cold upstream resolutions (STRM -> OpenList -> CDN).
// Without this, N clients hitting a cold track at the same time each run the
// whole redirect chain, which is what makes OpenList/Quark rate-limit us.
const coldResolveTails = new Map()

// Global limiter for background pre-warms so multi-user playback cannot flood
// the cloud API with speculative requests.
const warmLimiter = createConcurrencyLimiter(Number(process.env.STRM_PRELOAD_CONCURRENCY) || 2)

// Global limiter for cold resolutions. One resolve is not one HTTP call: OpenList
// walks the cloud directory page by page to find the file id (the 2026-12-03 log
// shows method=list with page_index up to 19, i.e. 15+ Quark calls for a
// 1500-track folder). N concurrent resolves therefore mean N concurrent walks,
// which is exactly what pushed Quark into rate limiting. Two slots keep
// "current + next track" parallel while stopping a burst of seeks from launching
// ten walks at once.
const resolveLimiter = createConcurrencyLimiter(Math.max(1, Number(process.env.STRM_RESOLVE_CONCURRENCY) || 2))

/**
 * Minimal promise concurrency limiter.
 *
 * @param {number} limit
 * @returns {(fn: () => Promise<any>) => Promise<any>}
 */
function createConcurrencyLimiter(limit) {
  const max = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 1
  let active = 0
  /** @type {{fn: Function, resolve: Function, reject: Function}[]} */
  const queue = []

  const runNext = () => {
    if (active >= max || !queue.length) return
    active++
    const { fn, resolve, reject } = queue.shift()
    Promise.resolve()
      .then(fn)
      .then(resolve, reject)
      .finally(() => {
        active--
        runNext()
      })
  }

  return function run(fn) {
    return new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject })
      runNext()
    })
  }
}

/**
 * Run `fn` exclusively for the given key, queuing concurrent callers.
 * Callers that arrive while a resolution is in flight wait for it, then re-read
 * the cache inside `fn` (see `resolveRemote`) so only one upstream call is made.
 *
 * @template T
 * @param {string} key
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
function runExclusive(key, fn) {
  const previous = coldResolveTails.get(key) || Promise.resolve()
  let release
  const current = new Promise((resolve) => (release = resolve))
  const tail = previous.then(() => current)
  coldResolveTails.set(key, tail)

  return previous
    .catch(() => {})
    .then(() => fn())
    .finally(() => {
      release()
      if (coldResolveTails.get(key) === tail) coldResolveTails.delete(key)
    })
}

function getCachedRemoteUrl(remoteUrl) {
  loadPersistedCache()
  const cached = remoteUrlCache.get(remoteUrl)
  if (!cached || cached.expiresAt <= Date.now()) {
    remoteUrlCache.delete(remoteUrl)
    return null
  }
  // Touch: move to the tail so the LRU keeps hot entries.
  remoteUrlCache.delete(remoteUrl)
  remoteUrlCache.set(remoteUrl, cached)
  return cached.url
}

// --- Optional on-disk cache ---------------------------------------------------
// After a container restart (Watchtower image updates restart ABS regularly)
// every signed URL is cold again. Persisting the cache removes that cold start.
// Off by default: the file holds signed URLs, so treat it as a secret.
const PERSIST_URL_CACHE = process.env.STRM_PERSIST_URL_CACHE === '1'
const PERSIST_DEBOUNCE_MS = 5000
let persistLoaded = false
let persistWriteTimer = null

function getPersistPath() {
  const metadataPath = global.MetadataPath
  if (!metadataPath) return null
  return Path.join(metadataPath, 'strm-url-cache.json')
}

/**
 * Restore the signed-URL cache from disk (once per process, opt-in).
 */
function loadPersistedCache() {
  if (!PERSIST_URL_CACHE || persistLoaded) return
  persistLoaded = true
  const filePath = getPersistPath()
  if (!filePath) return
  try {
    if (!fs.existsSync(filePath)) return
    const entries = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (!Array.isArray(entries)) return
    const now = Date.now()
    let restored = 0
    for (const entry of entries) {
      if (!entry?.key || !entry?.url || !Number.isFinite(entry.expiresAt) || entry.expiresAt <= now) continue
      remoteUrlCache.set(entry.key, { url: entry.url, expiresAt: entry.expiresAt })
      restored++
    }
    while (remoteUrlCache.size > REMOTE_URL_CACHE_MAX) {
      const oldestKey = remoteUrlCache.keys().next().value
      if (oldestKey === undefined) break
      remoteUrlCache.delete(oldestKey)
    }
    if (restored) Logger.info(`[STRM-PRELOAD] Restored ${restored} signed URL(s) from disk cache`)
  } catch (error) {
    Logger.debug(`[STRM-PRELOAD] Unable to read URL cache from disk: ${error.message || error}`)
  }
}

function schedulePersist() {
  if (!PERSIST_URL_CACHE || persistWriteTimer) return
  persistWriteTimer = setTimeout(() => {
    persistWriteTimer = null
    persistCacheNow()
  }, PERSIST_DEBOUNCE_MS)
  if (typeof persistWriteTimer.unref === 'function') persistWriteTimer.unref()
}

/**
 * Write the still-valid cache entries to disk (0600). Never throws.
 */
function persistCacheNow() {
  if (!PERSIST_URL_CACHE) return
  const filePath = getPersistPath()
  if (!filePath) return
  try {
    const now = Date.now()
    const entries = []
    for (const [key, value] of remoteUrlCache) {
      if (value.expiresAt > now) entries.push({ key, url: value.url, expiresAt: value.expiresAt })
    }
    fs.writeFileSync(filePath, JSON.stringify(entries), { mode: 0o600 })
  } catch (error) {
    Logger.debug(`[STRM-PRELOAD] Unable to persist URL cache: ${error.message || error}`)
  }
}

function cacheRemoteUrl(remoteUrl, resolvedUrl) {
  if (!resolvedUrl || resolvedUrl === remoteUrl) return

  // Signed URLs expose expiry as `t` (115-style) or `Expires`/`expires` (Quark/OSS-style, Unix time).
  // Never retain a URL beyond its own expiry; otherwise keep it briefly.
  let expiresAt
  try {
    const parsed = new URL(resolvedUrl)
    const tParam = Number(parsed.searchParams.get('t'))
    const expiresParam = Number(parsed.searchParams.get('Expires') ?? parsed.searchParams.get('expires'))
    const signedExpiry = Number.isFinite(tParam) && tParam > 0 ? tParam : Number.isFinite(expiresParam) && expiresParam > 0 ? expiresParam : NaN
    expiresAt = Number.isFinite(signedExpiry) ? signedExpiry * 1000 - 30_000 : Date.now() + 5 * 60_000
  } catch (error) {
    // Malformed resolved URL: nothing safe to cache.
    return
  }
  if (expiresAt <= Date.now()) return

  remoteUrlCache.delete(remoteUrl)
  remoteUrlCache.set(remoteUrl, { url: resolvedUrl, expiresAt })
  while (remoteUrlCache.size > REMOTE_URL_CACHE_MAX) {
    const oldestKey = remoteUrlCache.keys().next().value
    if (oldestKey === undefined) break
    remoteUrlCache.delete(oldestKey)
    clearRefreshTimer(oldestKey)
  }
  scheduleRefresh(remoteUrl)
  schedulePersist()
}

/**
 * Cancel a pending refresh-ahead timer (no-op when there is none).
 *
 * @param {string} remoteUrl
 */
function clearRefreshTimer(remoteUrl) {
  const timer = refreshTimers.get(remoteUrl)
  if (!timer) return
  clearTimeout(timer)
  refreshTimers.delete(remoteUrl)
}

/**
 * Schedule a background refresh of a cached signed URL shortly before it
 * expires, so playback never waits for the STRM -> OpenList -> CDN chain again.
 * Disabled with STRM_URL_REFRESH_AHEAD=0.
 *
 * @param {string} remoteUrl
 */
function scheduleRefresh(remoteUrl) {
  if (process.env.STRM_URL_REFRESH_AHEAD === '0') return
  const cached = remoteUrlCache.get(remoteUrl)
  if (!cached) return

  clearRefreshTimer(remoteUrl)
  const delay = cached.expiresAt - Date.now() - REFRESH_AHEAD_MS
  // Too close to expiry: the next request will re-resolve anyway.
  if (delay <= 0) return

  const timer = setTimeout(() => {
    refreshTimers.delete(remoteUrl)
    refreshSignedUrl(remoteUrl).catch((error) => {
      Logger.debug(`[STRM-PRELOAD] Refresh-ahead failed: ${error.message || error}`)
    })
  }, delay)
  if (typeof timer.unref === 'function') timer.unref()
  refreshTimers.set(remoteUrl, timer)
}

/**
 * Re-run the redirect chain for a cached URL and replace the cached entry.
 * Uses a 1-byte range request, so it costs one round trip and no bandwidth.
 *
 * @param {string} remoteUrl
 */
async function refreshSignedUrl(remoteUrl) {
  if (!URL.canParse(remoteUrl) || warmingUrls.has(remoteUrl) || activeUrlRequests.has(remoteUrl)) return
  if (isBreakerOpen(Date.now(), new URL(remoteUrl).origin)) return
  warmingUrls.add(remoteUrl)
  let remoteRes = null
  try {
    remoteRes = await axios({
      method: 'get',
      url: remoteUrl,
      responseType: 'stream',
      maxRedirects: 10,
      timeout: UPSTREAM_TIMEOUTS.warm,
      headers: {
        'User-Agent': 'Mozilla/5.0 Audiobookshelf STRM Refresh',
        'Accept-Encoding': 'identity',
        Range: 'bytes=0-1'
      },
      validateStatus: (status) => status >= 200 && status < 400,
      ...AGENT_CONFIG, ...UPSTREAM_PROXY_CONFIG
    })
    const resolvedUrl = extractResolvedUrl(remoteRes)
    if (resolvedUrl) {
      cacheRemoteUrl(remoteUrl, resolvedUrl)
      Logger.info('[STRM-PRELOAD] Refreshed signed URL ahead of expiry (query redacted)')
    }
  } finally {
    warmingUrls.delete(remoteUrl)
    try {
      remoteRes?.data?.destroy()
    } catch (error) {}
  }
}

/**
 * Strip query strings from a URL for logging (signed params are credentials).
 *
 * @param {string} url
 * @returns {string}
 */
function redactUrl(url) {
  if (!url) return ''
  try {
    const parsed = new URL(url)
    if (parsed.search) parsed.search = '?redacted'
    return parsed.toString()
  } catch (error) {
    return String(url).replace(/\?.*$/, '?redacted')
  }
}

/**
 * Describe a path/URL for logs. Local paths are reduced to their basename unless
 * STRM_LOG_FULL_PATH=1 is set; remote URLs always have their query redacted.
 *
 * @param {string} value
 * @returns {string}
 */
function describePath(value) {
  if (!value) return ''
  if (isUrl(value)) {
    if (process.env.STRM_LOG_FULL_REDIRECT_URL === '1') return value
    return redactUrl(value)
  }
  if (process.env.STRM_LOG_FULL_PATH === '1') return value
  return Path.basename(value)
}

/**
 * Pick the audio file that contains `currentTime`, using the cumulative
 * durations of the tracklist. Used to prewarm the track a user will actually
 * resume, instead of blindly warming the first file.
 *
 * @param {Array<{index:number, duration:number, exclude?:boolean}>} audioFiles
 * @param {number} currentTime seconds
 * @returns {number} index into the sorted, non-excluded array (-1 when empty)
 */
function pickResumeFileIndex(audioFiles, currentTime) {
  const files = (Array.isArray(audioFiles) ? audioFiles : [])
    .filter((audioFile) => audioFile && !audioFile.exclude)
    .sort((a, b) => Number(a.index) - Number(b.index))
  if (!files.length) return -1

  const position = Number(currentTime)
  if (!Number.isFinite(position) || position <= 0) return 0

  let offset = 0
  for (let i = 0; i < files.length; i++) {
    const duration = Number(files[i].duration)
    const known = Number.isFinite(duration) && duration > 0
    if (known && position < offset + duration) return i
    if (known) offset += duration
  }
  // Position past everything we know about: the last file is the best guess.
  return offset > 0 ? files.length - 1 : 0
}
module.exports.pickResumeFileIndex = pickResumeFileIndex

/**
 * Detect a player stuck in a retry loop: the same session + track requested
 * repeatedly within a few seconds with the **same Range**.
 *
 * Counting requests alone produces false positives — a healthy player issues
 * several *different* range requests for one track (head probe, full range, then
 * seeks), which is exactly what the 2026-12-01 log showed on a track that played
 * fine. Repeating the identical Range 3+ times is the real signature of a failed
 * play (the player retries the same offset).
 *
 * @param {string} sessionId
 * @param {number} trackIndex
 * @param {string} [rangeHeader]
 * @param {number} [now]
 * @returns {{ count: number, restarts: number, repeatedRange: number, warn: boolean }}
 */
const RECENT_TRACK_WINDOW_MS = 10000
const RECENT_TRACK_LIMIT = 500
const REPEATED_RANGE_THRESHOLD = 3
const recentTrackRequests = new Map()

function noteTrackRequest(sessionId, trackIndex, rangeHeader, now = Date.now()) {
  const key = `${sessionId}:${trackIndex}`
  const range = rangeHeader || 'none'
  if (recentTrackRequests.size > RECENT_TRACK_LIMIT) recentTrackRequests.clear()

  let entry = recentTrackRequests.get(key)
  if (!entry || now - entry.windowStart > RECENT_TRACK_WINDOW_MS) {
    entry = { count: 0, ranges: {}, windowStart: now }
    recentTrackRequests.set(key, entry)
  }

  entry.count++
  entry.ranges[range] = (entry.ranges[range] || 0) + 1
  const repeatedRange = Math.max(...Object.values(entry.ranges))

  return {
    count: entry.count,
    restarts: entry.ranges['bytes=0-'] || 0,
    repeatedRange,
    warn: repeatedRange >= REPEATED_RANGE_THRESHOLD
  }
}
module.exports.noteTrackRequest = noteTrackRequest

/**
 * Render a Range header for logs. `bytes=0-` means the player restarted from the
 * beginning (a retry loop); `bytes=123-` means it seeked. Without the value the
 * log cannot tell those apart.
 *
 * @param {string} [range]
 * @returns {string}
 */
function describeRange(range) {
  if (!range) return 'none'
  return String(range).slice(0, 40)
}
module.exports.describeRange = describeRange

// Cached parse of STRM_DIRECT_URL_MAP. getCloudDirectUrl is called for every
// audio file during direct-play checks, so re-parsing the env var each time is
// pure overhead on large libraries.
let directUrlMapCache = { raw: null, map: [] }

/**
 * Parse STRM_DIRECT_URL_MAP env var.
 * Format: /local/path=http://host:port/url[,/other=http://...]
 * Example: /CloudNAS=http://192.168.1.100:19798/dav
 *
 * @returns {{ localPrefix: string, urlPrefix: string }[]}
 */
function parseDirectUrlMap() {
  const raw = process.env.STRM_DIRECT_URL_MAP || ''
  if (directUrlMapCache.raw === raw) return directUrlMapCache.map

  const map = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const sep = entry.indexOf('=')
      if (sep < 1) return null
      return {
        localPrefix: filePathToPOSIX(entry.slice(0, sep).trim()),
        urlPrefix: entry.slice(sep + 1).trim().replace(/\/+$/, '')
      }
    })
    .filter(Boolean)

  directUrlMapCache = { raw, map }
  return map
}

/**
 * If the given local file path is under a configured cloud mount prefix,
 * return the corresponding direct HTTP URL. Otherwise return null.
 *
 * Set env var STRM_DIRECT_URL_MAP to enable, e.g.:
 *   STRM_DIRECT_URL_MAP=/CloudNAS=http://192.168.1.100:19798/dav
 *
 * @param {string} filePath
 * @returns {string|null}
 */
function getCloudDirectUrl(filePath) {
  if (!filePath) return null
  const posixPath = filePathToPOSIX(filePath)
  for (const { localPrefix, urlPrefix } of parseDirectUrlMap()) {
    if (posixPath === localPrefix || posixPath.startsWith(localPrefix + '/')) {
      const relative = posixPath.slice(localPrefix.length)
      return urlPrefix + relative
    }
  }
  return null
}
module.exports.getCloudDirectUrl = getCloudDirectUrl

/**
 * Check whether a local path falls under any configured cloud mount prefix.
 * Used to force direct-play for cloud files regardless of MIME type.
 *
 * @param {string} filePath
 * @returns {boolean}
 */
function isCloudMountPath(filePath) {
  return getCloudDirectUrl(filePath) !== null
}
module.exports.isCloudMountPath = isCloudMountPath

function isStrmPath(path) {
  return Path.extname(path || '').toLowerCase() === '.strm'
}
module.exports.isStrmPath = isStrmPath

function isUrl(input) {
  return /^https?:\/\//i.test(input)
}
module.exports.isUrl = isUrl

function parseEnvList(value, fallback = []) {
  if (value === undefined) return fallback
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

function normalizePathPrefix(prefix) {
  return prefix.replace(/\\/g, '/').replace(/\/+$/, '')
}

function pathStartsWithPrefix(path, prefix) {
  const normalizedPath = normalizePathPrefix(path || '')
  const normalizedPrefix = normalizePathPrefix(prefix || '')
  return !!normalizedPrefix && (normalizedPath === normalizedPrefix || normalizedPath.startsWith(`${normalizedPrefix}/`))
}

function isProbeSkippedPath(path) {
  const prefixes = parseEnvList(process.env.STRM_SCAN_SKIP_PROBE_PATHS, DEFAULT_PROBE_SKIP_PREFIXES)
  return prefixes.some((prefix) => pathStartsWithPrefix(path, prefix))
}
module.exports.isProbeSkippedPath = isProbeSkippedPath

/**
 * Hardening: a STRM file is user-supplied content, so an absolute target inside
 * it could point at any file readable by the ABS process. When
 * STRM_ALLOWED_LOCAL_ROOTS is configured (comma separated), local targets must
 * resolve inside one of those roots. Empty (default) keeps the old behaviour.
 *
 * @param {string} absolutePath
 * @returns {boolean}
 */
function isAllowedLocalTarget(absolutePath) {
  const roots = parseEnvList(process.env.STRM_ALLOWED_LOCAL_ROOTS, [])
    .map((root) => normalizePathPrefix(filePathToPOSIX(root)))
    .filter(Boolean)
  if (!roots.length) return true
  const normalized = normalizePathPrefix(filePathToPOSIX(absolutePath || ''))
  return roots.some((root) => normalized === root || normalized.startsWith(`${root}/`))
}
module.exports.isAllowedLocalTarget = isAllowedLocalTarget

function parseContentLength(headers = {}) {
  const contentLength = headers['content-length']
  if (contentLength === undefined || contentLength === null) return null

  const parsed = Number(contentLength)
  if (!Number.isFinite(parsed) || parsed < 0) return null
  return parsed
}

function parseRemoteFileSize(headers = {}) {
  const contentRange = headers['content-range']
  if (contentRange) {
    const match = String(contentRange).match(/\/(\d+)\s*$/)
    if (match) {
      const totalSize = Number(match[1])
      if (Number.isFinite(totalSize) && totalSize >= 0) return totalSize
    }
  }
  return parseContentLength(headers)
}
module.exports.parseRemoteFileSize = parseRemoteFileSize

function getFirstStrmTargetLine(contents) {
  return contents
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line && !STRM_COMMENT_PREFIXES.some((prefix) => line.startsWith(prefix)))
}
module.exports.getFirstStrmTargetLine = getFirstStrmTargetLine

async function readStrmTarget(strmPath) {
  const contents = await fs.readFile(strmPath, 'utf8')
  const target = getFirstStrmTargetLine(contents)
  if (!target) {
    throw new Error('STRM file does not contain a media target')
  }

  if (isUrl(target)) {
    return target
  }

  const resolved = filePathToPOSIX(Path.isAbsolute(target) ? Path.normalize(target) : Path.resolve(Path.dirname(strmPath), target))
  if (!isAllowedLocalTarget(resolved)) {
    throw new Error(`STRM local target is outside STRM_ALLOWED_LOCAL_ROOTS: ${resolved}`)
  }
  return resolved
}
module.exports.readStrmTarget = readStrmTarget

async function resolveRemoteTarget(filePath) {
  const target = isStrmPath(filePath) && !isUrl(filePath) ? await readStrmTarget(filePath) : filePath
  return isUrl(target) ? target : getCloudDirectUrl(target)
}
module.exports.resolveRemoteTarget = resolveRemoteTarget

const sizeLimiter = createConcurrencyLimiter(Number(process.env.STRM_SCAN_SIZE_CONCURRENCY) || 4)
function getStrmTargetSize(target) {
  const remote = isUrl(target) ? target : getCloudDirectUrl(target)
  if (remote) return sizeLimiter(() => readTargetSize(remote))
  return readTargetSize(target)
}

async function readTargetSize(strmTarget) {
  if (isUrl(strmTarget)) {
    try {
      const response = await axios({
        method: 'head',
        url: strmTarget,
        maxRedirects: 5,
        timeout: UPSTREAM_TIMEOUTS.probe,
        headers: {
          'User-Agent': 'Mozilla/5.0 Audiobookshelf STRM Scanner'
        },
        validateStatus: (status) => status >= 200 && status < 400,
        ...AGENT_CONFIG, ...UPSTREAM_PROXY_CONFIG
      })

      const contentLength = parseRemoteFileSize(response.headers)
      if (contentLength !== null) return contentLength
    } catch (error) {}

    try {
      const response = await axios({
        method: 'get',
        url: strmTarget,
        maxRedirects: 5,
        timeout: UPSTREAM_TIMEOUTS.probe,
        responseType: 'stream',
        headers: {
          Range: 'bytes=0-0',
          'User-Agent': 'Mozilla/5.0 Audiobookshelf STRM Scanner'
        },
        validateStatus: (status) => status >= 200 && status < 400,
        ...AGENT_CONFIG, ...UPSTREAM_PROXY_CONFIG
      })

      const contentLength = parseRemoteFileSize(response.headers)
      response.data.destroy()
      if (contentLength !== null) return contentLength
    } catch (error) {}

    return null
  }

  try {
    const stats = await fs.stat(strmTarget)
    if (!Number.isFinite(stats.size) || stats.size < 0) return null
    return stats.size
  } catch (error) {
    return null
  }
}
module.exports.getStrmTargetSize = getStrmTargetSize

/**
 * Map an axios failure onto an HTTP status for the client.
 * Upstream status wins; timeouts become 504 so players can distinguish a slow
 * cloud from a broken link.
 *
 * @param {any} error
 * @returns {number}
 */
function mapErrorStatus(error) {
  const upstreamStatus = error?.response?.status
  if (upstreamStatus) return upstreamStatus
  const code = error?.code
  if (code === 'ECONNABORTED' || code === 'ETIMEDOUT' || code === 'ERR_CANCELED') return 504
  return 502
}
module.exports.mapErrorStatus = mapErrorStatus

function extractResolvedUrl(remoteRes) {
  return remoteRes?.request?.res?.responseUrl || remoteRes?.request?._redirectable?._currentUrl || null
}

/**
 * Is this failure worth one more attempt?
 * Cross-border links routinely drop a connection or answer 502/503 once and then
 * work; auth and 404 style failures are permanent and must not be retried.
 *
 * @param {any} error
 * @returns {boolean}
 */
function isTransientUpstreamError(error) {
  const status = error?.response?.status
  if (status) return status >= 500 || status === 408 || status === 429
  const transientCodes = ['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'EAI_AGAIN', 'ECONNREFUSED', 'EPIPE', 'ERR_SOCKET_CLOSED']
  return transientCodes.includes(error?.code)
}
module.exports.isTransientUpstreamError = isTransientUpstreamError

// --- Upstream circuit breaker ------------------------------------------------
// A sustained burst of HTTP 5xx means the upstream itself is failing, not the
// network: retrying every request 3x with a 12-20s timeout turns a ten minute
// outage into 36-60s hangs per track (2026-12-03 21:54 log: every uncached track
// returned 500 after 36-68s). After STRM_BREAKER_THRESHOLD consecutive 5xx
// answers the breaker opens and requests fail fast with 503 for
// STRM_BREAKER_COOLDOWN_MS; after that one request probes upstream again.
// STRM_BREAKER_THRESHOLD=0 disables it.
const BREAKER_THRESHOLD = process.env.STRM_BREAKER_THRESHOLD === '0' ? 0 : Number(process.env.STRM_BREAKER_THRESHOLD) || 3
const BREAKER_COOLDOWN_MS = Number(process.env.STRM_BREAKER_COOLDOWN_MS) || 30000
// Independent sources must recover independently. Only failing origins need state.
const breakers = new Map()

function isBreakerOpen(now = Date.now(), origin) {
  if (!origin) return [...breakers.keys()].some((key) => isBreakerOpen(now, key))
  const state = breakers.get(origin)
  return !!state && (state.probing || state.openedUntil > now)
}

function acquireUpstream(origin) {
  if (isBreakerOpen(Date.now(), origin)) return false
  const state = breakers.get(origin)
  if (state?.openedUntil) state.probing = true
  return true
}

function noteUpstreamFailure(status, now = Date.now(), origin = 'default') {
  if (!BREAKER_THRESHOLD) return
  const state = breakers.get(origin) || { failures: 0, openedUntil: 0, probing: false }
  if (state.openedUntil && !state.probing) return
  if (!status || status < 500) {
    if (status || !state.probing) {
      breakers.delete(origin)
      return
    }
  }
  if (state.probing || ++state.failures >= BREAKER_THRESHOLD) {
    state.openedUntil = now + BREAKER_COOLDOWN_MS
    state.probing = false
    Logger.warn('[STRM-PLAY] Circuit breaker opened for ' + origin)
  }
  if (!breakers.has(origin) && breakers.size >= 500) breakers.delete(breakers.keys().next().value)
  breakers.set(origin, state)
}

function noteUpstreamSuccess(origin = 'default') {
  breakers.delete(origin)
}

module.exports.isBreakerOpen = isBreakerOpen
module.exports.noteUpstreamFailure = noteUpstreamFailure
module.exports.noteUpstreamSuccess = noteUpstreamSuccess

const AUDIO_MIME_BY_EXT = {
  m4a: 'audio/mp4',
  m4b: 'audio/mp4',
  mp4: 'audio/mp4',
  mp3: 'audio/mpeg',
  mpeg: 'audio/mpeg',
  mpg: 'audio/mpeg',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/opus',
  flac: 'audio/flac',
  wav: 'audio/wav',
  aac: 'audio/aac',
  mka: 'audio/x-matroska',
  webm: 'audio/webm',
  webma: 'audio/webm',
  wma: 'audio/x-ms-wma',
  aiff: 'audio/x-aiff',
  aif: 'audio/x-aiff',
  caf: 'audio/x-caf',
  awb: 'audio/amr-wb'
}

/**
 * MIME type for a URL, based on its extension. Used both for upstream overrides
 * and for serving from the disk cache.
 *
 * @param {string} url
 * @returns {string|null}
 */
function mimeForUrl(url) {
  const match = /\.([a-z0-9]+)(?:[?#]|$)/i.exec(String(url || ''))
  return match ? AUDIO_MIME_BY_EXT[match[1].toLowerCase()] || null : null
}

// --- Optional on-disk track cache -------------------------------------------
// A player issues 4-6 overlapping range requests per track (probe, whole file,
// 32K-aligned continuation, seeks). On a slow link every one of them costs 4-9s
// of cross-border latency (2026-12-02 21:11 log), and they all read the same
// bytes. Caching a completed track on disk turns that into one upstream fetch
// per track; seeks and replays are then instant and provider-agnostic.
//
// Only a *complete* file is cached: a 200 response, or a 206 that starts at 0
// and ends at total-1. Anything else is streamed through untouched.
const DISK_CACHE_ENABLED = process.env.STRM_DISK_CACHE !== '0'
// 512MB holds ~85 tracks of a 6MB audiobook — far more than the player needs
// (current track + next), while keeping the metadata volume small.
const DISK_CACHE_MAX_BYTES = (Number(process.env.STRM_DISK_CACHE_MB) || 512) * 1024 * 1024
const DISK_CACHE_MAX_FILE_BYTES = (Number(process.env.STRM_DISK_CACHE_MAX_FILE_MB) || 64) * 1024 * 1024
// Entries older than this are treated as a miss and deleted, so a file that was
// replaced on the cloud (same name, new content) cannot be served stale bytes.
// 0 disables the age check (LRU by size only).
const DISK_CACHE_TTL_MS = (Number(process.env.STRM_DISK_CACHE_TTL_HOURS ?? 168) || 0) * 60 * 60 * 1000
// The player closes the socket as soon as it has buffered enough, so a cache
// write rarely reaches 100% on its own. Once at least this share of the file has
// arrived, the remainder is fetched in the background (one at a time) so seeks
// and replays are local afterwards. Below it the partial file is discarded.
//
// A whole-file request is a statement of intent ("play this track"), so the bar
// is low: 30% was too high and left popular tracks permanently uncached because
// the player aborted the tee after the first megabyte (2026-12-04 16:02 log).
const CACHE_COMPLETE_MIN_RATIO = Number(process.env.STRM_DISK_CACHE_MIN_RATIO ?? 0.05) || 0
const cacheCompleteLimiter = createConcurrencyLimiter(1)
const diskCacheState = { dir: null }

// Cache writes currently in flight: url -> { tmpPath, size, written }.
// While a track is being written to disk, the player's range requests can be
// served from the bytes already on disk instead of opening a *second* upstream
// connection for the same data (2026-12-04 15:41: the cache write and a 5MB
// range request competed for the same lossy link and the range request 504'd).
const cacheWrites = new Map()
// Play requests currently being served per URL. Cloud drives throttle (or stall)
// two concurrent downloads of the same file, so a cache write must never run
// beside a player request for the same track (2026-12-04 16:19: the tee and the
// player's range request stalled each other for 58s with zero bytes moved).
const activeUrlRequests = new Map()
// Only serve from a half-written file when it can satisfy at least this many
// bytes, otherwise the player would spin on tiny truncated ranges.
const PARTIAL_CACHE_MIN_BYTES = (Number(process.env.STRM_PARTIAL_CACHE_MIN_KB) || 256) * 1024

function getDiskCacheDir() {
  if (diskCacheState.dir) return diskCacheState.dir
  const metadataPath = global.MetadataPath
  if (!metadataPath) return null
  diskCacheState.dir = Path.join(metadataPath, 'strm-cache')
  return diskCacheState.dir
}

function getCacheKey(remoteUrl) {
  return crypto.createHash('sha1').update(String(remoteUrl)).digest('hex').slice(0, 32)
}

/**
 * @param {string} remoteUrl
 * @returns {{ path: string, size: number }|null}
 */
function getCachedTrack(remoteUrl) {
  if (!DISK_CACHE_ENABLED) return null
  const dir = getDiskCacheDir()
  if (!dir) return null
  const base = Path.join(dir, getCacheKey(remoteUrl))
  try {
    if (!fs.existsSync(base + '.bin') || !fs.existsSync(base + '.json')) return null
    const meta = JSON.parse(fs.readFileSync(base + '.json', 'utf8'))
    const stat = fs.statSync(base + '.bin')
    if (!meta || !Number.isFinite(meta.size) || stat.size !== meta.size) return null

    // Age check: a track cached longer ago than the TTL is a miss. This heals
    // the case where the cloud file was replaced under the same name.
    if (DISK_CACHE_TTL_MS > 0) {
      const cachedAt = Number(meta.cachedAt)
      if (!Number.isFinite(cachedAt) || Date.now() - cachedAt > DISK_CACHE_TTL_MS) {
        try {
          fs.unlinkSync(base + '.bin')
          fs.unlinkSync(base + '.json')
        } catch (error) {}
        return null
      }
    }

    // Touch so the LRU keeps tracks that are actually being played.
    try {
      fs.utimesSync(base + '.bin', new Date(), new Date())
    } catch (error) {}
    return { path: base + '.bin', size: stat.size }
  } catch (error) {
    return null
  }
}

// Open before returning the headers. A concurrent rename or eviction can then
// neither change the selected bytes nor leave an unhandled read error.
function sendCachedBytes(path, res, start, end) {
  let fd
  try {
    fd = fs.openSync(path, 'r')
  } catch (error) {
    res.removeHeader('Content-Range')
    res.removeHeader('Content-Length')
    res.removeHeader('Accept-Ranges')
    res.removeHeader('Content-Type')
    return false
  }
  const stream = fs.createReadStream(path, { fd, start, end })
  stream.on('error', (error) => res.destroy(error))
  res.once('close', () => stream.destroy())
  stream.pipe(res)
  return true
}

/**
 * Serve a cached track honouring Range requests.
 *
 * @returns {boolean} false when the request cannot be served from the cache
 */
function serveCachedTrack(req, res, entry, remoteUrl) {
  const mime = mimeForUrl(remoteUrl)
  res.setHeader('Accept-Ranges', 'bytes')
  if (mime) res.setHeader('Content-Type', mime)

  const range = req.headers.range
  if (!range) {
    res.status(200)
    res.setHeader('Content-Length', entry.size)
    return sendCachedBytes(entry.path, res, 0, entry.size - 1)
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim())
  if (!match) return false
  let start = match[1] === '' ? null : Number(match[1])
  let end = match[2] === '' ? null : Number(match[2])
  if (start === null && end === null) return false
  if (start === null) {
    // suffix range: bytes=-N means the last N bytes
    start = Math.max(0, entry.size - end)
    end = entry.size - 1
  }
  if (end === null || end >= entry.size) end = entry.size - 1
  if (!Number.isFinite(start) || start > end || start >= entry.size) {
    res.status(416)
    res.setHeader('Content-Range', `bytes */${entry.size}`)
    res.end()
    return true
  }

  res.status(206)
  res.setHeader('Content-Range', `bytes ${start}-${end}/${entry.size}`)
  res.setHeader('Content-Length', end - start + 1)
  return sendCachedBytes(entry.path, res, start, end)
}

/**
 * Serve a range from a cache file that is still being written.
 *
 * The player asks for a large range while the tee is still downloading the same
 * file, so the two would fight over the link (2026-12-04 15:41: a 5MB range 504'd
 * while the cache write was in flight). Anything already on disk is served
 * locally, and the response is a legal short 206 — the player asks for the rest.
 *
 * @returns {boolean} false when the request should go upstream instead
 */
function servePartialCache(req, res, state, remoteUrl) {
  if (!state || !state.written) return false
  const range = req.headers.range
  if (!range) return false
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim())
  if (!match) return false
  const start = match[1] === '' ? null : Number(match[1])
  let end = match[2] === '' ? null : Number(match[2])
  // Suffix ranges and full-file requests keep going upstream: a short answer for
  // "give me everything" would confuse players more than it helps.
  if (start === null) return false
  if (end === null || end >= state.size) end = state.size - 1

  const available = Math.min(state.written, state.size)
  if (start > end || start >= available) return false
  if (available - start < PARTIAL_CACHE_MIN_BYTES) return false

  const serveEnd = Math.min(end, available - 1)
  const mime = mimeForUrl(remoteUrl)
  res.setHeader('Accept-Ranges', 'bytes')
  if (mime) res.setHeader('Content-Type', mime)
  res.status(206)
  res.setHeader('Content-Range', `bytes ${start}-${serveEnd}/${state.size}`)
  res.setHeader('Content-Length', serveEnd - start + 1)
  return sendCachedBytes(state.tmpPath, res, start, serveEnd)
}

/**
 * Decide whether an upstream response is a complete file worth caching.
 *
 * @returns {{ dir: string, key: string, size: number }|null}
 */
function getCacheTarget(remoteRes, remoteUrl) {
  if (!DISK_CACHE_ENABLED) return null
  const dir = getDiskCacheDir()
  if (!dir) return null

  let size = null
  if (remoteRes.status === 200) {
    size = Number(remoteRes.headers['content-length'])
  } else if (remoteRes.status === 206) {
    const contentRange = String(remoteRes.headers['content-range'] || '')
    const rangeMatch = /bytes\s+(\d+)-(\d+)\/(\d+)/.exec(contentRange)
    if (rangeMatch && Number(rangeMatch[1]) === 0 && Number(rangeMatch[2]) === Number(rangeMatch[3]) - 1) {
      size = Number(rangeMatch[3])
    }
  }
  if (!Number.isFinite(size) || size <= 0 || size > DISK_CACHE_MAX_FILE_BYTES) return null
  // The source URL is stored in the meta file so a specific track can be purged
  // by name (grep the .json files) after the cloud file was replaced.
  return { dir, key: getCacheKey(remoteUrl), size, url: remoteUrl }
}

/**
 * Tee the upstream body into the cache. The file only appears in the cache once
 * every byte arrived — a truncated download must never be served later.
 */
function startCacheWrite(target, dataStream, resolvedUrl) {
  if (target.url && cacheWrites.has(target.url)) return
  const dataPath = Path.join(target.dir, target.key + '.bin')
  const tmpPath = dataPath + '.part'
  const metaPath = Path.join(target.dir, target.key + '.json')
  let writer
  try {
    fs.ensureDirSync(target.dir)
    writer = fs.createWriteStream(tmpPath)
  } catch (error) {
    return
  }

  // A foreground seek may preempt the tee, a queued fill or a running fill.
  // Detach only the disk writer. Another listener may still need the source.
  const controller = new AbortController()
  const state = {
    tmpPath,
    size: target.size,
    get written() {
      return writer.bytesWritten + (state.append?.bytesWritten || 0)
    },
    stop() {
      controller.abort()
      dataStream.unpipe(writer)
      writer.end()
    }
  }
  if (target.url) cacheWrites.set(target.url, state)

  async function fillMissingBytes() {
    if (controller.signal.aborted || activeUrlRequests.has(target.url)) return
    const from = writer.bytesWritten
    const remote = await axios({
      method: 'get', url: resolvedUrl, responseType: 'stream', signal: controller.signal,
      maxRedirects: 10, timeout: UPSTREAM_TIMEOUTS.warm,
      headers: {
        'User-Agent': 'Mozilla/5.0 Audiobookshelf STRM Cache',
        'Accept-Encoding': 'identity',
        Range: 'bytes=' + from + '-' + (target.size - 1)
      },
      ...AGENT_CONFIG, ...UPSTREAM_PROXY_CONFIG
    })
    const expected = 'bytes ' + from + '-' + (target.size - 1) + '/' + target.size
    if (controller.signal.aborted || remote.status !== 206 || remote.headers['content-range'] !== expected) {
      remote.data.destroy()
      return
    }
    state.append = fs.createWriteStream(tmpPath, { flags: 'a' })
    await pipeline(remote.data, state.append, { signal: controller.signal })
  }

  const finishInput = () => {
    dataStream.unpipe(writer)
    writer.end()
  }
  dataStream.once('aborted', finishInput)
  dataStream.once('error', finishInput)
  dataStream.once('close', finishInput)
  writer.on('error', () => controller.abort())
  writer.once('close', async () => {
    dataStream.off('aborted', finishInput)
    dataStream.off('error', finishInput)
    dataStream.off('close', finishInput)
    let cleanupPath = tmpPath
    try {
      if (controller.signal.aborted || !writer.writableFinished) return
      if (writer.bytesWritten < target.size) {
        if (!resolvedUrl || writer.bytesWritten < target.size * CACHE_COMPLETE_MIN_RATIO) return
        await cacheCompleteLimiter(fillMissingBytes)
      }
      if (controller.signal.aborted || fs.statSync(tmpPath).size !== target.size) return
      fs.renameSync(tmpPath, dataPath)
      cleanupPath = dataPath
      fs.writeFileSync(metaPath, JSON.stringify({ size: target.size, cachedAt: Date.now(), url: target.url || null }))
      cleanupPath = null
      evictDiskCache()
    } catch (error) {
      if (!controller.signal.aborted) Logger.debug('[STRM-PLAY] Cache write skipped: ' + error.message)
    } finally {
      if (target.url) cacheWrites.delete(target.url)
      if (cleanupPath) {
        try { fs.unlinkSync(cleanupPath) } catch (error) {}
      }
    }
  })
  dataStream.pipe(writer)
}

/**
 * Keep the cache under STRM_DISK_CACHE_MB by dropping the least recently used
 * tracks (mtime is touched on every read).
 */
function evictDiskCache() {
  const dir = getDiskCacheDir()
  if (!dir) return
  try {
    const entries = []
    let total = 0
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.bin')) continue
      const full = Path.join(dir, name)
      const stat = fs.statSync(full)
      entries.push({ full, name, size: stat.size, mtime: stat.mtimeMs })
      total += stat.size
    }
    if (total <= DISK_CACHE_MAX_BYTES) return
    entries.sort((a, b) => a.mtime - b.mtime)
    for (const entry of entries) {
      if (total <= DISK_CACHE_MAX_BYTES) break
      try {
        fs.unlinkSync(entry.full)
        fs.unlinkSync(Path.join(dir, entry.name.replace(/\.bin$/, '.json')))
      } catch (error) {}
      total -= entry.size
    }
  } catch (error) {}
}
module.exports.getCachedTrack = getCachedTrack
module.exports.serveCachedTrack = serveCachedTrack
module.exports.servePartialCache = servePartialCache
module.exports.getCacheTarget = getCacheTarget
module.exports.startCacheWrite = startCacheWrite
module.exports.mimeForUrl = mimeForUrl

/**
 * Proxy a remote URL to the client, forwarding Range requests for seek support.
 * Follows redirects server-side so the client only ever talks to ABS.
 *
 * @param {string} remoteUrl
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
async function proxyRemoteStream(remoteUrl, req, res) {
  // Disk cache first: a completed track is served locally with Range support, so
  // the player's 4-6 overlapping range requests cost zero cross-border latency.
  const cachedTrack = getCachedTrack(remoteUrl)
  if (cachedTrack) {
    Logger.info(`[STRM-PLAY] mode=disk-cache source=${describePath(remoteUrl)} size=${cachedTrack.size} range=${describeRange(req.headers.range)}`)
    if (serveCachedTrack(req, res, cachedTrack, remoteUrl)) return
  }

  // A cache write for this track is still in flight: serve whatever bytes are
  // already on disk instead of opening a second upstream connection for them.
  const inFlightWrite = cacheWrites.get(remoteUrl)
  if (inFlightWrite) {
    if (servePartialCache(req, res, inFlightWrite, remoteUrl)) {
      Logger.info(`[STRM-PLAY] mode=disk-cache-partial source=${describePath(remoteUrl)} have=${inFlightWrite.written} size=${inFlightWrite.size} range=${describeRange(req.headers.range)}`)
      return
    }
  }

  // Breaker: the upstream has been answering 5xx for a while. Fail fast instead
  // of stacking 3 attempts x 12-20s onto every track request.
  const origin = new URL(remoteUrl).origin
  if (isBreakerOpen(Date.now(), origin)) {
    Logger.debug(`[STRM-PLAY] Circuit breaker open; failing fast for ${describePath(remoteUrl)}`)
    return res.sendStatus(503)
  }

  // Track how many requests are being served for this track. A second one means
  // the player wants another range right now, so any in-flight cache write for
  // the same file must stop competing for the (throttled) upstream connection.
  const concurrentRequests = (activeUrlRequests.get(remoteUrl) || 0) + 1
  activeUrlRequests.set(remoteUrl, concurrentRequests)
  if (inFlightWrite) {
    Logger.info('[STRM-PLAY] Foreground request; pausing its disk cache write')
    inFlightWrite.stop()
  }
  let released = false
  const releaseRequestSlot = () => {
    if (released) return
    released = true
    const remaining = (activeUrlRequests.get(remoteUrl) || 1) - 1
    if (remaining <= 0) activeUrlRequests.delete(remoteUrl)
    else activeUrlRequests.set(remoteUrl, remaining)
  }
  res.on('close', releaseRequestSlot)
  res.on('finish', releaseRequestSlot)

  const headers = {
    'User-Agent': 'Mozilla/5.0 Audiobookshelf STRM Relay',
    // Do not let axios negotiate gzip for byte ranges. Audio players need the
    // original byte offsets and the upstream Content-Range header.
    'Accept-Encoding': 'identity'
  }
  const requestHeaderMap = { range: 'Range', 'if-range': 'If-Range', 'if-modified-since': 'If-Modified-Since' }
  for (const [sourceHeader, targetHeader] of Object.entries(requestHeaderMap)) {
    if (req.headers[sourceHeader]) {
      headers[targetHeader] = req.headers[sourceHeader]
    }
  }

  // `fresh` uses throw-away agents (no keep-alive) for a retry. A cross-border
  // link that blackholes a pooled socket will blackhole the retry too if it
  // reuses the same socket — which is exactly what the 2026-12-01 log showed
  // ("Retry failed: 504" right after a 15s timeout).
  //
  // `timeoutMs` differs by path: a cache HIT only talks to the CDN and should
  // fail fast (a blackhole costs the full timeout), while a cache MISS has to
  // walk STRM -> OpenList -> Quark API and legitimately needs much longer.
  const requestRemoteStream = (url, options = {}) =>
    axios({
      method: 'get',
      url,
      responseType: 'stream',
      maxRedirects: 10,
      timeout: options.timeoutMs || UPSTREAM_TIMEOUTS.stream,
      headers,
      validateStatus: (status) => status >= 200 && status < 400,
      ...(options.fresh ? FRESH_AGENT_CONFIG : AGENT_CONFIG),
      ...(options.cancelToken ? { cancelToken: options.cancelToken } : {}),
      ...UPSTREAM_PROXY_CONFIG
    })

  // Cold path: re-check the cache inside the exclusive section so a burst of
  // concurrent requests for the same track performs exactly one resolution.
  const resolveRemote = async (options = {}) => {
    const freshCachedUrl = getCachedRemoteUrl(remoteUrl)
    const remoteRes = await requestWithHedge(freshCachedUrl || remoteUrl, {
      timeoutMs: UPSTREAM_TIMEOUTS.resolve,
      hedgeMs: RESOLVE_HEDGE_MS,
      fresh: options.fresh === true
    })
    const resolvedUrl = extractResolvedUrl(remoteRes)
    if (resolvedUrl) {
      cacheRemoteUrl(remoteUrl, resolvedUrl)
    }
    return remoteRes
  }

  // Hedged request.
  //
  // A blackholed cross-border connection only surfaces when the timeout fires
  // (8s stream / 12s resolve), so the user stares at a spinner. Instead: if
  // attempt 1 has not produced response headers within `hedgeMs`, open a second
  // request on a *fresh* socket and take whichever answers first; the loser is
  // cancelled.
  //
  // Used on both paths, with different delays:
  //  - cache hit  (direct CDN)       : STRM_HEDGE_MS, default 2500ms
  //  - cache miss (OpenList -> CDN)  : STRM_RESOLVE_HEDGE_MS, disabled by default
  //    Longer, because a legitimate cold resolve can take ~15s and doubling
  //    every resolution would hammer OpenList/Quark.
  const requestWithHedge = (url, options = {}) => {
    const hedgeMs = options.hedgeMs || 0
    const timeoutMs = options.timeoutMs || UPSTREAM_TIMEOUTS.stream
    if (!hedgeMs) return requestRemoteStream(url, { fresh: options.fresh === true, timeoutMs })

    return new Promise((resolve, reject) => {
      let settled = false
      let timer = null
      const pending = new Set()

      const start = (fresh) => {
        const source = axios.CancelToken?.source?.()
        const attempt = { source }
        pending.add(attempt)
        requestRemoteStream(url, { fresh, timeoutMs, cancelToken: source?.token }).then(
          (response) => {
            pending.delete(attempt)
            if (settled) {
              response.data.destroy()
              return
            }
            settled = true
            clearTimeout(timer)
            // Axios cancellation can also end a response after headers arrived.
            for (const other of pending) other.source?.cancel('hedged: another connection answered first')
            resolve(response)
          },
          (error) => {
            pending.delete(attempt)
            if (settled || pending.size) {
              error.response?.data?.destroy?.()
              return
            }
            settled = true
            clearTimeout(timer)
            reject(error)
          }
        )
      }

      start(options.fresh === true)
      timer = setTimeout(() => {
        Logger.warn('[STRM-PLAY] No response after ' + hedgeMs + 'ms; opening a second connection in parallel')
        start(true)
      }, hedgeMs)
    })
  }

  // A warm for this exact URL is already walking the cloud directory. A cold
  // resolve costs 20s+ (2026-12-04 11:16 log: 23.9s before the first byte), so
  // cancelling the warm and walking again throws away its progress *and* makes
  // OpenList walk twice. Wait for it instead, and only cancel + resolve directly
  // when it overruns the budget.
  let cachedUrl = getCachedRemoteUrl(remoteUrl)
  if (!cachedUrl && warmingUrls.has(remoteUrl)) {
    cachedUrl = await waitForWarm(remoteUrl)
    if (!cachedUrl && cancelWarm(remoteUrl)) {
      Logger.info('[STRM-PLAY] Prewarm did not finish in time; resolving directly')
    }
  }
  if (!cachedUrl) cachedUrl = getCachedRemoteUrl(remoteUrl)
  const attemptStartedAt = Date.now()
  const maxAttempts = 1 + Math.max(0, STREAM_RETRY_COUNT)

  let remoteRes = null
  let lastError = null
  let activeCachedUrl = null

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    // Re-read the cache every attempt: a failed resolution may still have cached
    // the signed URL, and a rejected signature is dropped before the retry.
    activeCachedUrl = getCachedRemoteUrl(remoteUrl)
    if (res.destroyed) return
    if (!acquireUpstream(origin)) return res.sendStatus(503)
    const attemptStartedAtLocal = Date.now()
    try {
      if (activeCachedUrl) {
        remoteRes = attempt === 0
          ? await requestWithHedge(activeCachedUrl, { timeoutMs: UPSTREAM_TIMEOUTS.stream, hedgeMs: HEDGE_MS })
          : await requestRemoteStream(activeCachedUrl, { fresh: true, timeoutMs: UPSTREAM_TIMEOUTS.stream })
      } else {
        // Serialise per URL *and* cap global concurrency: every slot here is a
        // full directory walk on the cloud side.
        remoteRes = await runExclusive(remoteUrl, () => resolveLimiter(() => resolveRemote({ fresh: attempt > 0 })))
      }
      noteUpstreamSuccess(origin)
      break
    } catch (error) {
      lastError = error
      const status = error.response?.status
      error.response?.data?.destroy?.()
      noteUpstreamFailure(status, Date.now(), origin)
      if (isBreakerOpen(Date.now(), origin)) break

      // A cached signed URL may have been invalidated early: drop it and retry
      // through the original STRM target so playback recovers without rescanning.
      if (activeCachedUrl && [401, 403, 404].includes(status)) {
        remoteUrlCache.delete(remoteUrl)
        Logger.warn(`[STRM-PLAY] Signed URL rejected (status=${status}); resolving again`)
        continue
      }

      if (!isTransientUpstreamError(error)) break

      const attemptElapsed = Date.now() - attemptStartedAtLocal
      // Opt-in guard only (default disabled, see RETRY_FAST_FAIL_MS).
      if (RETRY_FAST_FAIL_MS > 0 && attemptElapsed > RETRY_FAST_FAIL_MS) {
        Logger.warn(`[STRM-PLAY] Attempt ${attempt + 1}/${maxAttempts} burned ${attemptElapsed}ms (> STRM_RETRY_FAST_FAIL_MS=${RETRY_FAST_FAIL_MS}), giving up`)
        break
      }

      // Keep the cached signed URL on transient network errors: it is almost
      // always still valid, and dropping it forces the retry through the slow
      // resolve path (12s instead of 8s). Only an explicit auth/404 answer means
      // the signature itself is bad — that is handled above.
      if (attempt + 1 < maxAttempts) {
        Logger.warn(
          `[STRM-PLAY] Transient upstream failure (status=${status || 'n/a'} code=${error.code || 'n/a'} after ${attemptElapsed}ms), retrying on a fresh connection (${attempt + 1}/${maxAttempts})`
        )
      }
    }
  }

  if (!remoteRes) {
    const status = mapErrorStatus(lastError)
    Logger.warn(`[STRM-PLAY] Upstream request failed after ${maxAttempts} attempt(s): status=${status} code=${lastError?.code || 'n/a'} elapsed=${Date.now() - attemptStartedAt}ms`)
    return res.sendStatus(status)
  }

  if (res.destroyed) {
    remoteRes.data.destroy()
    return
  }
  const resolvedUrl = extractResolvedUrl(remoteRes)
  let sourceHost = 'unknown'
  let resolvedHost = 'unknown'
  try {
    sourceHost = new URL(remoteUrl).host
    resolvedHost = new URL(resolvedUrl || remoteUrl).host
  } catch (error) {}
  const wasRedirected = !!resolvedUrl && resolvedUrl !== remoteUrl
  const redirectTarget = process.env.STRM_LOG_FULL_REDIRECT_URL === '1' && resolvedUrl ? resolvedUrl : `${resolvedHost}${wasRedirected ? ' (signed query redacted)' : ''}`
  Logger.info(`[STRM-PLAY] redirect=${wasRedirected ? 'yes' : 'no'} target=${redirectTarget}`)
  Logger.info(
    `[STRM-PLAY] mode=proxy source=${sourceHost} resolved=${resolvedHost} cache=${cachedUrl ? 'hit' : 'miss'} status=${remoteRes.status} range=${describeRange(req.headers.range)}`
  )

  const passthroughHeaders = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag', 'content-disposition']
  for (const header of passthroughHeaders) {
    const value = remoteRes.headers[header]
    if (value != null) res.setHeader(header, value)
  }

  // Fix Content-Type for strict players (iOS AVPlayer rejects generic
  // application/octet-stream that Quark's CDN returns for audio files).
  // Override based on the file extension from the STRM target URL.
  const fixedMime = mimeForUrl(remoteUrl)
  if (fixedMime) {
    res.setHeader('content-type', fixedMime)
  }

  // Only advertise byte-range support when upstream really supports it.
  // Lying here makes players seek into a 200 full-body stream and stall.
  const upstreamSupportsRange = remoteRes.status === 206 || !!remoteRes.headers['content-range'] || !!remoteRes.headers['accept-ranges']
  if (!remoteRes.headers['accept-ranges'] && upstreamSupportsRange) {
    res.setHeader('Accept-Ranges', 'bytes')
  } else if (!upstreamSupportsRange) {
    Logger.warn(`[STRM-PLAY] upstream does not support byte ranges (status=${remoteRes.status}); seek may fail`)
  }

  res.status(remoteRes.status)
  remoteRes.data.on('error', (error) => {
    if (!res.headersSent) return res.sendStatus(502)
    res.destroy(error)
  })

  // Tee a complete file into the disk cache while it streams to the client.
  // Only when this is the *only* request for the track: a second concurrent
  // download of the same file makes the cloud drive stall both (2026-12-04 16:19:
  // the tee and a range request moved zero bytes for 58s).
  const cacheTarget = getCacheTarget(remoteRes, remoteUrl)
  if (cacheTarget && activeUrlRequests.get(remoteUrl) === 1 && !cacheWrites.has(remoteUrl)) {
    Logger.info(`[STRM-PLAY] caching track to disk (size=${cacheTarget.size})`)
    startCacheWrite(cacheTarget, remoteRes.data, resolvedUrl || activeCachedUrl || remoteUrl)
  } else if (cacheTarget) {
    Logger.info(`[STRM-PLAY] skipping disk cache for this request (another request for the same track is active)`)
  }

  remoteRes.data.pipe(res)

  // Destroy the upstream stream when the *response* goes away (client aborted),
  // not on req 'close': a GET request's stream is already complete by the time
  // the body is streaming, and destroying on that would truncate playback.
  res.on('close', () => {
    if (res.writableEnded) return
    try {
      remoteRes.data.destroy()
    } catch (error) {}
  })
}
module.exports.proxyRemoteStream = proxyRemoteStream

/**
 * Pre-warm the resolved direct URL for the *next* track while the current one
 * is playing. Runs the same redirect chain as proxyRemoteStream (STRM URL ->
 * OpenList -> signed Quark URL) and populates remoteUrlCache, so when the
 * client requests the next track it hits the cache instead of waiting ~10s
 * for OpenList to call the Quark API again.
 *
 * Fire-and-forget: never throws, never blocks playback.
 * Disable with STRM_PRELOAD_NEXT=0; cap parallelism with STRM_PRELOAD_CONCURRENCY.
 *
 * @param {string} remoteUrl STRM target URL (pre-redirect)
 * @param {{ priority?: boolean, retry?: boolean, trigger?: string }} [options] priority warms (session start / item
 *   open) skip the background limiter so a queued next-track warm cannot delay
 *   the track the user is actually about to play.
 */
async function warmRemoteUrl(remoteUrl, options = {}) {
  if (process.env.STRM_PRELOAD_NEXT === '0' && !options.trigger) return
  if (!URL.canParse(remoteUrl) || getCachedRemoteUrl(remoteUrl) || activeUrlRequests.has(remoteUrl)) return
  const origin = new URL(remoteUrl).origin
  if (isBreakerOpen(Date.now(), origin) || getCachedTrack(remoteUrl)) return
  // Dedupe concurrent warms for the same URL (client may request a track twice)
  if (warmingUrls.has(remoteUrl)) return
  warmingUrls.add(remoteUrl)

  // CancelToken so a real playback request can abort this speculative warm.
  const cancelSource = axios.CancelToken?.source ? axios.CancelToken.source() : null
  if (cancelSource) warmInflight.set(remoteUrl, cancelSource)

  let remoteRes = null
  try {
    const runWarm = async () => {
      if (cancelSource && warmInflight.get(remoteUrl) !== cancelSource) return
      if (isBreakerOpen(Date.now(), origin) || getCachedTrack(remoteUrl) || getCachedRemoteUrl(remoteUrl)) return
      remoteRes = await axios({
        method: 'get',
        url: remoteUrl,
        responseType: 'stream',
        maxRedirects: 10,
        timeout: UPSTREAM_TIMEOUTS.warm,
        headers: {
          'User-Agent': 'Mozilla/5.0 Audiobookshelf STRM Preload',
          'Accept-Encoding': 'identity',
          Range: 'bytes=0-1'
        },
        validateStatus: (status) => status >= 200 && status < 400,
        ...(cancelSource ? { cancelToken: cancelSource.token } : {}),
        ...AGENT_CONFIG, ...UPSTREAM_PROXY_CONFIG
      })
      const resolvedUrl = extractResolvedUrl(remoteRes)
      if (resolvedUrl) {
        cacheRemoteUrl(remoteUrl, resolvedUrl)
        Logger.info('[STRM-PRELOAD] Warmed next track (signed query redacted)')
      }
    }
    if (options.priority) {
      // User-initiated warm: skip the background queue.
      // Deliberately NOT through resolveLimiter: a warm that hangs holds a slot
      // for its whole timeout, and a play request then queues behind it — that
      // is the "slow start" regression seen from 2.38.0.14 on.
      await runWarm()
    } else {
      await warmLimiter(runWarm)
    }
  } catch (error) {
    if (axios.isCancel?.(error) || error?.code === 'ERR_CANCELED') {
      Logger.info('[STRM-PRELOAD] Warm cancelled: a real playback request took over')
    } else {
      Logger.warn(`[STRM-PRELOAD] Warm failed: ${error.message || error}`)
      if (!options.retry && WARM_RETRY_DELAY_MS > 0 && !warmRetried.has(remoteUrl)) {
        warmRetried.add(remoteUrl)
        const timer = setTimeout(() => {
          warmRetried.delete(remoteUrl)
          if (getCachedRemoteUrl(remoteUrl)) return
          warmRemoteUrl(remoteUrl, { retry: true, trigger: options.trigger }).catch(() => {})
        }, WARM_RETRY_DELAY_MS)
        if (typeof timer.unref === 'function') timer.unref()
      }
    }
  } finally {
    if (warmInflight.get(remoteUrl) === cancelSource || !cancelSource) {
      warmingUrls.delete(remoteUrl)
      warmInflight.delete(remoteUrl)
    }
    try {
      remoteRes?.data?.destroy()
    } catch (error) {}
  }
}
module.exports.warmRemoteUrl = warmRemoteUrl

/**
 * Cancel an in-flight speculative warm for this URL.
 * Called by proxyRemoteStream: OpenList/Quark cannot serve a speculative warm
 * and a real play request for the same track at the same time — the second one
 * comes back as 500 or hangs until timeout.
 *
 * @param {string} remoteUrl
 * @returns {boolean} true when a warm was actually cancelled
 */
function cancelWarm(remoteUrl) {
  const cancelSource = warmInflight.get(remoteUrl)
  if (!cancelSource) return false
  try {
    cancelSource.cancel('superseded by playback request')
  } catch (error) {}
  warmInflight.delete(remoteUrl)
  // Let waitForWarm stop waiting immediately.
  warmingUrls.delete(remoteUrl)
  return true
}
module.exports.cancelWarm = cancelWarm

/**
 * Wait for an in-flight warm of the same URL to complete (max timeoutMs),
 * so a track request doesn't start a duplicate upstream resolution while
 * a warm is already running. Returns the cached URL if available.
 */
async function waitForWarm(remoteUrl, timeoutMs = Number(process.env.STRM_WAIT_WARM_MS) || 20000) {
  if (!warmingUrls.has(remoteUrl)) return getCachedRemoteUrl(remoteUrl)
  const start = Date.now()
  while (warmingUrls.has(remoteUrl) && Date.now() - start < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return getCachedRemoteUrl(remoteUrl)
}
module.exports.waitForWarm = waitForWarm

// Exposed for unit tests and diagnostics.
module.exports.UPSTREAM_TIMEOUTS = UPSTREAM_TIMEOUTS
module.exports.describePath = describePath
module.exports.redactUrl = redactUrl
module.exports.parseDirectUrlMap = parseDirectUrlMap
module.exports.getCachedRemoteUrl = getCachedRemoteUrl
module.exports.cacheRemoteUrl = cacheRemoteUrl
module.exports.scheduleRefresh = scheduleRefresh
module.exports.refreshSignedUrl = refreshSignedUrl
module.exports.getRemoteUrlCacheSize = () => remoteUrlCache.size
module.exports.getRefreshTimerCount = () => refreshTimers.size
module.exports.persistCacheNow = persistCacheNow
module.exports.loadPersistedCache = loadPersistedCache
module.exports.clearRemoteUrlCache = () => {
  for (const timer of refreshTimers.values()) clearTimeout(timer)
  refreshTimers.clear()
  remoteUrlCache.clear()
  // Allow a fresh load from disk (used by tests and by "reset" diagnostics).
  persistLoaded = false
}
