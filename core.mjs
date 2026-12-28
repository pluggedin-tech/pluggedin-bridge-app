// Framework-agnostic desk-bridge core: pairing, token storage, event/patch
// fetch, and OSC push. No prompts, no process.exit — functions return values or
// throw Error(message) (with an optional `.code`). Shared by the Electron main
// process (and any future CLI). The browser/renderer never imports this.

import os from 'node:os'
import path from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import { buildMessages } from './x32.mjs'
import { buildMessages as buildXAir } from './xair.mjs'
import { sendMessages } from './udp.mjs'
import { sendFrames } from './tcp.mjs'

export { buildMessages, sendMessages }

// Live-push driver registry — ONLY desks proven to accept a live push (OSC over
// UDP). Yamaha (SCP) and Allen & Heath (MIDI) live push are unverified, so the
// bridge doesn't offer them; their patch FILES are downloaded from the venue
// event page instead. Re-add a desk here once it's bench-verified on hardware.
// (The TCP transport stays wired below for re-enabling SCP/MIDI desks later.)
const DRIVERS = {
  x32: { transport: 'udp', port: 10023, build: buildMessages },
  xair: { transport: 'udp', port: 10024, build: buildXAir },
}

/** The driver for a console id (defaults to X32). */
export const driverFor = (console) => DRIVERS[console] || DRIVERS.x32
/** Default network port for a console id. */
export const defaultPort = (console) => driverFor(console).port

/** Build the messages/frames for a channel list + console (sync). */
export const messagesFor = (channels, { console, extras, include } = {}) =>
  driverFor(console).build(channels, { extras, include })

const err = (message, code) => Object.assign(new Error(message), { code })

// Plain http is only for a PluggedIn server on this machine (development).
// Anywhere else it would send the bridge token unencrypted, and the server's
// http→https redirect turns the pairing POST into a GET anyway.
const LOCAL_HOST = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/i
const isLocal = (url) => {
  try {
    return LOCAL_HOST.test(new URL(url).hostname)
  } catch {
    return false
  }
}

/**
 * Normalise an API address: trim, drop trailing slashes, and add a scheme when
 * there is none (https, or http for localhost). Throws (code 'insecure') for an
 * explicit http:// address that is not local.
 */
export function normalizeApi(u) {
  const s = (u || '').trim().replace(/\/+$/, '')
  if (!s) return s
  if (/^https:\/\//i.test(s)) return s
  if (/^http:\/\//i.test(s)) {
    if (isLocal(s)) return s
    throw err(
      'Use an https:// address for PluggedIn. Plain http would send your token unencrypted.',
      'insecure',
    )
  }
  return isLocal(`http://${s}`) ? `http://${s}` : `https://${s}`
}

// ── token store (~/.pluggedin-bridge.json, keyed by API URL) ─────────────────
const STORE = path.join(os.homedir(), '.pluggedin-bridge.json')

async function readStore() {
  try {
    return JSON.parse(await readFile(STORE, 'utf8'))
  } catch {
    return {}
  }
}
async function writeStore(obj) {
  try {
    await writeFile(STORE, JSON.stringify(obj, null, 2), { mode: 0o600 })
  } catch {
    /* non-fatal: we just won't remember the token */
  }
}

// Token encryption. The Electron main process supplies a vault backed by
// safeStorage (Windows DPAPI, macOS Keychain, Linux Secret Service), and tokens
// are then stored as `tokenEnc` (base64 ciphertext) instead of `token`. Plain
// Node (the tests, any future CLI) has no vault and stores `token` as before.
// vault: {
//   encrypt(string) → Promise<base64 string>,
//   decrypt(base64 string) → Promise<{ value: string, stale: boolean }>
// } where stale means the OS rotated its key and the value should be re-stored.
let vault = null
export function setVault(v) {
  vault = v || null
}

/**
 * The plaintext token in a store entry: { value, stale } or null if there is
 * none or it can't be read.
 */
async function tokenOf(e) {
  if (!e) return null
  if (e.tokenEnc) {
    if (!vault) return null
    try {
      const r = await vault.decrypt(e.tokenEnc)
      return r?.value ? r : null
    } catch {
      return null // another machine/user's ciphertext, or a reset keychain: pair again
    }
  }
  return e.token ? { value: e.token, stale: false } : null
}

const unexpired = (e) => !e?.expiresAt || new Date(e.expiresAt) > new Date()

const entryFor = async (token, expiresAt, label) =>
  vault ? { tokenEnc: await vault.encrypt(token), expiresAt, label } : { token, expiresAt, label }

/**
 * Re-store any plaintext token encrypted, once a vault is set. Run at startup,
 * so tokens paired before encryption existed don't stay on disk in clear.
 * Returns how many entries were converted.
 */
export async function migrateStore() {
  if (!vault) return 0
  const s = await readStore()
  let n = 0
  for (const [api, e] of Object.entries(s)) {
    if (e?.token && !e.tokenEnc) {
      s[api] = await entryFor(e.token, e.expiresAt, e.label)
      n++
    }
  }
  if (n) await writeStore(s)
  return n
}

/** The stored, unexpired token for `api`, or null. */
export async function getStoredToken(api) {
  const key = normalizeApi(api)
  const e = (await readStore())[key]
  if (!unexpired(e)) return null
  const t = await tokenOf(e)
  if (!t) return null
  if (t.stale) await storeToken(key, t.value, e.expiresAt, e.label) // re-encrypt under the new key
  return t.value
}
export async function storeToken(api, token, expiresAt, label) {
  const s = await readStore()
  s[normalizeApi(api)] = await entryFor(token, expiresAt, label)
  await writeStore(s)
}
export async function clearToken(api) {
  const s = await readStore()
  delete s[normalizeApi(api)]
  await writeStore(s)
}

/** Paired state for an API: { api, paired, label }. */
export async function getState(api) {
  const normalized = normalizeApi(api)
  const e = (await readStore())[normalized]
  const paired = !!(await getStoredToken(normalized))
  return { api: normalized, paired, label: e?.label || '' }
}

// ── API calls ────────────────────────────────────────────────────────────────
async function fetchJson(url, opts) {
  let res
  try {
    res = await fetch(url, opts)
  } catch {
    throw err(`Cannot reach the API. Check the URL and your network.`, 'unreachable')
  }
  return res
}

/** Exchange a pairing code for a scoped token; stores it. Returns { label }. */
export async function pair(api, code, label) {
  const a = normalizeApi(api)
  const res = await fetchJson(`${a}/api/bridge/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, label: label || os.hostname() }),
  })
  if (res.status === 429) throw err('Too many attempts — wait a few minutes and try again.', 'rate_limited')
  if (!res.ok)
    throw err('That pairing code was invalid or expired. Generate a new one in PluggedIn.', 'bad_code')
  const { token, expiresAt } = await res.json()
  await storeToken(a, token, expiresAt, label || os.hostname())
  return { label: label || os.hostname() }
}

async function authedGet(api, urlPath) {
  const a = normalizeApi(api)
  const token = await getStoredToken(a)
  if (!token) throw err('This device isn’t paired.', 'unpaired')
  const res = await fetchJson(`${a}${urlPath}`, { headers: { authorization: `Bearer ${token}` } })
  if (res.status === 401) {
    await clearToken(a)
    throw err('The saved token was rejected (expired or revoked) — pair again.', 'unpaired')
  }
  return res
}

/** Events the paired user can manage: [{ id, eventName, eventDate, venueName }]. */
export async function listEvents(api) {
  const res = await authedGet(api, '/api/bridge/events')
  if (!res.ok) throw err(`Could not list events (${res.status}).`)
  return res.json()
}

/**
 * Resolved console patch for an event: { eventName, channelCount, channels,
 * lineup:[{id,name}], ... }. Pass { requestId } to load a single band's patch
 * (mode 'slice' = on its master-patch channels [default]; 'standalone' = a fresh
 * 1..N scene) for re-patching between sets; omit it for the consolidated master.
 */
export async function loadPatch(api, eventId, { requestId = null, mode = 'slice' } = {}) {
  const qs = requestId ? `?requestId=${encodeURIComponent(requestId)}&mode=${encodeURIComponent(mode)}` : ''
  const res = await authedGet(api, `/api/bridge/events/${eventId}/patch${qs}`)
  if (res.status === 404) throw err('Event not found, or you don’t manage it.', 'not_found')
  if (!res.ok) throw err(`Could not load the patch (${res.status}).`)
  return res.json()
}

/** Read a previously exported patch JSON file (offline). */
export async function loadPatchFile(file) {
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch {
    throw err(`Can’t read file: ${file}`, 'file')
  }
  try {
    return JSON.parse(text)
  } catch {
    throw err('That file isn’t valid JSON.', 'file')
  }
}

/**
 * Send the patch's channels to the chosen console over the driver's transport
 * (UDP OSC for every desk in DRIVERS today). Returns the count sent.
 */
export async function push(channels, { desk, port, pace = 25, console, extras = null, include = {} } = {}) {
  if (!desk) throw err('No console IP.', 'no_desk')
  const drv = driverFor(console)
  const p = Number(port) || drv.port
  const pc = Number(pace) || 25
  // Mixes and groups go only to desks whose driver takes them (X32 / M32).
  const frames = drv.build(channels, { extras, include })
  if (!frames.length) throw err('Nothing to send — this patch has no channels.', 'empty')
  if (drv.transport === 'tcp') await sendFrames(frames, desk, p, { pace: pc })
  else await sendMessages(frames, desk, p, { pace: pc })
  return frames.length
}
