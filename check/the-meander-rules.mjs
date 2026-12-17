#!/usr/bin/env node
// The rules of Meander, read back to the lead after a compaction (Yura, 17 Dec 13:47: «ты ведь должен был набрать контекст по
// меандру сразу после перезагрузки, почему не сделал?»). Printed by the lead's SessionStart(compact) hook as the hook's context.
// Read from the memory files themselves, so the digest never drifts from them: each file's description, its «How to apply», and a
// paragraph that states «THE RULE». At most 40 lines; the last one is the order of the first minute.
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

export const FILES = ['feedback_meander_updates_itself', 'feedback_two_tasks_at_once', 'feedback_a_builder_works_only_the_top_task', 'feedback_an_ask_waits_for_its_precondition', 'feedback_a_task_that_waits_for_his_check_is_done']
export const LAST = 'Read plan-live now and fix every unproven line before the first report.'
const MAX_LINES = 40

export function digest(memDir, files = FILES) {
  const out = ['THE RULES OF MEANDER (from memory, after a compaction):']
  for (const f of files) {
    const p = join(memDir, f + '.md')
    if (!existsSync(p)) { out.push('- ' + f + ': the memory file is missing'); continue }
    const text = readFileSync(p, 'utf8')
    const desc = (text.match(/^description:\s*"?(.*?)"?\s*$/m)?.[1] ?? f).replace(/\\"/g, '"')
    out.push('- ' + desc)
    const paras = text.replace(/^---[\s\S]*?\n---\n/, '').split(/\n\s*\n|\n(?=\*\*)/).map(s => s.replace(/\s*\n\s*/g, ' ').trim())
    for (const para of paras) {
      if (/^\*\*How to apply:\*\*/.test(para)) out.push('  ' + para.replace(/^\*\*How to apply:\*\*\s*/, 'How: '))
      const rule = para.indexOf('THE RULE')
      if (rule >= 0) out.push('  ' + para.slice(rule))
    }
  }
  // The memory of 16 Dec 18:08 still says «the second only under load 4»; the one rule since 18:24 is the turn (daemon/the-turn.mjs).
  out.push('The turn is one rule (meander daemon/the-turn.mjs, Yura 16 Dec 18:24): no fixed width, no «load 4»; the hook of Agent decides.')
  const body = out.slice(0, MAX_LINES - 1)
  return [...body, LAST].join('\n') + '\n'
}

if (import.meta.url === 'file://' + process.argv[1]) {
  const dir = process.argv[2] ?? join(homedir(), '.claude/projects/-home-claude-projects-the-crm/memory')
  process.stdout.write(digest(dir))
}
