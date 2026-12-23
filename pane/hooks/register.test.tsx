import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'the-plan', component: 'Pane', requestId: 'the-plan',
  props: { title: 'План Tommos', isFocused: true, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 60 }, view: {} },
} as const
const steps = [{ label: 'один', done: true }, { label: 'два', done: false }, { label: 'три', done: false }]
const TASKS = JSON.stringify([
  { id: 'a', title: 'Первая', status: 'running', note: 'заметка а', source: '', explain: 'Просто.\nИ ясно.', steps, prs: [7, 8] },
  { id: 'b', title: 'Вторая', status: 'new', note: '', source: '' },
  { id: 'd', title: 'Четвёртая', status: 'new', note: '', source: '', asks: ['Какой порог'], left: ['Фронт: картинка', 'Ждёт: ответ Саши'] },
  { id: 'e', title: 'Пятая', status: 'blocked', note: '', source: '', asks: ['Тойто: две правки цены'] },
  { id: 'f', title: 'Шестая', status: 'blocked', note: '', source: '', asks: ['Фронт чинит кнопку', { text: 'Подключить Stripe' }, { text: 'Старый вопрос', doneAt: '1970-01-01T00:00:00.000Z' }] },
  { id: 'g', title: 'Седьмая', status: 'running', note: '', source: '' },
  { id: 'h', title: 'Восьмая', status: 'blocked', note: '', source: '', left: ['Ждёт: Юра, какой порог брать'] },
  { id: 'c', title: 'Третья', status: 'done', note: '', source: '', check: 'Откройте страницу.' },
])
const QUESTIONS = JSON.stringify([{ id: 'q-0000000a', task: 'g', question: 'Берём А?', state: 'open' }, { id: 'q-0000000b', task: 'b', question: 'Снятый?', state: 'withdrawn' }, { id: 'q-0000000c', task: 'e', question: 'Отвеченный?', state: 'answered' }])
const LIVE = { at: '1970-01-01T00:00:00.000Z', ok: true, tasks: { a: { working: true, now: [{ text: 'тесты #7', since: '1970-01-01T00:00:00.000Z' }], waits: [], steps: [steps[0], { label: 'два', done: false, runs: true }, steps[2]] } } }

for (const surface of ['terminal', 'desktop'] as const) {
  test('approve, order, pause, start and drop on ' + surface, async ($, on) => {
    const files = new Map<string, string>([['tasks', TASKS], ['questions', QUESTIONS]])
    const key = (p: string) => (p.endsWith('tasks.json') ? 'tasks' : p.endsWith('questions.json') ? 'questions' : 'approvals')
    const approvals = () => JSON.parse(files.get('approvals')!) as { approved: string[]; paused: string[]; started: string[]; checked: string[] }
    on('fs.read', (_, e) => ({ value: files.get(key(e.path))! }))
    on('fs.exists', (_, e) => ({ value: files.has(key(e.path)) }))
    on('fs.write', (_, e) => { files.set(key(e.path), e.text); return { value: undefined } })
    const prompts: string[] = []
    on('prompt.submit', (_, e) => { prompts.push(e.text); return { text: e.text } as never })
    on('process.run', () => ({ value: { exitCode: 0, stdout: JSON.stringify(LIVE), stderr: '' } }))
    on('clock.every', () => ({ value: undefined }))
    on('clock.after', () => new Promise(() => {}))
    on('clock.now', () => ({ value: 0 }))
    on('command.register', () => ({ value: { command: 'tommos-plan' } }))
    on('ui.open', () => ({ value: { isPlaced: true } }))
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    await $.session.start({ cwd: '/', surface, isInteractive: true })
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /Ждёт вашего утверждения \(7\)/ })).toBeTruthy()
    // Pause and start stand only under an approved task.
    await ui.press({ key: 'open-a' })
    expect(await ui.find({ type: 'Button', key: 'pause-a' })).toBeFalsy()
    expect(await ui.find({ type: 'Button', key: 'start-a' })).toBeFalsy()
    await ui.press({ key: 'yes-a' })
    for (const id of ['b', 'd']) { await ui.press({ key: 'open-' + id }); await ui.press({ key: 'yes-' + id }) }
    expect(approvals().approved).toEqual(['a', 'b', 'd'])
    // A task that works says what runs; its running step stands in the bar. Its pull requests are read in its opened row.
    await ui.press({ key: 'open-a' })
    expect(await ui.find({ type: 'Text', text: /#7 #8/ })).toBeTruthy()
    await ui.press({ key: 'open-d' })
    expect(await ui.find({ type: 'Text', text: /тесты #7|работает/ })).toBeFalsy()
    expect(await ui.find({ type: 'Text', text: /1\/3/ })).toBeTruthy()
    // A task that waits for a decision is red and asks it by a press.
    expect(await ui.find({ type: 'Text', text: /^Четвёртая$/, props: { color: 'red' } } as never)).toBeTruthy()
    const before = prompts.length
    await ui.press({ key: 'decide-d' })
    expect(prompts.slice(before).join()).toMatch(/Задать вопрос.*Какой порог/)
    expect(await ui.find({ type: 'Button', key: 'decide-b' })).toBeFalsy()
    // 23 Dec 2026: an ask that begins with another's name waits for that one: its row says whom, with no red and no button.
    expect(await ui.find({ type: 'Text', text: /^ *Ждёт: Тойто — две правки цены$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^Пятая$/, props: { color: 'red' } } as never)).toBeFalsy()
    await ui.press({ key: 'open-e' })
    expect(await ui.find({ type: 'Button', key: 'tell-e' })).toBeTruthy()
    expect(await ui.find({ type: 'Button', key: 'decide-e' })).toBeFalsy()
    await ui.press({ key: 'open-b' })
    expect(await ui.find({ type: 'Button', key: 'decide-b' })).toBeFalsy()
    // His ask beside another's: the order to the lead names his alone. An ask closed by its proof is not said.
    await ui.press({ key: 'open-f' })
    await ui.press({ key: 'decide-f' })
    expect(prompts.at(-1)).toMatch(/первый из: Подключить Stripe\.$/)
    // A line «Ждёт: Юра …» brings it too (his words of 9 Dec 19:55); the order names the words after his name.
    await ui.press({ key: 'open-h' })
    expect((await ui.find({ type: 'Button', key: 'decide-h' }))?.text).toBe('Задать вопрос')
    await ui.press({ key: 'decide-h' })
    expect(prompts.at(-1)).toMatch(/первый из: какой порог брать\.$/)
    // An open question of the task in questions.json brings the button too.
    await ui.press({ key: 'open-g' })
    // The same words as on the phone: a question that stands is answered, one that does not yet is asked (23 Dec 2026).
    expect((await ui.find({ type: 'Button', key: 'decide-g' }))?.text).toBe('Ответить на вопрос')
    await ui.press({ key: 'decide-g' })
    expect(prompts.at(-1)).toContain('нажал «Ответить на вопрос»')
    expect(prompts.at(-1)).toContain('«Берём А?» (q-0000000a, уже стоит в Meander)')
    await ui.press({ key: 'open-d' })
    // The third waits for its turn and can be started; a task in the turn can be put on Hold.
    expect(await ui.find({ type: 'Button', key: 'open-d' })).toBeTruthy()
    await ui.press({ key: 'start-d' })
    expect(approvals().started).toEqual(['d'])
    expect((await ui.find({ type: 'Button', key: 'pause-d' }))?.text).toBe('Hold')
    expect(await ui.find({ type: 'Text', text: /Hold \(0\)/ })).toBeTruthy()
    // Yura, 16 Dec 2026: a held task leaves the order for the group «Hold», with what it waits for and «Запуск».
    await ui.press({ key: 'pause-d' })
    expect(approvals()).toMatchObject({ paused: ['d'], started: [] })
    expect(await ui.find({ type: 'Text', text: /Утверждено \(2\)/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /Hold \(1\)/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /Ждёт: ответ Саши/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /Фронт: картинка/ })).toBeFalsy()
    expect(await ui.find({ type: 'Text', text: /⏸|ПАУЗА/ })).toBeFalsy()
    expect(await ui.find({ type: 'Button', key: 'yes-d' })).toBeFalsy()
    expect(await ui.find({ type: 'Button', key: 'no-d' })).toBeFalsy()
    await ui.press({ key: 'start-d' })
    expect(approvals()).toMatchObject({ paused: [], started: ['d'] })
    expect(await ui.find({ type: 'Text', text: /Утверждено \(3\)/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /Hold \(0\)/ })).toBeTruthy()
    await ui.press({ key: 'open-a' })
    await ui.press({ key: 'tell-a' })
    expect(await ui.find({ type: 'Text', text: /И ясно/ })).toBeTruthy()
    await ui.press({ key: 'open-b' })
    await ui.press({ key: 'up-b' })
    expect(approvals().approved).toEqual(['b', 'a', 'd'])
    await ui.press({ key: 'no-b' })
    expect(approvals().approved).toEqual(['a', 'd'])
    // A finished task waits for the person's check.
    expect(await ui.find({ type: 'Text', text: /Готово, проверяй \(1\)/ })).toBeTruthy()
    await ui.press({ key: 'open-c' })
    expect(await ui.find({ type: 'Button', key: 'tell-c' })).toBeFalsy()
    await ui.press({ key: 'how-c' })
    expect(await ui.find({ type: 'Text', text: /Откройте страницу/ })).toBeTruthy()
    await ui.press({ key: 'works-c' })
    expect(approvals().checked).toEqual(['c'])
    expect(await ui.find({ type: 'Text', text: /Завершено \(1\)/ })).toBeTruthy()
    expect(files.get('tasks')).toBe(TASKS)
    await ui.unmount()
  })
}
