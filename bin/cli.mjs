#!/usr/bin/env node
/**
 * caselaw — case law for your codebase.
 *
 * Interviews a project, generates its own governance, and enforces the part
 * that is mechanical.
 *
 * The whole tool obeys the discipline it installs: it detects before it asks,
 * shows the full change set before it writes, refuses to overwrite anything a
 * human has edited, and records what it did so the next run can tell its own
 * output from yours.
 *
 * Everything here returns an exit code instead of calling process.exit(), so
 * the dispatcher can be imported by a test — and it is: the test that matters
 * most asserts that every command a shipped string advertises is one this
 * file dispatches. The first public release advertised seven that were not.
 */

import { writeFile, mkdir, readFile, stat } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve, basename, relative, isAbsolute } from 'node:path'
import { argv, cwd, stdout, stdin } from 'node:process'
import { pathToFileURL } from 'node:url'

import { detect } from '../src/detect/index.js'
import { docsOwner } from '../src/detect/docs-owner.js'
import { runInterview } from '../src/interview/runner.js'
import { QUESTIONS, describeUnanswered } from '../src/interview/questions.js'
import { ttyPrompt } from '../src/interview/prompt.js'
import { buildDraft, writeDraft, loadDraft, removeDraft, validateDraft, draftDoubts, evidenceWarnings, draftPrompt, applyDeclarations, applyNotes, draftSheet, DRAFT_PATH } from '../src/interview/draft.js'
import * as answersStore from '../src/core/answers.js'
import { cleanDoctrineDir, doctrineDirOf, doctrineDirAt, DEFAULT_DOCTRINE_DIR, FALLBACK_DOCTRINE_DIR } from '../src/core/doctrine.js'
import * as manifestStore from '../src/core/manifest.js'
import { buildPlan, formatPlan, SKIP, UNCHANGED } from '../src/core/plan.js'
import { hash } from '../src/core/text.js'
import { scanMachinePaths } from '../src/core/secrets.js'
import { buildArtifacts } from '../src/generate/artifacts.js'
import { markOffered, applyTriggers } from '../src/core/triggers.js'
import { check, planUpgrade, planEject, applyEject, doctor, newQuestionsSince } from '../src/commands/lifecycle.js'
import { buildReviewPrompt, buildRolePrompt, MAX_DIFF } from '../src/commands/review.js'
import { selectAdapters, cleanHosts } from '../src/adapters/index.js'
import { installPreCommit, inspectPreCommit } from '../src/core/githooks.js'
import { gather } from '../src/audit/gather.js'
import { optimizerSignals, optimizerProposals, applyProposal } from '../src/core/optimizer.js'
import { listRules, syncRuleIndex, ruleIndexState } from '../src/core/rules.js'
import { runChecks } from '../src/audit/checks.js'
import { formatReport, toJson, agentPrompt } from '../src/audit/report.js'
import { cmdRule, RULE_SUBCOMMANDS } from '../src/commands/rule.js'
import { cmdGate, GATE_SUBCOMMANDS } from '../src/commands/gate.js'
import { cmdHarness, HARNESS_SUBCOMMANDS } from '../src/commands/harness.js'
import { cmdPersonal, PERSONAL_SUBCOMMANDS } from '../src/commands/personal.js'
import { renderHelp, canonicalFlag, unknownOptionLine } from '../src/commands/help.js'
import { loadPersonal, personalDefaults, personalOff } from '../src/core/personal.js'

const require = createRequire(import.meta.url)
const pExecFile = promisify(execFile)

/**
 * Read from package.json, never hard-coded. 0.1.1 shipped with a CLI that
 * announced itself as 0.1.0 and stamped that into every manifest it wrote.
 */
export const CLI_VERSION = require('../package.json').version
export const TEMPLATE_VERSION = '1.2'

/** The dispatch table. test/unit/cli-surface.test.js checks every advertised command against it. */
export const COMMANDS = {
  init: { help: 'prepare setup for your coding agent' },
  check: { help: 'CI: are the committed docs still what the answers produce?' },
  upgrade: { help: 're-render from your answers at the current template' },
  doctor: { help: 'is any of this actually wired up?' },
  eject: { help: 'remove the tooling, keep everything you wrote' },
  audit: { help: 'is the governance in this repo still true?' },
  review: { help: 'print a review prompt for a DIFFERENT model to run' },
  optimize: { help: 'measure what a session loads, and propose what to compact or trim' },
  detect: { help: 'print what Stage 0 sees, and ask nothing' },
  rules: { help: 'list active rules, optionally filtered with --for <paths> (space or comma separated)' },
  rule: { subs: RULE_SUBCOMMANDS, help: 'the case-law loop: draft, ratify, adopt, promote' },
  gate: { subs: GATE_SUBCOMMANDS, help: 'run a gate by hand; promote one that has earned it' },
  harness: { subs: HARNESS_SUBCOMMANDS, help: 'the harness\'s own changes: propose, apply, reject, revert, log' },
  personal: { subs: PERSONAL_SUBCOMMANDS, help: 'your own layer across your repositories, on this machine only' },
  closeout: { subs: ['verify'], help: 'verify close-out report against git status and authority split' },
}

export const BOOL_FLAGS = ['help', 'dry-run', 'yes', 'force', 'json', 'agent', 'strict', 'purge', 'reconfigure', 'draft', 'from-draft', 'interview', 'compress', 'llm']
export const VALUED_FLAGS = [
  'with', 'doctrine-dir', 'origin', 'trigger', 'rule', 'enforcement', 'by', 'reason', 'what', 'apply',
  'set', 'enable', 'disable', 'autonomy', 'note', 'why', 'signal', 'window',
  'role', 'claim', 'base', 'builder', 'refuter', 'verifier',
  'kind', 'id', 'paths', 'patterns', 'message', 'command', 'args', 'when', 'require', 'extract', 'assert',
  'positive', 'negative', 'candidate', 'positive-desc', 'negative-desc',
  'commit', 'fix', 'runner', 'for',
]
export const KNOWN_FLAGS = [...BOOL_FLAGS, ...VALUED_FLAGS]

export const USAGE = `caselaw ${CLI_VERSION}

  caselaw init [dir]            prepare setup for your coding agent
  caselaw check [dir]           CI: are the committed docs still what the answers produce?
  caselaw upgrade [dir]         re-render from your answers at the current template
  caselaw doctor [dir]          is any of this actually wired up?
  caselaw eject [dir]           remove the tooling, keep everything you wrote
  caselaw audit [dir]           is the governance in this repo still true?
  caselaw review [dir]          print a review prompt for a DIFFERENT model to run
  caselaw optimize [dir]        measure what a session loads, and propose what to compact or trim
  caselaw detect [dir]          print what Stage 0 sees, and ask nothing
  caselaw rules [dir]           list active rules, optionally filtered with --for <paths> (space or comma separated)

  caselaw rule propose <name>   draft a rule into docs/rules/proposed/ (an agent may do this)
  caselaw rule ratify <name>    move a proposal into active/ — a human, at a terminal
  caselaw rule reject <name>    drop a proposal — also a human
  caselaw rule adopt <name>     take a shipped candidate, with --origin "<your own incident>"
  caselaw rule promote <name>   turn the checkable part of an active rule into a warn gate
  caselaw rule catch <name>     record that an active rule caught something, with --what (an agent may)
  caselaw rule demote <name>    move an active rule back to candidates/ — a human, at a terminal
  caselaw gate test <id>        run one gate over the whole tree and show what it would catch
  caselaw gate baseline         run every gate over the whole tree
  caselaw gate promote <id>     warn -> block, once the gate has earned it
  caselaw harness propose       a change to the harness, with --why (evidence) and --signal (an agent may)
  caselaw harness apply <id>    apply a proposed change — a human, at a terminal
  caselaw harness reject <id>   reject one — a human, at a terminal
  caselaw harness revert <id>   propose undoing an applied change
  caselaw harness log           every change, and whether it helped
  caselaw personal list         your rules that caught something, across your repositories (this machine only)
  caselaw personal export <f>   the same, for sharing by hand: no paths, no repository names
  caselaw closeout verify <f>   verify close-out report against git status and authority split
  caselaw --help

Run any command with --help for its own flags (required ones marked) and an example: rule promote --help.

Options
  --dry-run              build and show the plan, write nothing
  --yes                  accept without the final confirmation
  --force                overwrite content you edited (read the diff first); gate promote: before it earned it
  --json                 machine-readable output, for CI
  --agent                audit: print a model-agnostic prompt for a second opinion
  --strict               check: fail on files you edited too
  --with <a,b,c>         init: add optional modules: decisions, glossary, known-issues
  --reconfigure          init: ask every question again, including ones already answered
  --draft                init: prepare or resume the agent's setup draft
  --from-draft           init: preview or apply the draft (--yes after approval in chat)
  --interview            init: use the terminal questionnaire
  --compress             rule evolve: optimize rule for word budget compression
  --llm                  rule evolve: run model-driven iterative proposal and verification
  --runner <cmd>         rule evolve: command line for LLM completions
  --doctrine-dir <dir>   init: where the doctrine goes (default docs/; governance/ when a tool owns docs/)
  --purge                eject: remove the generated docs too
  --origin <text>        rule adopt / rule propose: the incident in THIS project that proved it
  --trigger <text>       rule propose: the fields, when not answering at a terminal
  --rule <text>
  --by <name>            rule ratify: who is ratifying (default: git user.name)
  --reason <text>        rule reject / rule demote: why
  --what <text>          rule catch: what it caught, with a commit, a date or an issue
  --apply <id>           optimize: apply one proposal it printed — a human, at a terminal
  --set <key>=<n>        harness propose: a setting (harness.load_budget, harness.demotion_days, authority.retest_days)
  --enable <id>          harness propose: put a default (D1-D6) or a trigger (T1-T7) in force
  --disable <id>         harness propose: take one out of force (always a human's)
  --autonomy <preset>    harness propose: ask-first | custom | tune-itself
  --note <text>          harness propose: a change made by hand, recorded
  --why <text>           harness propose: the local evidence, with a commit, a date or an issue
  --signal <name>        harness propose: load-words | compactions | idle-borrowed
  --window <days>        harness propose: when to ask whether it helped (default 30)
  --role <role>          review: refuter | verifier | judge, for one change
  --claim <text>         review --role: what the change should do (the reviewer gets this, never the reasoning)
  --base <ref>           review --role: review base...HEAD (default: the working tree against HEAD)
  --builder <model>      review --role: who built it, so the reviewer can be someone else
  --refuter <file>       review --role judge: the refuter's answer
  --verifier <file>      review --role judge: the verifier's answer
  --kind <kind>          rule promote: banned-content | required-content | cross-file |
                         path-scope | paired-edit | shell
  --paths <a,b>          rule promote: the globs the gate applies to
  --patterns <a,b>       rule promote: literals to ban or require (prefix a regex with re:)
  --message <text>       rule promote: what the person it fires on should do
  --command <exe>        rule promote (shell): the executable; --args <a,b> for its arguments
  --when <a,b>           rule promote (paired-edit): editing these… --require <a,b> …needs these
  --extract <json>       rule promote (cross-file): see runtime/schema/gates.schema.json; --assert <json>
  --id <id>              rule promote: the gate id (default: the rule name)
`

/**
 * @returns {Promise<number>} the exit code
 */
export async function main(list = argv.slice(2)) {
  if (list.length === 0 && isInteractive() && !process.env.CI) {
    const { showWelcome } = await import('../src/commands/welcome.js')
    await showWelcome(stdout)
    return 0
  }
  const args = parseArgs(list)
  if (args.version) {
    say(CLI_VERSION)
    return 0
  }

  // `caselaw <command> [<sub>] --help` prints that command's own flags and an
  // example, with the repository's actual doctrine directory in it.
  if (args.help && args.command && COMMANDS[args.command]) {
    const spec = COMMANDS[args.command]
    say(spec.subs && args.sub && !spec.subs.includes(args.sub)
      ? `Unknown subcommand "${args.sub}". caselaw ${args.command} takes: ${spec.subs.join(', ')}.`
      : renderHelp(args.command, spec.subs ? args.sub : null, { dir: doctrineDirAt(resolve(args.dir || cwd())), subs: spec.subs }))
    return 0
  }
  if (args.unknown.length) {
    // An unknown flag used to be ignored, so a documented-but-unimplemented
    // --emit ran the bare command, exited 0, and nothing told the reader the
    // flag had done nothing. One line, naming the nearest flag: the whole
    // usage text answers no question the agent had.
    say(unknownOptionLine(args.unknown, {
      known: KNOWN_FLAGS,
      command: COMMANDS[args.command] ? args.command : null,
      sub: COMMANDS[args.command]?.subs?.includes(args.sub) ? args.sub : null,
    }))
    return 2
  }
  if (args.help || !args.command) {
    say(USAGE)
    return 0
  }

  const root = resolve(args.dir || cwd())

  switch (args.command) {
    case 'init': return cmdInit(args, root)
    case 'audit': return cmdAudit(args, root)
    case 'check': return cmdCheck(args, root)
    case 'upgrade': return cmdUpgrade(args, root)
    case 'doctor': return cmdDoctor(args, root)
    case 'eject': return cmdEject(args, root)
    case 'review': return cmdReview(args, root)
    case 'optimize': return cmdOptimize(args, root)
    case 'detect': return cmdDetect(args, root)
    case 'rule': return cmdRule(args, { root, say, interactive: isInteractive(), prompt: ttyPrompt })
    case 'gate': return cmdGate(args, { root, say })
    case 'personal': return cmdPersonal(args, { say })
    case 'harness': return cmdHarness(args, { root, say, interactive: isInteractive(), prompt: ttyPrompt, rerender: () => rerender(root) })
    case 'closeout': return cmdCloseout(args, root)
    case 'rules': return cmdRules(args, root)
    default:
      say(`Unknown command "${args.command}".\n`)
      say(USAGE)
      return 2
  }
}

async function cmdCheck(args, root) {
  const detected = await detect(root)
  const r = await check({ root, detected, strict: args.strict })

  if (!r.installed) {
    say('No caselaw install here; nothing to check.')
    return 0
  }

  for (const m of r.missing) say(`  MISSING   ${m.path}`)
  for (const st of r.stale) say(`  STALE     ${st.path}`)
  for (const d of r.diverged) say(`  DIVERGED  ${d.path}  ← ${d.reason}`)

  // "committed" is not something check looks at; it compares the generated
  // files with what the answers produce. Saying more was false the moment
  // after install, when nothing is committed yet.
  if (r.ok && !r.diverged.length) say('  Up to date. The generated docs are what the answers produce.')
  else if (r.ok) say(`\n  ${r.diverged.length} file(s) you edited. \`upgrade\` leaves those alone; --strict fails on them.`)
  else if (!r.stale.length && !r.missing.length) say('\n  --strict: the files above were edited by hand. Keep the edits (and drop --strict), or `caselaw upgrade --force` to regenerate them.')
  else say('\n  Run `caselaw upgrade` to bring these back in line.')

  return r.ok ? 0 : 1
}

async function cmdUpgrade(args, root) {
  const detected = await detect(root)
  if (!personalOff()) detected.personal = personalDefaults(await loadPersonal())

  let planned
  try {
    planned = await planUpgrade({ root, detected, force: args.force })
  } catch (err) {
    say(`  ${err.message}`)
    return 1
  }
  let { doc, manifest, plan } = planned

  // Questions added since this install's template are asked now, and only
  // those. Without a terminal they stay holes the docs mark and the audit
  // reports, which is better than guessing.
  const fresh = newQuestionsSince(doc.templateVersion, QUESTIONS).filter((q) => !(q.id in doc.answers))
  if (fresh.length) {
    if (stdin.isTTY && stdout.isTTY && !args.dryRun) {
      say(`\n  ${fresh.length} question(s) added since template ${doc.templateVersion}.`)
      const prompt = ttyPrompt()
      try {
        await runInterview({ doc, detected, prompt, persist: null })
      } finally {
        await prompt.close()
      }
      snapshotPersonal(doc, detected)
      ;({ doc, manifest, plan } = await planUpgrade({ root, detected, force: args.force, doc }))
    } else {
      say(`\n  ${fresh.length} question(s) added since template ${doc.templateVersion}; run \`caselaw init\` at a terminal to answer them. Until then they are marked as holes.`)
    }
  }

  // Triggers that fire now and were never offered: applied where the preset
  // allows, otherwise proposed once into proposed/ (0.3).
  const fired = await applyTriggers({ root, doc, detected, dryRun: true })
  for (const a of fired.applied) say(`\n  Trigger ${a.id} fired (${a.fact}): ${a.rule} is in force, because the autonomy preset lets a rule that only adds enforcement apply on its own.`)
  for (const pr of fired.proposed) say(`\n  Trigger ${pr.id} fired (${pr.fact}): would propose ${pr.path}. Ratify it with \`caselaw rule ratify ${pr.rule}\`, or reject it.`)

  say('')
  say(formatPlan(plan, { root }))
  // The rules index is derived from active/, outside the plan: a stale or missing one is fixed here.
  const index = await ruleIndexState(root)
  if (index.state !== 'ok') say(`  ${index.state === 'missing' ? 'MISSING' : 'STALE  '}  ${index.path}  (regenerated from active/)`)
  await sayPreCommitPlan(root)
  if (args.dryRun) {
    say('\n  --dry-run: nothing written.')
    return 0
  }
  if (plan.summary.willWrite === 0 && !fired.applied.length && !fired.proposed.length && !(fired.guard && !doc.harness?.writerGuard)) {
    // The index and the commit hook live outside the plan, so an install with
    // nothing else to write still gets them (0.5.0 field test: the plan said
    // ALSO for a core.hooksPath hook, then exited before writing it).
    if (index.state !== 'ok') {
      await syncRuleIndex(root)
      say(`\n  Regenerated ${index.path}.`)
    }
    const commit = await installPreCommit(root)
    if (commit.installed) say(`\n  Wired ${isAbsolute(commit.path) ? relative(root, commit.path) : commit.path}: the staged gates now run on every commit.`)
    if (index.state === 'ok' && !commit.installed) say('\n  Already up to date.')
    return 0
  }

  if (!args.yes) {
    const prompt = ttyPrompt()
    try {
      const okToWrite = await prompt.confirm({ prompt: 'Apply these changes?', default: false })
      if (okToWrite !== true) {
        say('  Aborted. Nothing written.')
        return 1
      }
    } finally {
      await prompt.close()
    }
  }

  // No proposals, answers or trigger state are persisted until confirmation.
  await applyTriggers({ root, doc, detected, dryRun: false })
  ;({ doc, manifest, plan } = await planUpgrade({ root, detected, force: args.force, doc }))
  await writePlan({ root, plan, manifest, doc })
  say(`\n  Updated ${plan.summary.willWrite} file(s).`)
  return 0
}

async function cmdDoctor(args, root) {
  const r = await doctor({ root })
  say('')
  if (process.platform === 'win32') say(WINDOWS_NOTE)
  for (const f of r.findings) {
    const mark = f.status === 'ok' ? '  ok  ' : f.status === 'warn' ? '  warn' : '  FAIL'
    say(`${mark}  ${f.name.padEnd(13)} ${f.detail}`)
    if (f.hint && f.status !== 'ok') say(`        ${' '.repeat(13)} ${f.hint}`)
  }
  say('')
  say(r.ok ? '  Wiring looks live.' : '  Something is configured but not working.')
  return r.ok ? 0 : 1
}

async function cmdEject(args, root) {
  let plan
  try {
    plan = await planEject({ root, purge: args.purge })
  } catch (err) {
    say(`  ${err.message}`)
    return 1
  }

  say('')
  const goes = plan.deleteFiles.length + plan.bookkeeping.length + plan.stripBlocks.filter((b) => b.willRemove).length + (plan.gitHook?.action === 'delete' ? 1 : 0)
  say(`  Eject — ${goes} file(s) removed, ${plan.stripBlocks.filter((b) => !b.willRemove).length} block(s) stripped`)
  say('')
  for (const p of plan.deleteFiles) say(`  DELETE  ${p}`)
  for (const p of plan.bookkeeping) say(`  DELETE  ${p}  (caselaw's own bookkeeping)`)
  for (const b of plan.stripBlocks) {
    if (b.willRemove) say(`  DELETE  ${b.path}  (it holds nothing but caselaw's ${b.kind === 'json-merge' ? 'hook entries' : 'block'})`)
    else say(`  STRIP   ${b.path}  (${b.kind === 'json-merge' ? 'the caselaw hook entries' : `block "${b.blockId}"`}, the rest of the file stays)`)
  }
  for (const l of plan.leaveAlone) say(`  KEEP    ${l.path}  ← ${l.reason}`)
  if (plan.gitHook) say(`  ${plan.gitHook.action === 'delete' ? 'DELETE' : 'KEEP  '}  ${relative(root, plan.gitHook.path)}  ← ${plan.gitHook.action === 'delete' ? "caselaw's pre-commit hook" : plan.gitHook.reason}`)
  const doctrine = `${doctrineDirAt(root)}/`
  if (plan.keptDoctrine.length) {
    say(`  KEEP    ${plan.keptDoctrine.length} file(s) under ${doctrine}  ← your doctrine; readable without this tool`)
  }
  say('')
  if (plan.purge) {
    say('  --purge: the generated docs go too. This removes governance you wrote.')
  } else {
    say(`  Everything under ${doctrine} stays — it is your answers as prose, and it does not`)
    say('  need this tool to be useful. What goes is the machinery, so gates stop')
    say('  running and the hooks stop firing. Use --purge to remove the docs as well.')
  }

  if (args.dryRun) {
    say('\n  --dry-run: nothing removed.')
    return 0
  }
  if (!args.yes) {
    const prompt = ttyPrompt()
    try {
      const okToGo = await prompt.confirm({ prompt: 'Remove these?', default: false })
      if (okToGo !== true) {
        say('  Aborted. Nothing removed.')
        return 1
      }
    } finally {
      await prompt.close()
    }
  }

  const res = await applyEject({ root, plan })
  say(`\n  Removed ${res.removed.length}, stripped ${res.stripped.length}${res.pruned.length ? `, pruned ${res.pruned.length} empty director${res.pruned.length === 1 ? 'y' : 'ies'}` : ''}.`)
  if (res.left.length) say(`  Left ${res.left.length} file(s) you had edited or could not read.`)
  for (const f of res.failed) say(`  could not remove ${f.path}: ${f.reason}`)
  return 0
}

async function cmdAudit(args, root) {
  const ctx = await gather(root)
  ctx.projectName = ctx.answers?.project?.name ?? basename(root)
  const result = runChecks(ctx)

  if (args.json) {
    say(JSON.stringify(toJson(result, ctx), null, 2))
  } else if (args.agent) {
    say(agentPrompt(result, ctx))
  } else {
    say(formatReport(result, ctx, { color: stdout.isTTY }))
  }
  // Errors fail CI. Warnings and notes never do — an audit that fails a build
  // for a note is an audit somebody removes from the build.
  return result.ok ? 0 : 1
}

/**
 * The optimizer (0.3). A plain run measures and proposes, and changes nothing;
 * at a terminal it also counts as a pass. --apply applies one proposal, from a
 * human only, and doctor re-checks the wiring after.
 */
async function cmdOptimize(args, root) {
  const doc = await answersStore.load(root)
  if (!doc) {
    say('\n  caselaw is not installed here. Run `caselaw init` first.')
    return 1
  }
  const now = new Date()
  const signals = await optimizerSignals({ root, doc, now })
  const listed = await listRules(root)
  const findings = runChecks(await gather(root, { now }), { only: ['borrowed-rules-earn', 'refs-resolve'] }).findings
  const proposals = optimizerProposals({ signals, listed, findings })

  say(`\n  A session loads ${signals.load.words} words of governance at its start (budget ${signals.budget}):`)
  for (const f of signals.load.files) say(`    ${String(f.words).padStart(5)}  ${f.path}`)
  const od = signals.load.onDemand
  if (od?.files.length) {
    say(`\n  Opened only when a rule's Trigger matches the work: ${od.words} words across ${od.files.length} rule${od.files.length === 1 ? '' : 's'}, if every one were opened:`)
    for (const f of od.files) say(`    ${String(f.words).padStart(5)}  ${f.path}`)
  }
  say(signals.due.length ? `\n  Due, because ${signals.due.join('; ')}.` : '\n  Nothing says it is time.')
  if (!proposals.length) say('\n  No proposals.')
  proposals.forEach((p, i) => say(`\n  ${i + 1}. ${p.id}\n     why: ${p.why}\n     how: ${p.how}`))

  const human = isInteractive()
  if (!args.opt.apply) {
    if (human && !args.dryRun) {
      doc.harness = { ...(doc.harness || {}), optimizedAt: now.toISOString() }
      await answersStore.save(root, doc)
    }
    return 0
  }
  if (!human) {
    say('\n  Applying a proposal changes the harness, and that is a human\'s call. Run it yourself at a terminal.')
    return 1
  }
  const chosen = proposals.find((p) => p.id === args.opt.apply)
  if (!chosen) {
    say(`\n  "${args.opt.apply}" is not one of the proposals above.`)
    return 1
  }
  if (!args.yes) {
    const p = ttyPrompt()
    try {
      if ((await p.confirm({ prompt: `Apply ${chosen.id}?`, default: false })) !== true) { say('  Not applied.'); return 1 }
    } finally {
      await p.close()
    }
  }
  const r = await applyProposal({ root, doc, id: chosen.id, now })
  say(`\n  ${r.message}`)
  if (!r.ok) return 1
  doc.harness = { ...(doc.harness || {}), optimizedAt: now.toISOString() }
  await answersStore.save(root, doc)
  if (r.rerender) {
    const { doc: d, manifest, plan } = await planUpgrade({ root, detected: await detect(root) })
    await writePlan({ root, plan, manifest, doc: d })
    say(formatPlan(plan, { root }))
  }
  // The safeguard: whatever changed, the rules must still load and the hooks still run.
  const checked = await doctor({ root })
  for (const f of checked.findings.filter((x) => x.status !== 'ok')) say(`  ${f.status}  ${f.name}: ${f.detail}`)
  say(checked.ok ? '  doctor: the wiring is still live.' : '  doctor: something is configured but not working; see above.')
  return checked.ok ? 0 : 1
}

/**
 * The personal defaults this install accepted, copied into the answers: the
 * build reads them from there, so CI and every other machine render the same
 * files without the owner's home folder.
 */
function snapshotPersonal(doc, detected) {
  for (const id of (doc.answers['harness.defaults'] || []).filter((v) => typeof v === 'string' && v.startsWith('P:'))) {
    const p = (detected.personal || []).find((x) => x.id === id)
    if (!p || doc.harness?.personal?.[p.name]) continue
    doc.harness = { ...(doc.harness || {}), personal: { ...(doc.harness?.personal || {}), [p.name]: { name: p.name, trigger: p.trigger, rule: p.rule, repos: p.repos, last: p.last } } }
  }
}

/** Re-render the managed files after the harness changed its own answers. */
async function rerender(root) {
  const { doc, manifest, plan } = await planUpgrade({ root, detected: await detect(root) })
  await writePlan({ root, plan, manifest, doc })
  say(formatPlan(plan, { root }))
}

async function cmdReview(args, root) {
  const ctx = await gather(root)
  if (!args.opt.role) {
    say(buildReviewPrompt({
      root,
      detected: await detect(root),
      answers: ctx.answers,
      rules: ctx.rules,
      gatesConfig: ctx.gatesConfig,
    }))
    return 0
  }
  // A review role (0.3): the change, from git, and the claim; nothing else of the builder's.
  const range = args.opt.base ? [`${args.opt.base}...HEAD`] : ['HEAD']
  let diff = ''
  try {
    diff = (await pExecFile('git', ['diff', '--no-color', ...range], { cwd: root, maxBuffer: 32 * 1024 * 1024 })).stdout
  } catch (err) {
    say(`  git could not describe the change: ${err.message.split('\n')[0]}`)
    return 1
  }
  const read = async (f) => (f ? readFile(resolve(f), 'utf8') : '')
  try {
    say(buildRolePrompt({
      role: args.opt.role, claim: args.opt.claim, diff, truncated: diff.length > MAX_DIFF,
      answers: ctx.answers, rules: ctx.rules, builder: args.opt.builder || null,
      reviews: { refuter: await read(args.opt.refuter), verifier: await read(args.opt.verifier) },
    }))
    return 0
  } catch (err) {
    say(`  ${err.message}`)
    return 2
  }
}

async function cmdDetect(args, root) {
  const report = await detect(root)
  say(JSON.stringify(report, null, 2))
  return 0
}

async function cmdCloseout(args, root) {
  const file = args.name || (args.sub !== 'verify' ? args.sub : null) || args.dir
  if (!file) {
    say('  caselaw closeout verify needs a path to the close-out markdown document.')
    return 2
  }
  let text
  try {
    text = await readFile(resolve(root, file), 'utf8')
  } catch (err) {
    say(`  Cannot read close-out file at ${file}: ${err.message}`)
    return 1
  }

  const { verifyCloseout } = await import('../src/core/closeout.js')
  const res = verifyCloseout({ text, root })

  if (!res.valid) {
    say('  Close-out verification FAILED:')
    for (const err of res.errors) say(`    - ${err}`)
    return 1
  }

  say('  Close-out report VERIFIED: zero scope drops, zero exit honesty violations, zero authority breaches.')
  return 0
}

async function cmdRules(args, root) {
  const { listRulesCmd } = await import('../src/commands/rule.js')
  // A leading argument is the project directory only when it is one that holds
  // an install; otherwise every argument is a path to match rules against.
  let paths = args.paths || []
  if (paths.length) {
    const first = resolve(paths[0])
    const isInstall = await stat(join(first, '.caselaw')).then((s) => s.isDirectory(), () => false)
    if (isInstall) { root = first; paths = paths.slice(1) }
  }
  return listRulesCmd({ ...args, paths }, { root, say })
}

const WINDOWS_NOTE = '  ! Native Windows is not supported yet: the commit and agent hooks are POSIX shell. Run caselaw inside WSL (Windows Subsystem for Linux), where it is tested like Linux.'

async function cmdInit(args, root) {
  say(`\ncaselaw ${CLI_VERSION} — ${root}`)
  if (process.platform === 'win32') say(WINDOWS_NOTE)
  say('Reading the repository before asking you anything…')
  const detected = await detect(root)
  if (!personalOff()) detected.personal = personalDefaults(await loadPersonal())
  say(renderDetection(detected))

  for (const w of detected.warnings || []) {
    say(`  ! ${w.message}${w.hint ? ` — ${w.hint}` : ''}`)
  }

  // Preparation leaves the working tree's source untouched.
  const existing = await answersStore.load(root)
  const pending = args.fromDraft ? await loadDraft(root) : null
  const asked = args.opt['doctrine-dir'] ?? pending?.doctrineDir
  let dir = asked === undefined ? null : cleanDoctrineDir(asked)
  if (asked !== undefined && !dir) {
    say(`\n  --doctrine-dir "${asked}" is not a directory inside this repository. Use a relative path like governance or docs/engineering.`)
    return 1
  }
  if (pending?.modules !== undefined && (!Array.isArray(pending.modules) || pending.modules.some((value) => typeof value !== 'string'))) {
    say(`\n  ${DRAFT_PATH}: modules must be a list of module names.`)
    return 1
  }
  if (args.draft || (!existing && !args.fromDraft && !args.interview && !args.yes && !args.reconfigure)) {
    return writeInitDraft({ root, detected, args, existing })
  }

  // Refuse to work on a dirty tree unless told otherwise: the plan we show has
  // to be about our changes, not tangled with in-flight edits. Files this
  // tool wrote and has not yet seen committed are ours, not dirt — every
  // second `init` used to refuse over the first one's own output. Chat setup
  // uses the file ownership plan to preserve unrelated edits without --force.
  if (detected.vcs?.dirty && !args.fromDraft && !args.force && !args.dryRun) {
    const foreign = await foreignDirt(root)
    if (foreign.length) {
      say(`\n  Working tree has uncommitted changes that are not caselaw's (${foreign.length} path${foreign.length === 1 ? '' : 's'}): ${foreign.slice(0, 5).join(', ')}${foreign.length > 5 ? ', …' : ''}`)
      say('  Commit or stash them first so the plan below is unambiguously ours, or pass --force.')
      return 1
    }
  }

  // docs/ is where the doctrine goes, unless it is already someone else's: on
  // two of three dogfood repositories it was a build tool's — TypeDoc output
  // that the next build deletes, MkDocs source that ships. This used to refuse;
  // it now writes to governance/ and says why. --doctrine-dir picks another;
  // --force writes into docs/ regardless. An install keeps the directory it
  // chose, recorded in answers.json.
  if (!dir && existing?.doctrineDir) dir = doctrineDirOf(existing)
  if (!dir && !args.force) {
    const owner = await docsOwner(root)
    if (owner) {
      dir = FALLBACK_DOCTRINE_DIR
      say(`\n  docs/ is ${owner.tool}'s ${owner.role} directory (${owner.file}); ${owner.consequence}.`)
      say(`  The doctrine goes to ${dir}/ instead. Pass --doctrine-dir to choose another, or --force to write into docs/ anyway.`)
    }
  }

  const doc = existing ?? answersStore.emptyAnswers({
    templateVersion: TEMPLATE_VERSION,
    // The name the project gives itself, not the directory it was cloned into.
    project: { name: detected.stack?.projectName || basename(root) },
  })
  // Recorded only when it is not the default, so an install in docs/ keeps a
  // byte-identical answers.json.
  if (dir && dir !== DEFAULT_DOCTRINE_DIR) doc.doctrineDir = dir
  else if (dir === DEFAULT_DOCTRINE_DIR) delete doc.doctrineDir
  doc.detected = summarizeDetection(detected)
  // The agent tools the setup chose to wire; with no draft, or an old one, detection decides.
  const hosts = cleanHosts(pending?.hosts)
  if (hosts) doc.hosts = hosts
  // Stamped once, then reused. If this came from the clock, the generated
  // docs would differ every day and `check` could never tell calendar drift
  // from real drift.
  doc.generatedAt ??= new Date().toISOString()
  // Recorded in answers so `check` and `upgrade` keep producing the same set;
  // a module chosen at install must not silently vanish on the next run.
  const modules = [...(pending?.modules || []), ...args.with]
  if (modules.length) doc.modules = [...new Set([...(doc.modules ?? []), ...modules])]

  if (args.fromDraft) return initFromDraft({ root, doc, detected, args })

  const prompt = ttyPrompt()
  try {
    await runInterview({
      doc,
      detected,
      prompt,
      // A dry run must not persist a single byte — not even the answers. The
      // interview used to write .caselaw/answers.json after every question
      // and then print "--dry-run: nothing written."
      persist: args.dryRun ? null : (d) => answersStore.save(root, d),
      reconfigure: args.reconfigure,
    })
    return await finishInit({ root, doc, detected, args, prompt })
  } finally {
    await prompt.close()
  }
}

/** `init --draft`: the questions, what detection knows, and room for an agent's answers. */
async function writeInitDraft({ root, detected, args, existing }) {
  const doc = existing ?? answersStore.emptyAnswers({
    templateVersion: TEMPLATE_VERSION,
    project: { name: detected.stack?.projectName || basename(root) },
  })
  const previous = args.force ? null : await loadDraft(root)
  const draft = buildDraft({ doc, detected, previous })
  if (args.opt['doctrine-dir'] !== undefined) draft.doctrineDir = cleanDoctrineDir(args.opt['doctrine-dir'])
  if (args.with.length) draft.modules = [...new Set([...(draft.modules || []), ...args.with])]
  if (args.dryRun) {
    say(JSON.stringify(draft, null, 2))
    say('\n  --dry-run: nothing written.')
    return 0
  }
  if (previous) {
    await writeDraft(root, draft, { replace: true })
    say(`\n  Resuming ${DRAFT_PATH}; answers are preserved and available options are refreshed.`)
  } else {
    await writeDraft(root, draft, { replace: args.force })
    say(`\n  Prepared ${DRAFT_PATH} with repository findings and instructions for your agent.`)
  }
  say('  In your coding agent chat, say: “Set up CaseLaw for this repo. Read .caselaw/draft.json and ask me only what you cannot infer.”')
  say('  Your agent fills in the draft, previews the setup, and applies it after you approve in chat.')
  say('  To answer at a terminal instead, run `caselaw init --interview`.')
  return 0
}

/**
 * `init --from-draft`: the agent's answers, checked and confirmed, then the
 * same generation as a typed interview. Nothing is generated from a draft no
 * human has confirmed: at a terminal each answer is kept or replaced; without
 * one, `--yes` is the record that the human confirmed in chat.
 */
async function initFromDraft({ root, doc, detected, args }) {
  const draft = await loadDraft(root)
  if (!draft) {
    say(`\n  No ${DRAFT_PATH} here. Write one with \`caselaw init --draft\`.`)
    return 1
  }
  const errors = await validateDraft(draft, { root, detected, doc })
  if (errors.length) {
    say(`\n  The draft does not hold up (${errors.length} problem${errors.length === 1 ? '' : 's'}):`)
    for (const e of errors) say(`  - ${e}`)
    say('  Fix them in the draft and run this again. Nothing was written.')
    return 1
  }
  const doubts = [...draftDoubts(draft, detected), ...(await evidenceWarnings(draft, { root, doc }))]
  if (doubts.length) {
    say('\n  Before confirming, check:')
    for (const d of doubts) say(`  - ${d}`)
  }
  const human = isInteractive() && !args.yes && !args.dryRun
  if (!human && !args.yes && !args.dryRun) {
    say('\n  Nothing is generated from a draft no human has confirmed.')
    say('  Use `caselaw init --from-draft --dry-run` to review the draft and plan. Summarize the setup in chat, then pass --yes after approval.')
    return 1
  }
  if (args.dryRun) {
    say('\n  Draft answers and their sources:')
    for (const line of await draftSheet(root, draft)) say(line)
  }
  const tty = human ? ttyPrompt() : null
  const prompt = draftPrompt(draft, { confirmWith: tty, accept: args.yes || args.dryRun, root })
  try {
    await runInterview({
      doc,
      detected,
      prompt,
      reconfigure: args.reconfigure,
    })
    doc.provenance = { ...(doc.provenance ?? {}), ...prompt.provenance }
    const declared = await applyDeclarations(draft, doc, { confirmWith: tty, accept: args.yes || args.dryRun })
    if (declared) doc.provenance.declarations = declared
    // The reasons ride on the triage they explain, and on its confirmation.
    const noted = applyNotes(draft, doc, { confirmed: prompt.provenance['authority.triage']?.confirmed ?? null })
    if (noted) doc.provenance['authority.notes'] = noted
    const code = await finishInit({ root, doc, detected, args, prompt: tty ?? prompt })
    if (code === 0 && !args.dryRun) {
      await removeDraft(root)
      say(`  ${DRAFT_PATH} removed: its answers, and the evidence for each, are in .caselaw/answers.json.`)
    }
    return code
  } finally {
    await prompt.close()
  }
}

async function finishInit({ root, doc, detected, args, prompt }) {
  // The human just saw the triggers that fire; the next upgrade proposes only new ones.
  markOffered(doc, detected)
  snapshotPersonal(doc, detected)
  const artifacts = await buildArtifacts({ doc, detected })

  // Our own no-machine-paths rule, applied to our own output before it lands.
  for (const a of artifacts) {
    const leaks = scanMachinePaths(a.body)
    if (leaks.length) {
      say(`\n  ! ${a.path} would contain a machine-specific path (${leaks[0].redacted}).`)
      say('    Refusing to write it. This is a rule caselaw ships, applied to itself.')
      return 1
    }
  }

  const manifest = (await manifestStore.load(root)) ?? manifestStore.emptyManifest({
    cliVersion: CLI_VERSION, templateVersion: TEMPLATE_VERSION,
  })
  const plan = await buildPlan(root, artifacts, { manifest, force: args.force })

  say('')
  say(formatPlan(plan, { root }))
  await sayPreCommitPlan(root)

  if (args.dryRun) {
    say('\n  --dry-run: nothing written.')
    return 0
  }
  if (plan.summary.willWrite === 0) {
    if (args.fromDraft) await answersStore.save(root, doc)
    say('\n  Already up to date.')
    return 0
  }
  if (!args.yes) {
    const ok = await prompt.confirm({ prompt: 'Write these files?', default: false })
    if (ok !== true) {
      say('  Aborted. Nothing written.')
      return 1
    }
  }

  await writePlan({ root, plan, manifest, doc })

  say(`\n  Wrote ${plan.summary.willWrite} file(s).`)
  if (doc.unanswered.length) {
    say(`  ${doc.unanswered.length} question(s) unanswered; they are marked in the output, not guessed:`)
    for (const l of describeUnanswered(doc.unanswered, { detected, answers: doc.answers })) say(`    ${l}`)
  }
  for (const skipped of plan.entries.filter((e) => e.kind === 'json-merge' && e.action === SKIP)) {
    say(`  ! ${skipped.path} was skipped (${skipped.reason}). No gate hook is installed there until it is fixed.`)
  }
  for (const p of await ignoredByGit(root, plan.entries.filter((e) => e.action !== SKIP).map((e) => e.path))) {
    say(`  ! ${p} is ignored by .gitignore, so it cannot be committed or shared. Add \`!${p}\` to .gitignore if it should be.`)
  }
  say('  Commit these files. The audit asks for that once now; after the first commit it reports an untracked doctrine file as an error, and so will CI.')
  say(`  Read ${doctrineDirOf(doc)}/authority-split.md. It is the one your agent should read first.\n`)
  return 0
}

/** Uncommitted paths that are NOT this tool's own install. */
async function foreignDirt(root) {
  let out
  try {
    ;({ stdout: out } = await pExecFile('git', ['status', '--porcelain', '-z', '-uall'], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }))
  } catch {
    return ['(git could not list the working tree)']
  }
  const manifest = await manifestStore.load(root).catch(() => null)
  const owned = new Set(Object.keys(manifest?.entries ?? {}))
  const paths = out.split('\0').filter(Boolean).map((line) => line.slice(3))
  return paths.filter((p) => !owned.has(p) && !p.startsWith('.caselaw/'))
}

/** Which of these paths .gitignore would keep out of the repo. */
async function ignoredByGit(root, paths) {
  if (!paths.length) return []
  try {
    const { stdout } = await pExecFile('git', ['check-ignore', '--', ...paths], { cwd: root, encoding: 'utf8' })
    return stdout.split('\n').map((s) => s.trim()).filter(Boolean)
  } catch (err) {
    return err?.code === 1 ? [] : [] // exit 1: none ignored; anything else: cannot say
  }
}

/**
 * The pre-commit hook is written outside the plan (it lives in .git/, which no
 * commit carries), so the plan names it before anyone confirms.
 */
async function sayPreCommitPlan(root) {
  const st = await inspectPreCommit(root)
  if (st.state === 'absent') say(`  ALSO      ${relative(root, st.path)}  a small sh hook that runs the staged gates on every commit (git does not track it; eject removes it)`)
  else if (st.state === 'framework' && !st.wired && ['husky', 'core.hooksPath'].includes(st.framework)) say(`  ALSO      ${st.path}  adds a marked block that runs the staged gates first on every commit (eject removes only the block)`)
  else if (st.state === 'framework' && !st.wired) say(`  NOTE      ${st.path}  ${st.framework} owns the commit hook and caselaw will not edit its config: no gate runs on commit until you add the printed line`)
}

/** Write an approved plan and record what we own. Shared by init and upgrade. */
async function writePlan({ root, plan, manifest, doc }) {
  for (const e of plan.entries) {
    if (e.action === SKIP) continue
    if (e.action !== UNCHANGED) {
      const abs = join(root, e.path)
      await mkdir(dirname(abs), { recursive: true })
      await writeFile(abs, e.nextText, 'utf8')
    }
    // UNCHANGED is recorded too. A file already on disk in exactly our shape
    // — after an interrupted install, or an eject that kept the docs — used
    // to stay unowned forever: upgrade could not update it, eject could not
    // remove it.
    manifestStore.record(manifest, {
      path: e.path,
      kind: e.kind,
      blockId: e.blockId,
      contentHash: e.kind === 'file' ? hash(e.nextText) : e.interiorHash,
    })
  }
  // Every write is by THIS build at THIS template. The stamps used to be set
  // only when the files were first created, so an upgrade never advanced them
  // and the new-questions mechanism could never converge.
  manifest.cliVersion = CLI_VERSION
  manifest.templateVersion = TEMPLATE_VERSION
  if (doc) doc.templateVersion = TEMPLATE_VERSION
  await manifestStore.save(root, manifest)
  if (doc) await answersStore.save(root, doc)
  // The rules index summarizes active/, which this write may have changed.
  await syncRuleIndex(root)
  // The commit is the seam every agent passes through. Written when nothing
  // stands there; otherwise the line to add is printed, never forced in.
  const commit = await installPreCommit(root)
  if (commit.installed) say(`  Wired ${isAbsolute(commit.path) ? relative(root, commit.path) : commit.path}: the staged gates now run on every commit.`)
  else if (commit.notice) say(`  ! ${commit.framework ? `The ${commit.framework} setup owns` : 'An existing hook owns'} the commit hook, which does not run the staged gates yet; caselaw will not edit it. ${commit.notice}`)
}

function renderDetection(d) {
  const rows = []
  const push = (k, v) => v && rows.push(`  ${k.padEnd(11)}${v}`)
  push('git', d.vcs?.isRepo ? `${d.vcs.branch || 'detached'}${d.vcs.dirty ? ' · dirty' : ' · clean'}${d.vcs.authors90d ? ` · ${d.vcs.authors90d} author(s)/90d` : ''}` : 'not a git repository')
  push('language', (d.stack?.languages || []).slice(0, 2).map((l) => `${l.name} ${l.pct}%`).join(', '))
  push('project', d.stack?.projectName)
  push('stack', d.stack?.buildSystem)
  for (const k of ['test', 'lint', 'format', 'typecheck', 'build']) {
    push(k, d.commands?.[k]?.cmd)
  }
  push('ci', d.ci?.present ? (d.ci.providers || []).join(', ') || 'yes' : null)
  push('agents', selectAdapters(d).filter((a) => a.id !== 'agents-md' || d.agentConfig?.agentsMd).map((a) => a.label).join(', ') || 'none detected (AGENTS.md is always written)')
  push('deploys to', (d.deploySurface || []).map((x) => x.kind).join(', '))
  return rows.length ? '\n' + rows.join('\n') : '\n  (nothing detected)'
}

function summarizeDetection(d) {
  return {
    languages: (d.stack?.languages || []).slice(0, 5),
    buildSystem: d.stack?.buildSystem ?? null,
    commands: d.commands ?? {},
    deploySurface: (d.deploySurface || []).map((x) => x.kind),
    at: new Date().toISOString(),
  }
}

/**
 * Argument parsing. Unknown flags are collected, not ignored: the caller turns
 * them into an exit 2, because a flag that silently does nothing is how a
 * documented feature stays undocumented-as-missing for a whole release.
 */
export function parseArgs(list) {
  const out = {
    command: null, sub: null, name: null, dir: null,
    dryRun: false, yes: false, force: false, help: false, json: false, agent: false,
    strict: false, purge: false, reconfigure: false, draft: false, fromDraft: false, interview: false,
    with: [], opt: {}, unknown: [],
  }
  const positional = []
  for (let i = 0; i < list.length; i++) {
    const a = list[i]
    if (a === '--help' || a === '-h') out.help = true
    else if (a === '--version' || a === '-V') out.version = true
    else if (a === '--dry-run') out.dryRun = true
    else if (a === '--yes' || a === '-y') out.yes = true
    else if (a.startsWith('--') && BOOL_FLAGS.includes(a.slice(2))) {
      const key = a.slice(2)
      const camel = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase())
      out[camel] = true
      out.opt[key] = true
    } else if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      // `--pattern` is `--patterns`; `--doctrine_dir` is `--doctrine-dir`.
      const key = canonicalFlag(eq === -1 ? a.slice(2) : a.slice(2, eq))
      if (!VALUED_FLAGS.includes(key)) {
        out.unknown.push(a)
        continue
      }
      const value = eq === -1 ? list[++i] : a.slice(eq + 1)
      if (value === undefined) {
        out.unknown.push(`${a} (missing its value)`)
        continue
      }
      out.opt[key] = value
    } else if (a.startsWith('-')) out.unknown.push(a)
    else positional.push(a)
  }
  if (typeof out.opt.with === 'string') {
    out.with = out.opt.with.split(',').map((x) => x.trim()).filter(Boolean)
  }

  out.command = positional[0] ?? null
  if (out.command && COMMANDS[out.command]?.subs) {
    out.sub = positional[1] ?? null
    out.name = positional[2] ?? null
    out.dir = positional[3] ?? null
  } else if (out.command === 'rules') {
    // `rules --for a.js b.js`: everything after the command is a path or a
    // directory; cmdRules tells them apart (a second path used to be the dir).
    out.dir = null
    out.paths = positional.slice(1)
  } else {
    out.dir = positional[1] ?? null
  }
  return out
}

/** A human is present only when both ends of the conversation are a terminal. */
function isInteractive() {
  return Boolean(stdin.isTTY && stdout.isTTY)
}

const say = (s) => stdout.write(s + '\n')

// `import.meta.main` is Node >= 24. The realpath comparison covers 20 and 22,
// and follows the bin symlink npm installs — argv[1] is the link, import.meta.url
// is the real file.
const invokedDirectly = (() => {
  if (typeof import.meta.main === 'boolean') return import.meta.main
  try {
    return Boolean(argv[1]) && pathToFileURL(realpathSync(argv[1])).href === import.meta.url
  } catch {
    return false
  }
})()

if (invokedDirectly) {
  main().then(
    (code) => {
      process.exitCode = code ?? 0
    },
    (err) => {
      say(`\ncaselaw failed: ${err.message}`)
      if (process.env.CASELAW_DEBUG) say(String(err.stack))
      process.exitCode = 1
    },
  )
}
