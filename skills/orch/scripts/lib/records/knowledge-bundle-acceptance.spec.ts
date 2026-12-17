import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { main as render } from '../../../../../export-only-skills/content-preview/scripts/github-preview/generate.ts'
import { useIo } from '../../../../../export-only-skills/content-preview/scripts/io.ts'
import { main as approval, boardApproval } from '../../board/board-approval.ts'
import { main as knowledge } from '../../knowledge/knowledge-candidates.ts'
import { morning } from '../../night/night-log.ts'
import { inProcess } from '../../../tests/helpers/in-process.ts'
import { repoRunner } from '../../../tests/helpers/repo-git.ts'
import { applyPress } from '../../core/approvals.ts'
import { readApprovals, updateApprovals } from '../board/approvals.ts'
import { callCaptured, callCapturedAsync } from '../coordinator/captured-call.ts'
import { addCandidate, bundleStep, sendBundle, syncReplies, type SendDeps } from './knowledge.ts'
import { readKnowledgeState } from './knowledge-due.ts'

const date = '2026-12-17'
const now = new Date(date + 'T01:00:00Z')
const json = (result: unknown) => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '', timedOut: false })
callCaptured(() => 0, { timeoutMs: 1_000 })

test('아침 카드와 같은 날 추가 카드는 각 승인으로 임시 수신 저장소에 한 번씩 보낸다', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'knowledge-acceptance-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const sender = join(root, 'sender')
  const receiver = join(root, 'receiver')
  const receivingRun = 'run_receiver'
  const sendingRun = 'run_sender'
  for (const dir of [sender, receiver]) {
    mkdirSync(join(dir, '.git'), { recursive: true })
    mkdirSync(join(dir, '.orch/state/loop-runs'), { recursive: true })
    writeFileSync(join(dir, '.orch/board.json'), '{"items":[]}')
  }
  writeFileSync(join(sender, '.orch/config.json'), JSON.stringify({ knowledge: { repo: receiver } }))
  writeFileSync(join(receiver, '.orch/state/loop-runs', receivingRun + '.json'), JSON.stringify({ run: receivingRun, registered_at: now.toISOString(), specs_dir: null, coordinator_terminal: null }))
  let signal: object | null = null
  const result = await inProcess(
    async () => {
      const add = (topic: string, fact = topic + '의 사실') => addCandidate(sender, { date, layer: 'team', topic, fact, source: '실측 2026-12-17 가상 기록', from: '코디네이터', kind: '새 사실' }).id
      const run = (action: () => number | Promise<number>) => callCapturedAsync(action, { timeoutMs: 10_000 })
      const requests = join(receiver, '.orch/state/requests')
      const requestCount = () => (existsSync(requests) ? readdirSync(requests).filter((file) => /^R\d+\.json$/.test(file)).length : 0)
      const register = async (key: string, stdout: string, replace = false) => {
        const line = stdout.split('\n').find((text) => text.startsWith(`KNOWLEDGE-BUNDLE ${key} `))
        assert.ok(line, stdout)
        const file = line.split(' ')[2]
        const html = join(root, key + '.html')
        const errors: string[] = []
        const io = useIo({
          write: (_fd, value) => {
            errors.push(value)
          },
          spawnSync: ((command: string, args: string[]) => {
            assert.equal(command, process.execPath)
            assert.match(args[0], /korean-check.*check\.ts$/)
            return { pid: 0, output: [], stdout: '', stderr: '', status: 0, signal: null }
          }) as never,
        })
        try {
          assert.equal(render(['--md-file', file, '--title', '지식 묶음', '--out', html]), 0, errors.join('\n'))
        } finally {
          useIo(io)
        }
        const card = 'knowledge-' + key
        const result = await run(() => approval(['add', card, '--repo', sender, '--kind', 'post', '--run', sendingRun, '--title', '지식 묶음', '--preview', html, ...(replace ? ['--replace'] : [])]))
        assert.equal(result.code, 0, result.stderr)
        const version = Number(/ post (\d+)/.exec(result.stdout)?.[1])
        assert.ok(version > 0, result.stdout)
        return { card, version, markdown: readFileSync(file, 'utf8') }
      }
      const press = (card: string, version: number) => {
        const nonce = 'nonce-' + version
        updateApprovals(sender, (file, timestamp) => {
          const next = applyPress(file, { id: card, version, action: 'approve', origin: 'person', terminal: 'term_person', nonce, note: null }, timestamp)
          assert.ok('entry' in next)
          return { file: next.file, result: undefined }
        })
        signal = { from_handle: 'term_person', payload: { source: 'board-approval', action: 'approve', id: card, version, nonce } }
      }
      const send = (card: string, version: number, deps?: SendDeps, chat = false) => {
        const lines: string[] = []
        return sendBundle(sender, { card, version, now, run: sendingRun, out: (line) => lines.push(line), warn: () => {}, deps, chat }).then((code) => ({ code, lines }))
      }
      const prepare = (args: string[] = []) => run(() => knowledge(['bundle', '--repo', sender, ...args]))
      const a = add('아침 후보')
      const first = await run(() => morning(sender, { now }))
      assert.equal(first.code, 0)
      const one = await register(date, first.stdout)
      assert.match(one.markdown, /아침 후보/)
      press(one.card, one.version)
      const failed = await send(one.card, one.version, { deliver: () => ({ number: null, error: '실측용 전송 실패' }) })
      assert.deepEqual(failed, { code: 1, lines: ['KNOWLEDGE-SEND-FAIL 실측용 전송 실패'] })

      const b = add('오전 후보')
      const second = await prepare()
      assert.equal(second.code, 0, second.stderr)
      const two = await register(date + '-2', second.stdout)
      assert.match(two.markdown, /오전 후보/)
      assert.doesNotMatch(two.markdown, /아침 후보/)
      const wrong = await send(two.card, one.version)
      assert.equal(wrong.code, 1)
      assert.match(wrong.lines[0], /^APPROVAL-REJECT /)
      assert.equal(requestCount(), 0)
      const firstSent = await send(one.card, one.version)
      assert.deepEqual(firstSent, { code: 0, lines: ['KNOWLEDGE-SENT R1 1'] })

      assert.equal(add('오전 후보', '같은 후보에 새로 확인한 사실'), b)
      const thirdRender = await prepare(['--rebuild'])
      assert.equal(thirdRender.code, 0, thirdRender.stderr)
      const twoReplaced = await register(date + '-2', thirdRender.stdout, true)
      assert.equal(twoReplaced.card, two.card)
      assert.notEqual(twoReplaced.version, two.version)
      assert.match(twoReplaced.markdown, /같은 후보에 새로 확인한 사실/)
      const staleChat = await send(two.card, two.version, undefined, true)
      assert.equal(staleChat.code, 1)
      assert.match(staleChat.lines[0], /^APPROVAL-REJECT /)
      assert.equal(requestCount(), 1)

      press(two.card, twoReplaced.version)
      assert.equal(add('오전 후보', '승인한 본문에 없던 사실'), b)
      await assert.rejects(
        send(two.card, twoReplaced.version, {
          checkCard: async (card, version) => {
            const check = await boardApproval(['check', card, '--version', String(version), '--repo', sender], { timeoutMs: 10_000 })
            assert.equal(check.code, 0, check.stdout + check.stderr)
            throw new Error('승인 소비 직후 중단')
          },
        }),
        /승인 소비 직후 중단/,
      )
      const used = readApprovals(sender).entries.find((entry) => entry.id === two.card && entry.version === twoReplaced.version)
      assert.equal(used?.state, 'used')
      const nextMorning = await run(() => bundleStep(sender, { now: new Date('2026-12-17T21:00:00Z'), mode: 'morning' }))
      assert.equal(nextMorning.code, 0, nextMorning.stderr)
      assert.doesNotMatch(nextMorning.stdout, /KNOWLEDGE-BUNDLE /)
      assert.equal(readKnowledgeState(sender).days['2026-12-18'], undefined)
      rmSync(used!.preview!.path)
      const secondSent = await send(two.card, twoReplaced.version)
      assert.deepEqual(secondSent, { code: 0, lines: ['KNOWLEDGE-SENT R2 1'] })
      assert.deepEqual(await send(two.card, twoReplaced.version), { code: 0, lines: ['KNOWLEDGE-ALREADY-SENT R2'] })
      assert.equal(requestCount(), 2)
      const delivered = [1, 2].map((number) => JSON.parse(readFileSync(join(requests, `R${number}.json`), 'utf8')))
      assert.match(delivered[0].body, /아침 후보/)
      assert.doesNotMatch(delivered[0].body, /오전 후보/)
      assert.match(delivered[1].body, /오전 후보/)
      assert.doesNotMatch(delivered[1].body, /아침 후보|승인한 본문에 없던 사실/)
      assert.match(delivered[1].body, /같은 후보에 새로 확인한 사실/)
      assert.deepEqual(
        delivered.map((record) => record.from.run),
        [sendingRun, sendingRun],
      )
      assert.deepEqual(
        delivered.map((record) => record.delivery_id),
        [`${one.card}-${one.version}`, `${two.card}-${twoReplaced.version}`],
      )

      const c = add('오후 후보')
      const third = await prepare()
      assert.equal(third.code, 0, third.stderr)
      assert.match(third.stdout, new RegExp(`KNOWLEDGE-BUNDLE ${date}-3 `))
      const days = readKnowledgeState(sender).days
      assert.deepEqual(Object.keys(days[date].candidates), [a])
      assert.deepEqual(Object.keys(days[date + '-2'].candidates), [b])
      assert.ok(c in days[date + '-3'].candidates)
      assert.equal(a in days[date + '-3'].candidates, false)
      assert.equal(b in days[date + '-3'].candidates, false)

      const synced = syncReplies(sender, {
        now,
        to: receiver,
        query: ({ deliveryId }) =>
          deliveryId === delivered[1].delivery_id ? { ok: true, state: 'done', summary: `${b}\t넘김\t임시 반영`, reason: null } : { ok: true, state: 'accepted', summary: null, reason: null },
      })
      assert.match(synced.lines.join('\n'), /넘김: 임시 반영/)
      assert.equal(synced.waiting.get(1), 'accepted')
      t.diagnostic(
        JSON.stringify({
          date,
          cards: [one.card, two.card, 'knowledge-' + date + '-3'],
          versions: [one.version, two.version, twoReplaced.version],
          candidates: Object.fromEntries(Object.entries(days).map(([key, day]) => [key, Object.keys(day.candidates)])),
          attempts: [failed, wrong, staleChat, firstSent, secondSent],
          deliveryIds: delivered.map((record) => record.delivery_id),
          run: sendingRun,
          number: delivered.map((record) => record.number),
          replies: synced.lines,
        }),
      )
      return 0
    },
    {
      cwd: sender,
      now: now.getTime(),
      passOutput: true,
      env: { ORCH_DIR: undefined, ORCA: 'fake-orca', ORCA_TERMINAL_HANDLE: 'term_sender' },
      runner(argv, options, refuse) {
        if (argv[0] === 'git' && argv.includes('ls-files')) return { code: 1, stdout: '', stderr: '', timedOut: false }
        if (argv[0] !== 'fake-orca') return repoRunner(argv, options, refuse)
        const [section, action] = argv.slice(1)
        if (section === 'terminal' && action === 'list') return json({ terminals: [{ handle: 'term_receiver', agentIdentity: 'claude', connected: true }] })
        if (section !== 'orchestration') return refuse(argv, options)
        if (action === 'run-list') return json({ runs: [{ id: receivingRun, coordinator_handle: 'term_receiver' }] })
        if (action === 'worker-list') return json({ workers: [], scope: { source: 'all' }, page: {} })
        if (action === 'inbox') return json({ messages: signal ? [signal] : [] })
        if (action === 'send') return json({ message: { id: 'msg_test' } })
        return refuse(argv, options)
      },
    },
  )
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(result.spawned, [])
})
