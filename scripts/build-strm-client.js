// Build the STRM overlay against the exact client release requested by the server.
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { clientReactRelease } = require('../package.json')

const upstream = 'https://github.com/audiobookshelf/audiobookshelf-client-react.git'
const overlay = path.join(__dirname, 'strm-react.patch')
const output = path.resolve(__dirname, '../client-react')
// Isolate Next from the server lockfile so standalone output stays at the client root.
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-client-'))
const env = { ...process.env, NEXT_TELEMETRY_DISABLED: '1', CYPRESS_INSTALL_BINARY: '0' }
delete env.REACT_CLIENT_PATH
const options = { cwd, env, stdio: 'inherit' }

function pnpm(...args) {
  execFileSync('pnpm', args, { ...options, shell: process.platform === 'win32' })
}

try {
  execFileSync('git', ['clone', '--depth=1', '--branch', clientReactRelease, upstream, '.'], options)
  const client = require(path.join(cwd, 'package.json'))
  if ('v' + client.version !== clientReactRelease) throw new Error('Unexpected React client version: ' + client.version)
  execFileSync('git', ['apply', overlay], options)
  if (!process.argv.includes('--check')) {
    pnpm('install', '--frozen-lockfile')
    pnpm('build')
    pnpm('assemble-runtime')
    const runtime = path.join(cwd, 'dist', 'client-react')
    if (!fs.existsSync(path.join(runtime, '.next', 'BUILD_ID'))) throw new Error('Missing Next.js build output')
    installRuntime(runtime)
  }
} finally {
  fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 })
}

function installRuntime(runtime) {
  const parent = path.dirname(output)
  if (fs.existsSync(output) && (!fs.existsSync(path.join(output, '.next', 'BUILD_ID')) || fs.existsSync(path.join(output, 'src')))) {
    throw new Error('Move the existing client-react directory before installing the runtime')
  }
  const staging = fs.mkdtempSync(path.join(parent, '.abs-client-'))
  const previous = path.join(staging, 'previous')
  const next = path.join(staging, 'next')
  let installed = false
  try {
    fs.cpSync(runtime, next, { recursive: true })
    if (fs.existsSync(output)) fs.renameSync(output, previous)
    fs.renameSync(next, output)
    installed = true
  } catch (error) {
    if (fs.existsSync(previous)) fs.renameSync(previous, output)
    throw error
  } finally {
    if (installed || !fs.existsSync(previous)) fs.rmSync(staging, { recursive: true, force: true, maxRetries: 3 })
  }
}
