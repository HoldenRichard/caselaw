import { setTimeout as sleep } from 'node:timers/promises'

const WIDTH = 33
const HEIGHT = 9
const DURATION_MS = 1610
const FRAME_MS = 1000 / 30
const CENTER_X = 16
const CENTER_Y = 4
const HINTS = 'Setup   npx caselaw init\nHelp    npx caselaw --help\n'

function ease(time, from, to) {
  const t = Math.max(0, Math.min(1, (time - from) / (to - from)))
  return t * t * (3 - 2 * t)
}

function angleAt(t) {
  const degrees = -11 * ease(t, 0.09, 0.24) + 159 * ease(t, 0.24, 0.65) - 13 * ease(t, 0.65, 0.77)
  return degrees * Math.PI / 180
}

function pivotFrame(t, color) {
  const rows = Array.from({ length: HEIGHT }, () => Array(WIDTH).fill(' '))
  function mark(x, y, glyph, style) {
    rows[CENTER_Y + Math.round(y)][CENTER_X + Math.round(x)] =
      color ? '\x1b[' + style + 'm' + glyph + '\x1b[0m' : glyph
  }

  const arm = 7 * ease(t, 0, 0.18) * (1 - ease(t, 0.65, 0.88))
  const swing = (t - 0.24) / (0.65 - 0.24)
  if (swing > 0.15 && swing < 0.96) {
    for (const [lag, glyph] of [[0.075, '.'], [0.038, "'"]]) {
      const angle = angleAt(t - lag)
      for (const end of [-1, 1]) {
        mark(end * arm * Math.cos(angle), end * arm * Math.sin(angle) / 2, glyph, '2;32')
      }
    }
  }

  // Scale the vertical axis for terminal cells, which are taller than they are wide.
  const angle = angleAt(t)
  const tipX = Math.round(arm * Math.cos(angle))
  const tipY = Math.round(arm * Math.sin(angle) / 2)
  const steps = Math.max(Math.abs(tipX), Math.abs(tipY))
  let stroke = '/'
  if (Math.abs(angle) < 0.32) stroke = '-'
  else if (angle < 1.15) stroke = '\\'
  else if (angle < 1.93) stroke = '|'
  for (let step = 1; step <= steps; step++) {
    for (const end of [-1, 1]) mark(end * step * tipX / steps, end * step * tipY / steps, stroke, '32')
  }
  if (t < 0.94) mark(0, 0, t < 0.81 ? '+' : '/', '32')
  else rows[CENTER_Y][CENTER_X] = '/'

  const approach = 1 - ease(t, 0.10, 0.54)
  const gap = Math.round(6 * approach + (1 - ease(t, 0.70, 0.85)))
  const rise = Math.round(2 * approach)
  rows[CENTER_Y - rise].splice(CENTER_X - 4 - gap, 4, ...'case')
  rows[CENTER_Y + rise].splice(CENTER_X + 1 + gap, 3, ...'law')
  return rows.map(row => row.join('').trimEnd())
}

export async function showWelcome(out, env = process.env) {
  const { columns, rows } = out
  if (!(columns > WIDTH && rows > HEIGHT) || env.TERM === 'dumb' || env.NO_MOTION) {
    out.write('case/law\n\n' + HINTS)
    return
  }

  const color = !env.NO_COLOR && out.hasColors()
  const start = performance.now()
  let redraw = false
  while (true) {
    // A resize can reflow earlier lines. Leave scrollback alone and finish below them.
    if (out.columns !== columns || out.rows !== rows) {
      out.write('case/law\n\n' + HINTS)
      return
    }
    const elapsed = performance.now() - start
    const t = Math.min(elapsed / DURATION_MS, 1)
    const lines = pivotFrame(t, color)
    const rewind = redraw ? '\x1b[' + HEIGHT + 'A' : ''
    out.write(rewind + lines.map(line => '\r' + (redraw ? '\x1b[K' : '') + line + '\r\n').join(''))
    if (t === 1) break
    redraw = true
    await sleep(Math.min(FRAME_MS, DURATION_MS - elapsed))
  }
  // Keep the final wordmark in place and put the hints in the empty rows beneath it.
  out.write('\x1b[' + (HEIGHT - CENTER_Y - 2) + 'A' + HINTS)
}
