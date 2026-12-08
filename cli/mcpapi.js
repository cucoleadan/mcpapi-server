#!/usr/bin/env node
// mcpapi: MCPAPI's three tools from a terminal. Docs: https://docs.mcpapi.one/reference/cli/
// No dependencies: Node's fetch, http, crypto and parseArgs. It sends the tools' names and arguments to
// /mcp and prints their replies as they are, so it carries no copy of the tools' schemas.
import { parseArgs } from 'node:util'
import { createServer } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
const BASE = (process.env.MCPAPI_URL || 'https://mcpapi.one').replace(/\/+$/, '')
const DIR = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'mcpapi')
const FILE = join(DIR, 'credentials.json')
const FORM = { 'content-type': 'application/x-www-form-urlencoded' }

const HELP = `mcpapi ${VERSION}: the APIs in your MCPAPI workspace, from a terminal.

  mcpapi search <what you want to do> [--source <api>] [--limit <1-20>] [--skills]
  mcpapi details <id> [--field <argument or skill file>]
  mcpapi run <id> [--args '<json>' | --args -] [--connection <name>] [--search-id <id>] [--select <path>]...
  mcpapi run <id> --reply <reply_id> --select <path> [--select <path>]...
  mcpapi login | logout | whoami

Sign in with \`mcpapi login\` (opens your browser), or set MCPAPI_KEY to a key from the
dashboard's Connected Agents page; the key wins when both are there. \`--skills\` finds your
team's skills only; \`details skill:...\` prints one. \`--args -\` reads the JSON
from stdin. A large result comes as an outline and a reply_id: read parts with
\`--reply\` and \`--select\` (e.g. \`items.*.name\`) without running again. Replies are the
tools' JSON; the exit code is 1 when a tool answers an error.
Docs: https://docs.mcpapi.one/reference/cli/`

function fail(message) {
  console.error(`mcpapi: ${message}`)
  process.exit(1)
}

// --- Credentials: a login saved for one MCPAPI address, readable only by you ---
const load = () => { try { const c = JSON.parse(readFileSync(FILE, 'utf8')); return c.base === BASE ? c : null } catch { return null } }
function save(c) {
  mkdirSync(DIR, { recursive: true, mode: 0o700 })
  writeFileSync(FILE, JSON.stringify({ ...c, base: BASE }, null, 2), { mode: 0o600 })
}
const claims = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString())

// The bearer for /mcp: MCPAPI_KEY, else the saved login, refreshed a minute before it expires.
// ponytail: two runs refreshing at once both use the same refresh token; Supabase allows reuse for a few
// seconds, so this holds for parallel runs. A lock file if that ever logs people out.
async function bearer(force = false) {
  if (process.env.MCPAPI_KEY) return process.env.MCPAPI_KEY
  const c = load()
  if (!c) fail('Not signed in. Run `mcpapi login`, or set MCPAPI_KEY to a key from the dashboard\'s Connected Agents page.')
  if (!force && claims(c.access_token).exp * 1000 > Date.now() + 60_000) return c.access_token
  const expired = 'Your sign-in has expired. Run `mcpapi login`.'
  if (!c.refresh_token) fail(expired)
  const res = await fetch(c.token_endpoint, { method: 'POST', headers: FORM, body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: c.refresh_token, client_id: c.client_id }) })
  if (!res.ok) fail(expired)
  const t = await res.json()
  save({ ...c, access_token: t.access_token, refresh_token: t.refresh_token ?? c.refresh_token })
  return t.access_token
}

// --- The three tools, through /mcp ---
async function call(name, args) {
  const send = (token) => fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`, 'user-agent': `mcpapi-cli/${VERSION}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  let res = await send(await bearer())
  if (res.status === 401 && !process.env.MCPAPI_KEY) res = await send(await bearer(true))
  const text = await res.text()
  if (res.status === 401) fail(process.env.MCPAPI_KEY ? 'MCPAPI_KEY was refused. Check the key on the Connected Agents page.' : 'Signed out (the connection may have been removed). Run `mcpapi login`.')
  if (!res.ok) { let e; try { e = JSON.parse(text).error } catch { /* not JSON */ } fail(e ?? `HTTP ${res.status}`) }
  // The reply is plain JSON or a one-message event stream.
  const msg = JSON.parse(text.startsWith('{') ? text : (text.split('\n').filter((l) => l.startsWith('data:')).at(-1) ?? 'data:{}').slice(5))
  if (msg.error) fail(msg.error.message ?? JSON.stringify(msg.error))
  const out = msg.result?.content?.[0]?.text ?? ''
  let shown = out
  if (process.stdout.isTTY) try { shown = JSON.stringify(JSON.parse(out), null, 2) } catch { /* not JSON */ }
  console.log(shown)
  if (msg.result?.isError) process.exitCode = 1
}

// --- Sign-in: OAuth 2.1 with PKCE, the browser handing the code back to a local port ---
function openBrowser(url) {
  const [cmd, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]]
  spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref()
}

async function login() {
  const meta = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json()
  const verifier = randomBytes(32).toString('base64url')
  const state = randomBytes(16).toString('base64url')
  let done
  const answer = new Promise((resolve) => { done = resolve })
  const handle = (req, res) => {
    const u = new URL(req.url ?? '/', 'http://localhost')
    if (u.pathname !== '/callback' || u.searchParams.get('state') !== state) { res.writeHead(404).end(); return }
    const ok = u.searchParams.has('code')
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<p style="font-family:system-ui">${ok ? 'Signed in to MCPAPI. You can close this tab.' : 'Sign-in did not finish. See the terminal.'}</p>`)
    done(u.searchParams)
  }
  // localhost can resolve to either address; listen on both, on one free port.
  const v4 = createServer(handle)
  await new Promise((resolve, reject) => v4.once('error', reject).listen(0, '127.0.0.1', resolve))
  const port = v4.address().port
  const v6 = createServer(handle).on('error', () => {}).listen(port, '::1')
  const redirect = `http://localhost:${port}/callback`

  // ponytail: a new client per login, as Claude Code and Codex do; old ones stay on the Connected Agents page until removed there.
  const reg = await fetch(meta.registration_endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'MCPAPI CLI', redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }),
  })
  if (!reg.ok) fail(`Could not register the CLI with the sign-in server: ${await reg.text()}`)
  const { client_id } = await reg.json()
  const url = `${meta.authorization_endpoint}?${new URLSearchParams({
    response_type: 'code', client_id, redirect_uri: redirect, state, scope: 'openid email', resource: `${BASE}/mcp`,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  })}`
  console.error(`Opening your browser to sign in and pick a workspace. If it doesn't open, visit:\n\n  ${url}\n`)
  openBrowser(url)

  const timer = setTimeout(() => done(null), 5 * 60_000)
  const params = await answer
  clearTimeout(timer)
  for (const s of [v4, v6]) { s.close(); s.closeAllConnections() }
  if (!params) fail('Timed out waiting for the browser. Run `mcpapi login` again.')
  if (!params.has('code')) fail(`Sign-in refused: ${params.get('error_description') ?? params.get('error') ?? 'no code'}`)
  const tok = await fetch(meta.token_endpoint, {
    method: 'POST', headers: FORM,
    body: new URLSearchParams({ grant_type: 'authorization_code', code: params.get('code'), redirect_uri: redirect, client_id, code_verifier: verifier }),
  })
  if (!tok.ok) fail(`Sign-in failed: ${await tok.text()}`)
  const t = await tok.json()
  save({ client_id, token_endpoint: meta.token_endpoint, access_token: t.access_token, refresh_token: t.refresh_token })
  console.error(`Signed in as ${claims(t.access_token).email ?? 'you'}.`)
}

// --- Commands ---
let parsed
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: {
      source: { type: 'string' }, limit: { type: 'string' }, skills: { type: 'boolean' }, field: { type: 'string' }, args: { type: 'string' },
      connection: { type: 'string' }, 'search-id': { type: 'string' }, select: { type: 'string', multiple: true }, reply: { type: 'string' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
    },
  })
} catch (e) { fail(`${e.message}\n\n${HELP}`) }
const { values: o, positionals: [cmd, ...rest] } = parsed

if (o.version) console.log(VERSION)
else if (o.help || !cmd) console.log(HELP)
else if (cmd === 'search') {
  if (!rest.length) fail('Say what you want to do, e.g. `mcpapi search "refund a charge"`.')
  await call('search_tools', { query: rest.join(' '), ...(o.source ? { source: o.source } : {}), ...(o.limit ? { limit: Number(o.limit) } : {}), ...(o.skills ? { kind: 'skill' } : {}) })
} else if (cmd === 'details') {
  if (!rest[0]) fail('Give an id from `mcpapi search`, e.g. `mcpapi details stripe.PostRefunds`.')
  await call('get_tool_details', { id: rest[0], ...(o.field ? { field: o.field } : {}) })
} else if (cmd === 'run') {
  if (!rest[0]) fail('Give an id from `mcpapi search`, e.g. `mcpapi run stripe.GetBalance`.')
  let args = {}
  if (o.reply !== undefined && o.args !== undefined) fail('--reply reads a stored result, so it takes no --args.')
  if (o.args !== undefined) {
    try { args = JSON.parse(o.args === '-' ? readFileSync(0, 'utf8') : o.args) } catch { fail('--args must be JSON, e.g. --args \'{"limit":3}\'.') }
    if (!args || typeof args !== 'object' || Array.isArray(args)) fail('--args must be a JSON object.')
  }
  await call('execute_tool', { id: rest[0], arguments: args, ...(o['search-id'] ? { search_id: o['search-id'] } : {}), ...(o.connection ? { connection: o.connection } : {}), ...(o.select ? { select: o.select } : {}), ...(o.reply ? { reply: o.reply } : {}) })
} else if (cmd === 'login') await login()
else if (cmd === 'logout') {
  rmSync(FILE, { force: true })
  console.error('Signed out on this computer. The connection stays on the dashboard\'s Connected Agents page until you remove it there.')
} else if (cmd === 'whoami') {
  const c = load()
  if (process.env.MCPAPI_KEY) console.log(`Using the key in MCPAPI_KEY${c ? ' (your saved login is ignored while it is set)' : ''}, on ${BASE}.`)
  else if (c) console.log(`Signed in as ${claims(c.access_token).email ?? 'unknown'}, on ${BASE}.`)
  else console.log('Not signed in. Run `mcpapi login`, or set MCPAPI_KEY.')
} else fail(`Unknown command "${cmd}".\n\n${HELP}`)
