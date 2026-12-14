// 승인된 지식 묶음 보내기(lib/records/knowledge.ts 의 sendBundle)와 보낸 결과 읽기(syncReplies)를 본다(스펙 REQ9, REQ10).
// 임시 git 저장소의 .orch 를 쓰고 카드 확인, 받는 메인 확인, 요청 보내기, 회신 조회는 가짜 함수로 바꾼다. 실제 맥락 저장소로 보내지 않는다.

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { addCandidate, bundleStep, type Deliver, type ReplyQuery, sendBundle, type SendDeps, setStatus } from './knowledge.ts'
import { bundleDue, readKnowledgeState } from './knowledge-due.ts'
import { fakeBin } from '../../../tests/fixtures/fake-bin.ts'

const SCRIPT = fileURLToPath(new URL('../../knowledge/knowledge-candidates.ts', import.meta.url))
const NOW = new Date('2026-12-12T01:00:00Z')
const CARD = 'knowledge-2026-12-12'
let sandbox: string
let repo: string
let context: string
const savedOrchDir = process.env.ORCH_DIR

function git(cwd: string, ...args: string[]) {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args], { cwd, stdio: 'pipe' })
}

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'knowledge-send-')))
  repo = join(sandbox, 'repo')
  context = join(sandbox, 'context-docs')
  for (const dir of [repo, context]) {
    mkdirSync(dir)
    git(dir, 'init', '-q')
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'init')
  }
  delete process.env.ORCH_DIR
  mkdirSync(join(repo, '.orch'), { recursive: true })
  writeFileSync(join(repo, '.orch', 'config.json'), JSON.stringify({ knowledge: { repo: context } }))
})
afterEach(() => {
  if (savedOrchDir === undefined) delete process.env.ORCH_DIR
  else process.env.ORCH_DIR = savedOrchDir
  rmSync(sandbox, { recursive: true, force: true })
})

function add(topic: string, more: { repoDoc?: string; fact?: string; source?: string } = {}) {
  const r = addCandidate(repo, {
    layer: 'team',
    topic,
    fact: more.fact ?? `${topic} 사실`,
    source: more.source ?? '실측 2026-12-12, 가짜 명령',
    kind: more.repoDoc ? '저장소 문서' : '새 사실',
    repoDoc: more.repoDoc,
    from: '코디네이터',
    date: '2026-12-11',
  })
  return r.id
}

function bundle(query?: ReplyQuery, now = NOW) {
  const lines: string[] = []
  bundleStep(repo, { now, out: (l) => lines.push(l), warn: () => {}, deps: { query } })
  return lines
}

function status(id: string): string {
  return /^상태: (.*)$/m.exec(readFileSync(join(repo, '.orch/knowledge', `${id}.md`), 'utf8'))?.[1] ?? ''
}

type Calls = { checks: number; delivers: Array<Parameters<Deliver>[0]>; cancels: string[] }

function deps(over: Partial<SendDeps> & { number?: number | null; error?: string | null } = {}): { deps: SendDeps; calls: Calls } {
  const calls: Calls = { checks: 0, delivers: [], cancels: [] }
  return {
    calls,
    deps: {
      contextDir: () => context,
      findMain: over.findMain ?? (() => 'main'),
      checkCard: over.checkCard ?? (() => (calls.checks++, { ok: true })),
      cancelCard: (card) => calls.cancels.push(card),
      deliver: over.deliver ?? ((q) => (calls.delivers.push(q), { number: over.number === undefined ? 12 : over.number, error: over.error ?? null })),
    },
  }
}

async function send(d: SendDeps, more: { version?: number; chat?: boolean; direct?: boolean; run?: string } = {}) {
  const lines: string[] = []
  const code = await sendBundle(repo, {
    card: CARD,
    version: more.chat ? undefined : (more.version ?? 3),
    chat: more.chat,
    direct: more.direct,
    run: more.run ?? 'run-a',
    out: (l) => lines.push(l),
    warn: () => {},
    deps: d,
  })
  return { code, lines }
}

describe('보내기', () => {
  test('승인된 카드면 빼지 않은 새 사실 후보만 요청 하나로 보내고 보냄: R<번호> 로 바꾼다. 저장소 문서 후보는 본문에 없다', async () => {
    const a = add('배포 절차')
    const b = add('휴가 신청')
    const doc = add('문서 규칙', { repoDoc: 'docs/x.md' })
    bundle()
    setStatus(repo, b, '뺌', '사용자가 뺐다')
    const { deps: d, calls } = deps()
    const { code, lines } = await send(d)
    assert.equal(code, 0)
    assert.deepEqual(lines, ['KNOWLEDGE-SENT R12 1'])
    assert.equal(calls.delivers.length, 1)
    assert.equal(calls.delivers[0].deliveryId, 'knowledge-2026-12-12-3')
    assert.equal(calls.delivers[0].title, '지식 묶음 2026-12-12')
    const body = readFileSync(calls.delivers[0].bodyFile, 'utf8')
    assert.match(body, new RegExp(`### ${a}\\n\\n종류: 새 사실\\n제안 층: team\\n주제: 배포 절차\\n겹침: `))
    assert.doesNotMatch(body, new RegExp(`${b}|${doc}|문서 규칙`))
    assert.match(body, /<후보 id>\t넘김\t<PR 주소>/)
    assert.match(status(a), /^보냄: R12 \d{4}-\d{2}-\d{2}$/)
    assert.match(status(doc), /^후보$/)
  })

  test('카드 확인이 거절되면 요청을 보내지 않고 후보와 진행 표시가 그대로다', async () => {
    const a = add('배포 절차')
    bundle()
    for (const reason of ['아직 누르지 않음', '고쳐 달라']) {
      const { deps: d, calls } = deps({ checkCard: () => ({ ok: false, reason }) })
      const { code, lines } = await send(d)
      assert.equal(code, 1)
      assert.deepEqual(lines, [`APPROVAL-REJECT ${reason}`])
      assert.equal(calls.delivers.length, 0)
    }
    assert.equal(status(a), '후보')
    assert.equal(readKnowledgeState(repo).days['2026-12-12'].approved, null)
  })

  test('받는 메인이 없으면 카드를 확인하지 않고 KNOWLEDGE-NO-MAIN 과 0 으로 끝난다', async () => {
    add('배포 절차')
    bundle()
    const { deps: d, calls } = deps({ findMain: () => 'none' })
    const { code, lines } = await send(d)
    assert.equal(code, 0)
    assert.deepEqual(lines, [`KNOWLEDGE-NO-MAIN ${context}`])
    assert.equal(calls.checks, 0)
    assert.equal(calls.delivers.length, 0)
  })

  test('채팅 승인은 카드를 닫고 전송 ID 끝이 chat 이다', async () => {
    add('배포 절차')
    bundle()
    const { deps: d, calls } = deps()
    assert.equal((await send(d, { chat: true })).code, 0)
    assert.deepEqual(calls.cancels, [CARD])
    assert.equal(calls.checks, 0)
    assert.equal(calls.delivers[0].deliveryId, 'knowledge-2026-12-12-chat')
  })

  test('묶은 뒤 같은 주제에 더해진 사실 줄은 보내지 않고 이전 칸을 단 새 후보 파일로 남긴다', async () => {
    const a = add('배포 절차')
    bundle()
    add('배포 절차', { fact: '승인 뒤 알게 된 사실' })
    const { deps: d, calls } = deps()
    await send(d)
    const body = readFileSync(calls.delivers[0].bodyFile, 'utf8')
    assert.doesNotMatch(body, /승인 뒤 알게 된 사실/)
    const files = readdirSync(join(repo, '.orch/knowledge')).filter((n) => n.endsWith('.md') && n !== `${a}.md`)
    assert.equal(files.length, 1)
    const split = readFileSync(join(repo, '.orch/knowledge', files[0]), 'utf8')
    assert.match(split, /^상태: 후보$/m)
    assert.match(split, new RegExp(`^이전: ${a}$`, 'm'))
    assert.match(split, /승인 뒤 알게 된 사실/)
    assert.doesNotMatch(readFileSync(join(repo, '.orch/knowledge', `${a}.md`), 'utf8'), /승인 뒤 알게 된 사실/)
  })

  test('요청을 보내는 동안 같은 주제에 더해진 사실은 보냄이 되지 않고 새 후보 파일로 남는다', async () => {
    const a = add('배포 절차')
    bundle()
    const d = deps({
      deliver: () => {
        add('배포 절차', { fact: '보내는 동안 알게 된 사실' })
        return { number: 12, error: null }
      },
    }).deps
    assert.equal((await send(d)).code, 0)
    assert.match(status(a), /^보냄: R12 /)
    assert.doesNotMatch(readFileSync(join(repo, '.orch/knowledge', `${a}.md`), 'utf8'), /보내는 동안 알게 된 사실/)
    const others = readdirSync(join(repo, '.orch/knowledge')).filter((n) => n.endsWith('.md') && n !== `${a}.md`)
    assert.equal(others.length, 1)
    const split = readFileSync(join(repo, '.orch/knowledge', others[0]), 'utf8')
    assert.match(split, /^상태: 후보$/m)
    assert.match(split, /보내는 동안 알게 된 사실/)
  })

  test('요청 번호 없이 실패하면 후보를 그대로 두고, 다시 부르면 카드를 다시 확인하지 않고 처음 Run 과 같은 전송 ID 로 보낸다', async () => {
    const a = add('배포 절차')
    bundle()
    const failed = deps({ number: null, error: 'REQUEST-REPO-FAIL 저장소를 찾지 못했다' })
    assert.deepEqual(await send(failed.deps, { run: 'run-a' }), { code: 1, lines: ['KNOWLEDGE-SEND-FAIL REQUEST-REPO-FAIL 저장소를 찾지 못했다'] })
    assert.equal(status(a), '후보')
    const again = deps()
    assert.equal((await send(again.deps, { run: 'run-b' })).code, 0)
    assert.equal(again.calls.checks, 0)
    assert.equal(again.calls.delivers[0].run, 'run-a')
    assert.equal(again.calls.delivers[0].deliveryId, failed.calls.delivers[0].deliveryId)
    assert.deepEqual((await send(deps().deps)).lines, ['KNOWLEDGE-ALREADY-SENT R12'])
  })

  test('요청 번호가 남은 알림 거절은 보냄으로 바꾸고 회신을 기다린다', async () => {
    const a = add('배포 절차')
    bundle()
    const { code } = await send(deps({ number: 5, error: 'REQUEST-SEND-FAIL offline' }).deps)
    assert.equal(code, 0)
    assert.match(status(a), /^보냄: R5 /)
  })

  test('--direct 는 받는 메인 없이 보낼 본문만 만들고 보냄: 직접 으로 바꾼다. 다시 부르면 보낼 후보가 없어 실패하고, 그 뒤 set 으로 넘김을 적는다', async () => {
    const a = add('배포 절차')
    bundle()
    const { deps: d, calls } = deps({ findMain: () => assert.fail('메인을 찾으면 안 된다') })
    const { code, lines } = await send(d, { direct: true })
    assert.equal(code, 0)
    assert.match(lines[0], /^KNOWLEDGE-DIRECT .*send\.md$/)
    assert.equal(calls.delivers.length, 0)
    assert.match(status(a), /^보냄: 직접 /)
    const again = await send(deps().deps, { direct: true })
    assert.deepEqual([again.code, again.lines[0]?.split(' ')[0]], [1, 'KNOWLEDGE-SEND-FAIL'])
    assert.equal(setStatus(repo, a, '넘김', 'https://example.invalid/pr/2').ok, true)
  })
})

describe('보낸 결과 읽기', () => {
  async function sent(): Promise<string[]> {
    const ids = [add('가'), add('나'), add('다')]
    bundle()
    await send(deps().deps)
    return ids
  }
  const reply =
    (state: string, summary: string | null, reason: string | null = null): ReplyQuery =>
    () => ({ ok: true, state, reason, summary })
  const next = new Date('2026-12-13T01:00:00Z')

  test('완료 회신의 줄대로 넘김과 뺌이 되고, 줄이 없는 후보는 회신 꼴 다름으로 남는다', async () => {
    const [a, b, c] = await sent()
    const lines = bundle(reply('done', `${a}\t넘김\thttps://example.invalid/pr/9\n${b}\t뺌\t이미 있는 쪽`), next)
    assert.equal(status(a), '넘김: https://example.invalid/pr/9')
    assert.equal(status(b), '뺌: 이미 있는 쪽')
    assert.match(status(c), /^보냄: R12/)
    assert.ok(lines.includes('KNOWLEDGE-REPLY-MISMATCH R12 1'), lines.join('\n'))
  })

  test('요약이 빈 완료는 상태를 바꾸지 않고 묶을 후보가 없어도 KNOWLEDGE-REPLY-MISMATCH 를 낸다', async () => {
    const ids = await sent()
    assert.deepEqual(bundle(reply('done', null), next), ['KNOWLEDGE-REPLY-MISMATCH R12 3'])
    for (const id of ids) assert.match(status(id), /^보냄: R12/)
  })

  test('실패 회신에서 줄이 없는 후보는 후보로 돌아가 메모가 남고 다음 묶음에 다시 들어간다', async () => {
    const [a] = await sent()
    const lines = bundle(reply('failed', null, '받는 쪽 검사 실패'), next)
    assert.equal(status(a), '후보')
    assert.match(readFileSync(join(repo, '.orch/knowledge', `${a}.md`), 'utf8'), /  - 메모: 보낸 요청이 실패했다: 받는 쪽 검사 실패/)
    assert.ok(
      lines.some((l) => l.startsWith('KNOWLEDGE-BUNDLE 2026-12-13 ')),
      lines.join('\n'),
    )
  })

  test('거절 회신은 줄이 없는 후보를 모두 뺌과 거절 이유로 바꾼다', async () => {
    const ids = await sent()
    bundle(reply('rejected', null, '범위 밖'), next)
    for (const id of ids) assert.equal(status(id), '뺌: 범위 밖')
  })

  test('열린 요청과 조회 실패는 상태를 바꾸지 않고, 조회 실패는 KNOWLEDGE-REPLY-UNKNOWN 을 낸다', async () => {
    const [a] = await sent()
    assert.deepEqual(bundle(reply('held', null), next), [])
    assert.match(status(a), /^보냄: R12/)
    const failed: ReplyQuery = () => ({ ok: false, error: '조회 시간 초과' })
    assert.deepEqual(bundle(failed, new Date('2026-12-14T01:00:00Z')), ['KNOWLEDGE-REPLY-UNKNOWN R12 조회 시간 초과'])
  })

  test('보낸 후보만 있는 날은 bundleDue 가 참이고 회신을 읽은 뒤에는 거짓이다', async () => {
    await sent()
    assert.equal(bundleDue(repo, next), true)
    bundle(reply('held', null), next)
    assert.equal(bundleDue(repo, next), false)
  })

  test('30일 지난 날짜 항목은 회신을 기다리는 후보가 있으면 남고, 없으면 지운다', async () => {
    const ids = await sent()
    add('새 주제')
    bundle(reply('held', null), new Date('2027-01-20T01:00:00Z'))
    assert.ok(readKnowledgeState(repo).days['2026-12-12'])
    for (const id of ids) setStatus(repo, id, '뺌', '사용자가 뺐다')
    bundle(reply('held', null), new Date('2027-01-21T01:00:00Z'))
    assert.equal(readKnowledgeState(repo).days['2026-12-12'], undefined)
  })
})

describe('기본 함수로 부르기', () => {
  // 카드 확인, 요청 보내기, 회신 조회의 기본값은 board-approval 과 orch-request 를 같은 프로세스에서 부른다. 가짜 없이 그 결과 해석을 본다
  // 받는 저장소 찾기가 이 머신의 Orca 에 기대지 않게, 등록 저장소가 없는 가짜 orca 로 고정한다
  const savedHandle = process.env.ORCA_TERMINAL_HANDLE
  const savedOrca = process.env.ORCA
  beforeEach(() => {
    delete process.env.ORCA_TERMINAL_HANDLE
    process.env.ORCA = fakeBin(sandbox, 'orca', [{ stdout: JSON.stringify({ ok: true, result: { repos: [] } }) }]).path
    writeFileSync(join(repo, '.orch', 'config.json'), JSON.stringify({ knowledge: { repo: join(sandbox, 'missing-docs') } }))
  })
  afterEach(() => {
    if (savedHandle === undefined) delete process.env.ORCA_TERMINAL_HANDLE
    else process.env.ORCA_TERMINAL_HANDLE = savedHandle
    if (savedOrca === undefined) delete process.env.ORCA
    else process.env.ORCA = savedOrca
  })

  test('기록 없는 카드는 board-approval 확인이 거절해 APPROVAL-REJECT 와 1 로 끝나고 요청을 보내지 않는다', async () => {
    const a = add('배포 절차')
    bundle()
    const { deps: d, calls } = deps()
    delete d.checkCard
    assert.deepEqual(await send(d), { code: 1, lines: [`APPROVAL-REJECT ${CARD} 기록 없음`] })
    assert.equal(calls.delivers.length, 0)
    assert.equal(status(a), '후보')
  })

  test('받는 저장소를 찾지 못하면 orch-request 보내기의 오류 코드와 이유로 KNOWLEDGE-SEND-FAIL 을 내고 후보를 그대로 둔다', async () => {
    const a = add('배포 절차')
    bundle()
    const { deps: d } = deps()
    delete d.deliver
    assert.deepEqual(await send(d), { code: 1, lines: ['KNOWLEDGE-SEND-FAIL REQUEST-USAGE 받는 저장소 이름 missing-docs 의 후보가 없다'] })
    assert.equal(status(a), '후보')
  })

  test('회신 조회가 실패하면 orch-request 조회의 이유로 KNOWLEDGE-REPLY-UNKNOWN 을 내고 상태를 바꾸지 않는다', async () => {
    const a = add('배포 절차')
    bundle()
    await send(deps().deps)
    const lines: string[] = []
    bundleStep(repo, { now: new Date('2026-12-13T01:00:00Z'), out: (l) => lines.push(l), warn: () => {} })
    assert.deepEqual(
      lines.filter((l) => l.startsWith('KNOWLEDGE-REPLY')),
      ['KNOWLEDGE-REPLY-UNKNOWN R12 받는 저장소 이름 missing-docs 의 후보가 없다'],
    )
    assert.match(status(a), /^보냄: R12 /)
  })
})

describe('명령', () => {
  test('설정이 없는 저장소의 send 는 KNOWLEDGE-NO-CONFIG 와 0 으로 끝나고 카드와 상태를 바꾸지 않는다', () => {
    rmSync(join(repo, '.orch', 'config.json'))
    const e = { ...process.env }
    delete e.ORCH_DIR
    const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, 'send', '--card', CARD, '--version', '1', '--run', 'r1', '--repo', repo, '--not-main', '테스트'], {
      encoding: 'utf8',
      env: e,
    })
    assert.equal(done.status, 0, done.stderr)
    assert.match(done.stdout, /^KNOWLEDGE-NO-CONFIG /)
  })

  test('send 는 --version 과 --chat 가운데 하나만 받는다', () => {
    const e = { ...process.env }
    delete e.ORCH_DIR
    const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, 'send', '--card', CARD, '--run', 'r1', '--repo', repo], { encoding: 'utf8', env: e })
    assert.equal(done.status, 2)
  })
})
