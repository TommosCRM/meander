import { expect, test } from 'claude-code/testing'

const Q = { question: 'Пришли три письма.\n\nСобираем их в одну карточку?', header: 'Письма', multiSelect: false, options: [{ label: 'Да (рекомендую)', description: 'Одна карточка.' }, { label: 'Нет', description: 'Три карточки.' }] }
const asked = (over = {}) => ({ tool: 'AskUserQuestion', questions: [Q], metadata: { source: 'task: demo' }, ...over }) as never
const theDesk = { questions: [Q], answers: { [Q.question]: 'Нет' } }

/** The world beneath the mod: the window (drawn or refused, answered by `press`), and meander-ask (its answer by `answer`). */
function theWorld($: any, on: any, { isRefused = false, taken = false } = {}) {
  const w = { spawned: [] as { argv: string[]; input: string }[], ran: [] as string[][], press: () => {}, answer: (_: string) => {}, notices: [] as string[] }
  const pressed = new Promise<void>(r => { w.press = r }), answered = new Promise<string>(r => { w.answer = r })
  on('tool.call', { tool: 'AskUserQuestion' }, async (_: unknown, e: any) => {
    if (isRefused) return { deny: 'Автономия: реши сам' }
    await $.ui.mount({ plugin: 'the-question-on-the-phone', surface: 'terminal', component: 'AskUserQuestion', props: { tool: 'AskUserQuestion', questions: e.questions, tool_use_id: e.tool_use_id } })
    await pressed
    return { result: theDesk }
  })
  on('process.spawn', async function* (_: unknown, e: any) {
    w.spawned.push(e)
    yield { stream: 'stdout', text: 'q-0000000a\n' }
    const answer = await answered
    yield { stream: 'stdout', text: JSON.stringify({ answer }) + '\n' }
    return { code: 0, signal: null }
  })
  on('process.run', (_: unknown, e: any) => { w.ran.push(e.argv); if (taken) w.answer('Да (рекомендую)'); return { value: { exitCode: taken ? 1 : 0, stdout: '', stderr: '' } } })
  on('ui.notice', (_: unknown, e: any) => { w.notices.push(e.text); return { value: undefined } })
  return w
}
const soon = async (is: () => boolean) => { for (let i = 0; i < 200 && !is(); i++) await new Promise(r => setTimeout(r, 5)) }

test('a question that a hook refuses (the format, autonomy) never goes to the phone', async ($, on) => {
  const w = theWorld($, on, { isRefused: true })
  expect((await $.tool.call(asked())).deny).toBe('Автономия: реши сам')
  expect(w.spawned).toEqual([])
})

test('the phone first: its answer goes back word for word, with no wait for the desk', async ($, on) => {
  const w = theWorld($, on)
  const call = $.tool.call(asked())
  await soon(() => w.spawned.length > 0)
  expect(w.spawned[0]!.argv[1]).toBe('--desk')
  expect(JSON.parse(w.spawned[0]!.input)).toEqual({ ...Q, task: 'demo' })
  w.answer(' Сам\n«решу» ')
  expect(((await call) as any).result.answers).toEqual({ [Q.question]: ' Сам\n«решу» ' })
})

test('the desk first: the question leaves the phone', async ($, on) => {
  const w = theWorld($, on)
  const call = $.tool.call(asked())
  await soon(() => w.spawned.length > 0)
  w.press()
  expect(((await call) as any).result.answers).toEqual(theDesk.answers)
  expect(w.ran.map(a => a.slice(1))).toEqual([['--withdraw', 'q-0000000a']])
})

test('the desk a moment after an answer that the phone holds: the phone was first', async ($, on) => {
  const w = theWorld($, on, { taken: true })
  const call = $.tool.call(asked())
  await soon(() => w.spawned.length > 0)
  w.press()
  expect(((await call) as any).result.answers).toEqual({ [Q.question]: 'Да (рекомендую)' })
})

test('no task named, or two questions: the window alone, as before', async ($, on) => {
  const w = theWorld($, on)
  w.press()
  for (const over of [{ metadata: undefined }, { metadata: { source: 'remember' } }, { questions: [Q, { ...Q, question: 'И ещё?' }] }]) expect(((await $.tool.call(asked(over))) as any).result).toEqual(theDesk)
  expect(w.spawned).toEqual([])
})
