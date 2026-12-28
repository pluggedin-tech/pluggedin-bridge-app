// Map a resolved console channel list (from GET /api/events/:id/console-patch)
// into ordered OSC messages for a Behringer X32 / Midas M32. We set, per
// channel: name, colour, source (local input N) and the feeding head amp's
// phantom. Names are clipped to the 12-char scribble strip.

// X32 OSC /config/color enum (0..7; 8..15 are the inverted variants).
export const COLOR_INDEX = { OFF: 0, RD: 1, GN: 2, YE: 3, BL: 4, MG: 5, CY: 6, WH: 7 }

const NAME_MAX = 12
const pad2 = (n) => String(n).padStart(2, '0')
const pad3 = (n) => String(n).padStart(3, '0')
// Plain ASCII, as the strip shows it: dashes "-", curly quotes straight,
// accents dropped (mirrors deskAscii in the web app's deskExtras.js).
export const ascii = (s) =>
  String(s ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E\u2033]/g, '"')
    .replace(/\u2026/g, '...')
    .replace(/[^\x20-\x7E]/g, '')
const clip = (s) => ascii(s).slice(0, NAME_MAX)

// A send level (dB) as the X32's 0..1 fader value: 0 dB = 0.75, -10 = 0.5,
// -20 = 0.375 (the desk's own four-segment fader law).
export function faderValue(db) {
  if (db == null || db === -Infinity) return 0
  let f
  if (db >= -10) f = (db + 30) / 40
  else if (db >= -30) f = (db + 50) / 80
  else if (db >= -60) f = (db + 70) / 160
  else f = (db + 90) / 480
  return Math.min(1, Math.max(0, f))
}

// The level each mix step is sent at; matches DESK_SEND_DB in the web app.
export const SEND_DB = { 3: 0, 2: -10, 1: -20 }
const SEND_PRE = 3 // /ch/NN/mix/BB/type: 0 IN/LC, 1 <-EQ, 2 EQ->, 3 PRE, 4 POST, 5 GRP
const i = (value) => ({ type: 'i', value })
const f = (value) => ({ type: 'f', value })
const s = (value) => ({ type: 's', value })

/** Monitor mixes as buses: names, colours, stereo links and every channel's send. */
export function mixMessages(channels, mixes) {
  if (!mixes?.buses?.length) return []
  const msgs = []
  const rows = (channels || []).filter((c) => !c.overflow && c.ch <= 32)
  const used = []
  for (const b of mixes.buses) {
    const nums = b.stereo ? [b.bus, b.bus + 1] : [b.bus]
    for (const n of nums) {
      msgs.push({ address: `/bus/${pad2(n)}/config/name`, args: [s(clip(b.name))] })
      msgs.push({ address: `/bus/${pad2(n)}/config/color`, args: [i(COLOR_INDEX[b.color] ?? COLOR_INDEX.CY)] })
      used.push([n, b.sends || {}])
    }
    if (b.bus % 2 === 1 && b.bus < 16) {
      msgs.push({ address: `/config/buslink/${b.bus}-${b.bus + 1}`, args: [i(b.stereo ? 1 : 0)] })
    }
  }
  for (const c of rows) {
    for (const [n, sends] of used) {
      const db = SEND_DB[sends[c.ch]]
      const base = `/ch/${pad2(c.ch)}/mix/${pad2(n)}`
      // Odd sends carry the pair's tap and pan: pre-fader, centred (as the file).
      if (n % 2 === 1) {
        msgs.push({ address: `${base}/type`, args: [i(SEND_PRE)] })
        msgs.push({ address: `${base}/pan`, args: [f(0.5)] })
      }
      msgs.push({ address: `${base}/level`, args: [f(faderValue(db ?? -Infinity))] })
      msgs.push({ address: `${base}/on`, args: [i(db === undefined ? 0 : 1)] })
    }
  }
  return msgs
}

/** DCA names and colours, channel DCA / mute groups and stereo channel links. */
export function groupMessages(channels, groups) {
  if (!groups) return []
  const msgs = []
  for (const d of groups.dcas || []) {
    msgs.push({ address: `/dca/${d.n}/config/name`, args: [s(clip(d.name))] })
    msgs.push({ address: `/dca/${d.n}/config/color`, args: [i(COLOR_INDEX[d.color] ?? COLOR_INDEX.WH)] })
  }
  const rows = (channels || []).filter((c) => !c.overflow && c.ch <= 32)
  for (const c of rows) {
    msgs.push({ address: `/ch/${pad2(c.ch)}/grp/dca`, args: [i(groups.dca?.[c.ch] || 0)] })
    msgs.push({ address: `/ch/${pad2(c.ch)}/grp/mute`, args: [i(groups.mute?.[c.ch] || 0)] })
  }
  const links = new Set(groups.links || [])
  for (const c of rows) {
    if (c.ch % 2 === 1 && c.ch < 32) {
      msgs.push({ address: `/config/chlink/${c.ch}-${c.ch + 1}`, args: [i(links.has(c.ch) ? 1 : 0)] })
    }
  }
  return msgs
}

/**
 * @param channels [{ ch, name, color, source, phantom, overflow }]
 * @param opts.extras  the patch's `extras` ({ mixes, groups }) from PluggedIn
 * @param opts.include which extras to push: { mixes, groups } (both off by default)
 * @returns {{address:string, args:{type:string,value:any}[]}[]} ordered OSC messages
 */
export function buildMessages(channels, { extras = null, include = {} } = {}) {
  const msgs = []
  for (const c of channels || []) {
    if (c.overflow) continue
    const nn = pad2(c.ch)
    const src = c.source || c.ch
    msgs.push({ address: `/ch/${nn}/config/name`, args: [{ type: 's', value: clip(c.name) }] })
    msgs.push({
      address: `/ch/${nn}/config/color`,
      args: [{ type: 'i', value: COLOR_INDEX[c.color] ?? COLOR_INDEX.WH }],
    })
    msgs.push({ address: `/ch/${nn}/config/source`, args: [{ type: 'i', value: src }] })
    msgs.push({
      address: `/headamp/${pad3(src - 1)}/phantom`,
      args: [{ type: 'i', value: c.phantom ? 1 : 0 }],
    })
  }
  if (include.mixes) msgs.push(...mixMessages(channels, extras?.mixes))
  if (include.groups) msgs.push(...groupMessages(channels, extras?.groups))
  return msgs
}
