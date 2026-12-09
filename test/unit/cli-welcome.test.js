import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { USAGE } from '../../bin/cli.mjs'

const run = promisify(execFile)
const cli = fileURLToPath(new URL('../../bin/cli.mjs', import.meta.url))

async function launch(args, { terminal = true, env = {}, columns = 80 } = {}) {
  // The test runner pipes child output. Give the child terminal dimensions so its
  // normal entry point can exercise the interactive path on both macOS and Linux.
  const setup = 'process.stdin.isTTY = process.stdout.isTTY = true;' +
    'process.stdout.rows = 24; process.stdout.columns = ' + columns
  const preload = terminal ? ['--import', 'data:text/javascript,' + encodeURIComponent(setup)] : []
  const result = await run(process.execPath, [...preload, cli, ...args], {
    env: { ...process.env, CI: '', TERM: 'xterm', NO_MOTION: '', NO_COLOR: '1', ...env },
  })
  return result.stdout
}

test('bare terminal launch animates in place and lands on the setup and help shortcuts', async () => {
  const output = await launch([])
  const frames = output.split('\x1b[9A')
  assert.ok(frames.length > 2)
  assert.match(frames.at(-1), /case\/law/)
  assert.match(output, /Setup +npx caselaw init\nHelp +npx caselaw --help\n$/)
})

test('reduced motion, a basic terminal and a narrow terminal get a static welcome', async () => {
  for (const options of [{ env: { NO_MOTION: '1' } }, { env: { TERM: 'dumb' } }, { columns: 30 }]) {
    assert.equal(await launch([], options), 'case/law\n\nSetup   npx caselaw init\nHelp    npx caselaw --help\n')
  }
})

test('a pipe, CI and explicit help keep the global usage text', async () => {
  for (const [args, options] of [[[], { terminal: false }], [[], { env: { CI: '1' } }], [['--help'], {}]]) {
    assert.equal(await launch(args, options), USAGE + '\n')
  }
})
