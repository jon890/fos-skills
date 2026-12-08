import { expect, test } from 'claude-code/testing'

const NOW = Date.parse('2026-12-08T11:00:00Z')
const APPROVALS = '/repo/.orch/state/approvals.json'
const PANE = {
  plugin: 'fos-skills', component: 'Pane', requestId: 'work-board', surface: 'terminal',
  props: { title: '작업 현황', isFocused: false, bodyColumns: 50, placement: 'dock', scroll: { offset: 0, bodyRows: 90 }, view: {} },
} as const
const row = (id: string, step: string) => ({
  role: 'impl', status: 'working', dispatch: id, worktree: 'tree-' + id,
  'feature-steps': step, at: '2026-12-08T10:00:00Z',
})
const BOARD = JSON.stringify({ items: [
  { id: 'a', title: '첫 항목', status: 'doing', details: ['1. 준비', '2. 스펙', '3. 개발', '4. 확인'],
    workers: [row('spec', '2'), row('dev', '3'), row('check', '4')] },
  { id: 'b', title: '둘째 항목', status: 'doing', details: ['1. 다른 단계'], workers: [row('idle', '1')] },
] })
const question = {
  id: 'q', thread_id: 'q', type: 'question', run_id: 'run', to_handle: 'run:run', from_handle: 'dispatch:dev',
}
const answer = { ...question, id: 'reply', type: 'status', to_handle: 'dispatch:dev', from_handle: 'run:run' }
const ok = (value: unknown) => ({ value: { exitCode: 0, stderr: '', stdout: JSON.stringify(value) } })
const text = (value: string) => ({ value: { exitCode: 0, stderr: '', stdout: value } })
const failure = { value: { exitCode: 1, stderr: '터미널이 닫혔어요', stdout: '' } }

async function start($, on, motion = false, board = BOARD) {
  const state = { question: true, answered: true, approved: false, done: false, broken: false, closed: false,
    queue: 'direct' as 'direct' | 'inferred' | 'failed' }
  const toasts: string[] = []
  const switches: string[][] = []
  const calls: string[][] = []
  let rendersScheduled = 0
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('clock.now', () => ({ value: NOW }))
  // 주기 타이머를 즉시 반환하면 모의 시계에서 45초 조회가 계속 실행된다.
  on('clock.every', () => new Promise(() => {}))
  on('clock.after', async (_, e) => {
    if (Object.values(e).includes(700)) {
      rendersScheduled++
      await new Promise((resolve) => setTimeout(resolve, 700))
    }
    return { value: undefined }
  })
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', (_, e) => { toasts.push(e.text); return { value: undefined } })
  on('fs.exists', (_, e) => ({ value: e.path === APPROVALS || e.path === '/repo/.omc/board.json' }))
  on('fs.read', (_, e) => ({ value: e.path === APPROVALS ? JSON.stringify({ entries: [{
    id: 'decision-q', state: state.approved ? 'approved' : 'open', version: 1, title: '결정 확인', kind: 'spec', run: 'run',
  }] }) : board }))
  on('process.run', (_, e) => {
    const argv = e.argv
    calls.push(argv)
    if (argv[0] === 'git') return text('/repo/.git')
    if (argv[1] === '-p') return text(motion ? 'motion' : 'static')
    if (argv[2]?.endsWith('/board-queries/board-approvals.ts')) return text(APPROVALS)
    if (argv[2]?.endsWith('/bin/approvals.ts')) return ok({ worker: false })
    if (argv[2]?.endsWith('/bin/gate-activity.ts')) return ok([])
    if (argv[2]?.endsWith('/bin/merge-queue.ts')) return state.queue === 'failed' ? failure : ok({
      enabled: true, running: true, error: null,
      prs: { 41: { place: 'turn', reason: '체크 대기' }, 42: { place: 'turn', reason: '머지' }, 43: { place: 'queued', rank: 2 } },
      ...(state.queue === 'direct' ? { activePrs: [41, 42] } : {}),
    })
    if (argv.includes('run-current')) return ok({ result: { run: { id: 'run' } } })
    if (argv.includes('worker-list')) return state.broken ? failure : ok({ result: { workers: ['spec', 'dev', 'check', 'idle'].map((id) => ({
      dispatchId: id, dispatchStatus: 'dispatched', workerState: 'ready', agentTerminalHandle: 'term_' + id,
      resource: { worktreeId: 'repo::tree-' + id },
      projection: { host: { id: 'local' }, evidence: { liveStatus: 'fresh' }, liveness: { verdict: 'live' },
        stage: { activity: id === 'idle' || id === 'check' || state.done ? 'done' : 'working' } },
    })) } })
    if (argv.includes('check')) return ok({ messages: state.question ? [question] : [] })
    if (argv.includes('inbox')) return ok({ messages: state.answered ? [answer] : [] })
    if (argv[1] === 'terminal' && argv[2] === 'list') return ok({ ok: true, result: { terminals: ['spec', 'dev', 'check'].map((id) => ({
      handle: 'term_' + id, executionHostId: 'local', connected: !(state.closed && id === 'spec'), orphaned: false,
      lastOutputAt: id === 'check' ? null : NOW - 180_000,
    })) } })
    if (argv[1] === 'terminal' && argv[2] === 'switch') {
      switches.push(argv)
      return ok({ ok: true, result: { navigated: !state.closed } })
    }
    return failure
  })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'board' })
  return { state, toasts, switches, calls, scheduled: () => rendersScheduled }
}

async function waitFor<T>(read: () => Promise<T>, ready: (value: T) => boolean) {
  const until = Date.now() + 3000
  let value = await read()
  while (!ready(value) && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    value = await read()
  }
  return value
}

type Node = { props: { key?: string }; children: (Node | string)[] }
const visibleText = (node: Node | string | undefined): string =>
  typeof node === 'string' ? node : node?.children?.map(visibleText).join('') || ''

test('접힌 좁은 보드에서 실제 활동과 답변 대기를 구분하고 두 단추가 같은 터미널로 이동한다', async ($, on) => {
  const { state, switches, toasts, scheduled } = await start($, on)
  const ui = await $.ui.mount(PANE)
  const item = (id: string) => ui.find({ type: 'Box', key: 'item-' + id })
  const first = await waitFor(() => item('a'), (node) => visibleText(node).includes('답 기다림') && visibleText(node).includes('작업 중'))
  expect(visibleText(first.children.find((child) => child.props.key === 'head'))).toContain('● 작업 중')
  expect(visibleText(await item('b'))).not.toContain('작업 중')
  expect(visibleText(await ui.find({ type: 'Box', key: 'a-activity-1' }))).toContain('스펙● 작업 중')
  expect(visibleText(await ui.find({ type: 'Box', key: 'a-activity-2' }))).toContain('개발답 기다림')
  expect(visibleText(first)).toContain('남은\u00a0단계\u00a01개')
  expect(scheduled()).toBe(0)
  expect(visibleText(first)).toContain('3분 전')
  expect(await ui.find({ type: 'Button', key: 'terminal-open-a-activity-2' })).toBeUndefined()
  await ui.press({ key: 'terminal-open-a-activity-1' })
  await ui.press({ key: 'terminal-open-a-w-0' })
  expect(switches).toEqual(Array.from({ length: 2 }, () => ['orca', 'terminal', 'switch', '--terminal', 'term_spec', '--environment', 'local', '--json']))
  expect((await ui.find({ type: 'Button', key: 'terminal-open-a-w-1' })).props.label).toBe('터미널 이동')
  state.closed = true
  await ui.press({ key: 'terminal-open-a-w-0' })
  expect(toasts.at(-1)).toContain('터미널로 이동하지 못했어요')
  await waitFor(() => ui.find({ type: 'Button', key: 'terminal-open-a-w-0' }), (button) => !button)
  expect(await ui.find({ type: 'Button', key: 'terminal-open-a-w-0' })).toBeUndefined()
  expect(visibleText(await item('a'))).toContain('작업 중')
  await ui.unmount()
})

test('움직임을 켜면 작업 중인 보드에서만 다음 화면 그리기를 예약한다', async ($, on) => {
  const { scheduled, calls } = await start($, on, true)
  expect(scheduled()).toBe(0)
  const ui = await $.ui.mount(PANE)
  await waitFor(() => ui.find({ type: 'Text', text: /작업 중/ }), Boolean)
  expect(scheduled()).toBe(1)
  const terminalReads = () => calls.filter((args) => args[1] === 'terminal' && args[2] === 'list').length
  const reads = terminalReads()
  expect(await waitFor(() => ui.find({ type: 'Text', text: '◦ 작업 중' }), Boolean)).toBeTruthy()
  expect(terminalReads()).toBe(reads)
  await ui.unmount()
})

test('사용자가 답하면 두 단계가 함께 일하고 워커 조회가 끊기면 이전 표시가 사라진다', async ($, on) => {
  const { state } = await start($, on)
  const ui = await $.ui.mount(PANE)
  const item = () => ui.find({ type: 'Box', key: 'item-a' })
  expect(visibleText(await waitFor(item, (node) => visibleText(node).includes('답 기다림')))).toContain('답 기다림')
  state.approved = true
  await $.command.run({ command: 'board' })
  const dev = () => ui.find({ type: 'Box', key: 'a-activity-2' })
  expect(visibleText(await waitFor(dev, (node) => visibleText(node).includes('작업 중')))).toContain('개발● 작업 중')
  expect(visibleText(await ui.find({ type: 'Box', key: 'a-activity-1' }))).toContain('스펙● 작업 중')
  state.broken = true
  await $.command.run({ command: 'board' })
  expect(visibleText(await waitFor(item, (node) => !visibleText(node).includes('작업 중')))).not.toContain('작업 중')
  expect(await ui.find({ type: 'Button', key: 'terminal-open-a-w-0' })).toBeUndefined()
  await ui.unmount()
})

test('직접 확인한 머지 차례만 접힌 보드에 보이고 다음 조회에서 확인하지 못하면 사라진다', async ($, on) => {
  const [first] = JSON.parse(BOARD).items
  const queueItem = (id: string, pr: number) => ({
    id, title: id, pr, status: 'doing', stages: 'merge=2', details: ['1. 준비', '2. 머지', '3. 확인'],
  })
  const board = JSON.stringify({ items: [
    { ...first, pr: 41, stages: 'merge=2' }, queueItem('workerless', 42), queueItem('waiting', 43),
  ] })
  const { state, scheduled } = await start($, on, false, board)
  const ui = await $.ui.mount(PANE)
  const item = (id: string) => ui.find({ type: 'Box', key: 'item-' + id })
  const workerless = () => item('workerless')
  const direct = await waitFor(workerless, (node) => visibleText(node).includes('작업 중'))
  expect(visibleText(direct.children.find((child) => child.props.key === 'head'))).toContain('● 작업 중')
  expect(visibleText(direct).match(/머지/g)).toHaveLength(1)
  expect(visibleText(await ui.find({ type: 'Box', key: 'workerless-activity-1' }))).toContain('머지● 작업 중')
  expect(visibleText(await item('waiting'))).not.toContain('작업 중')
  expect(visibleText(await item('a'))).toContain('개발답 기다림')
  expect(await ui.find({ type: 'Button', key: 'terminal-open-a-activity-1' })).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'terminal-open-a-w-0' })).toBeTruthy()
  expect(await ui.find({ type: 'Button', key: 'terminal-open-workerless-activity-1' })).toBeUndefined()
  expect(scheduled()).toBe(0)

  state.queue = 'inferred'
  await $.command.run({ command: 'board' })
  expect(visibleText(await waitFor(workerless, (node) => !visibleText(node).includes('작업 중')))).not.toContain('작업 중')
  expect(await ui.find({ type: 'Button', key: 'terminal-open-a-activity-1' })).toBeTruthy()

  state.queue = 'direct'
  state.broken = true
  await $.command.run({ command: 'board' })
  expect(visibleText(await waitFor(workerless, (node) => visibleText(node).includes('작업 중')))).toContain('작업 중')
  state.queue = 'failed'
  await $.command.run({ command: 'board' })
  expect(visibleText(await waitFor(workerless, (node) => !visibleText(node).includes('작업 중')))).not.toContain('작업 중')
  await ui.unmount()
})
