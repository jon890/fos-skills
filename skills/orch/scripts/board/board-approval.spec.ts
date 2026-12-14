import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { fakeBin } from '../../tests/fixtures/fake-bin.ts'
import { linkBin } from '../../../../modules/testkit/fake-bin.ts'
import type { ApprovalFile } from '../core/approvals.ts'
import { FOLDER_DAYS, PREVIEW_GRACE_MS, previewCandidates } from '../lib/cleanup/folder-retention.ts'
import { BODY_COPY_MAX_BYTES, checkSelfWorkerRetrying } from '../lib/board/approvals.ts'
import type { SelfCheck } from '../lib/board/approvals.ts'
const script = fileURLToPath(new URL('./board-approval.ts', import.meta.url))
const cli = fileURLToPath(new URL('../../bin/orch.ts', import.meta.url))
const generator = fileURLToPath(new URL('../../../../export-only-skills/content-preview/scripts/github-preview/generate.ts', import.meta.url))
// content-preview 생성기가 head 에 넣는 표지를 가진 최소 HTML. post 카드는 이 표지가 있어야 올라간다
const marked = (body: string) => `<!DOCTYPE html><html><head><meta name="generator" content="content-preview"></head><body>${body}</body></html>`
const envelope = (result: unknown) => JSON.stringify({ ok: true, result })
const workers = (handles: string[] = []) => envelope({ workers: handles.map((agentTerminalHandle) => ({ agentTerminalHandle, dispatchId: 'd' })), scope: { source: 'all' }, page: {} })
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'approval-'))
  spawnSync('git', ['init', '-q', root])
  // 기본 미리보기는 previews 폴더 안이라 그대로 기록된다. 밖의 미리보기 복사는 아래 별도 테스트가 본다
  const preview = join(root, '.orch/previews/demo/preview.html')
  mkdirSync(join(root, '.orch/previews/demo'), { recursive: true })
  writeFileSync(preview, marked('<p>확인</p>'))
  const fake = fakeBin(root, 'orca', [{ stdout: workers() }])
  const env = { ...process.env, ORCH_DIR: join(root, '.orch'), ORCA: fake.path, ORCA_TERMINAL_HANDLE: 'term_c', ORCH_SCRIPTS_DIR: resolve(script, '../..') }
  const file = join(root, '.orch/state/approvals.json')
  const read = () => JSON.parse(readFileSync(file, 'utf8')) as ApprovalFile
  const write = (value: ApprovalFile) => writeFileSync(file, JSON.stringify(value))
  function run(args: string[], entry = script, extra: NodeJS.ProcessEnv = {}) {
    const result = spawnSync(process.execPath, [entry, ...args, '--repo', root], { cwd: root, env: { ...env, ...extra }, encoding: 'utf8', timeout: 15000 })
    return { code: result.status, out: result.stdout.trim(), err: result.stderr.trim() }
  }
  const add = (id = 'demo', kind = 'post', extra: string[] = []) => run(['add', id, '--title', '제목', '--kind', kind, '--preview', preview, '--run', 'R', ...extra])
  function approve() {
    const data = read()
    const entry = data.entries.at(-1)!
    entry.state = 'approved'
    entry.closedAt = new Date().toISOString()
    entry.press = { action: 'approve', terminal: 'term_p', origin: 'human', at: entry.closedAt, nonce: 'n' }
    write(data)
    const payload = { source: 'board-approval', action: 'approve', id: entry.id, version: entry.version, nonce: 'n' }
    fake.setRules([{ args: ['inbox'], stdout: envelope({ messages: [{ from_handle: 'term_sender', payload }] }) }, { stdout: workers() }])
    return payload
  }
  return { root, preview, env, file, fake, read, write, run, add, approve, clean: () => rmSync(root, { recursive: true, force: true }) }
}
test('종류별 필수 인자, 미리보기 해시와 Run·터미널 저장, 입력 거절', () => {
  const f = fixture()
  try {
    for (const [kind, extra] of [
      ['post', []],
      ['spec', []],
      ['step', ['--item', 'item', '--step', '2']],
      ['real', ['--target', '대상', '--change', '변경', '--rollback', '복구']],
      ['command', ['--command', 'echo ok']],
    ] as const) {
      const result = f.add(kind, kind, [...extra])
      assert.equal(result.code, 0, result.err)
      assert.match(result.out, new RegExp(`^APPROVAL-ADD ${kind} ${kind} \\d+$`))
      const entry = f.read().entries.at(-1)!
      assert.equal(entry.run, 'R')
      assert.equal(entry.terminal, 'term_c')
      assert.equal(entry.preview?.path ?? null, kind === 'command' ? null : f.preview)
      if (entry.preview) assert.match(entry.preview.sha256, /^[a-f0-9]{64}$/)
    }
    const bad = f.add('bad', 'real', ['--target', 'x'])
    assert.equal(bad.code, 2)
    assert.match(bad.err, /--change, --rollback/)
    assert.equal(f.add('bad', 'step').code, 2)
    const missingKind = f.run(['add', 'bad', '--preview', f.preview, '--run', 'R'])
    assert.equal(missingKind.code, 2)
    assert.match(missingKind.err, /--title, --kind/)
    for (const id of ['a b', 'a:b']) assert.equal(f.add(id).code, 2)
    assert.equal(f.run(['add', 'c', '--title', '명령', '--kind', 'command', '--command', 'echo x', '--run', 'R'], script, { ORCA_TERMINAL_HANDLE: '' }).code, 1)
  } finally {
    f.clean()
  }
})
test('옛 handoff/ 의 미리보기는 기록하지 않고 옮긴 곳 안내와 함께 2 로 끝난다', () => {
  const f = fixture()
  try {
    const old = join(f.root, '.orch/handoff/pending/wt/decision.md')
    mkdirSync(join(f.root, '.orch/handoff/pending/wt'), { recursive: true })
    writeFileSync(old, '결정')
    const moves = join(f.root, '.orch/state/from-workers-moves.json')
    mkdirSync(join(f.root, '.orch/state'), { recursive: true })
    writeFileSync(moves, JSON.stringify({ migratedAt: 'x', moves: [{ from: old, to: join(f.root, '.orch/from-workers/pending/wt/decision.md'), at: 'x' }] }))
    const result = f.run(['add', 'q1', '--title', '결정', '--kind', 'spec', '--preview', old, '--run', 'R'])
    assert.equal(result.code, 2, result.err)
    assert.equal(result.err, `옛 handoff/ 경로다: ${old}. 옮긴 곳: ${join(f.root, '.orch/from-workers/pending/wt/decision.md')}`)
    assert.equal(existsSync(f.file), false, '카드를 기록하지 않는다')
  } finally {
    f.clean()
  }
})

test('표지 없는 post 미리보기는 저장하지 않고 orch 와 같은 설치본의 content-preview 생성기 절대 경로로 만드는 명령을 안내한다', () => {
  const f = fixture()
  try {
    const plain = join(f.root, '.orch/previews/demo/plain.html')
    writeFileSync(plain, '<html><head></head><body><p>직접 쓴 본문</p></body></html>')
    // 본문 자리에 표지를 적어도 head 밖이라 산출물로 보지 않는다
    const inBody = join(f.root, '.orch/previews/demo/in-body.html')
    writeFileSync(inBody, `<html><head></head><body>${marked('')}</body></html>`)
    const markdown = join(f.root, '.orch/previews/demo/body.md')
    writeFileSync(markdown, '# 직접 쓴 본문')
    for (const file of [plain, inBody, markdown]) {
      const result = f.run(['add', 'demo', '--title', '제목', '--kind', 'post', '--preview', file, '--run', 'R'])
      assert.equal(result.code, 1, file)
      assert.equal(result.out, '')
      assert.equal(result.err.split('\n').length, 1)
      assert.match(result.err, /content-preview/)
      assert.match(result.err, /github-preview\/generate\.ts/)
      assert.ok(result.err.includes(`'${generator}'`), result.err)
      assert.match(result.err, /다른 플러그인 설치본/)
    }
    assert.ok(!existsSync(f.file))
  } finally {
    f.clean()
  }
})
test('content-preview 생성기가 만든 미리보기는 post 카드로 올라간다', () => {
  const f = fixture()
  try {
    const out = join(f.root, '.orch/previews/demo/generated.html')
    const made = spawnSync(process.execPath, [generator, '--type', 'pr', '--repo', 'o/r', '--title', '제목', '--md-file', '-', '--out', out], { input: '본문', encoding: 'utf8', timeout: 15000 })
    assert.equal(made.status, 0, made.stderr)
    const result = f.run(['add', 'demo', '--title', '제목', '--kind', 'post', '--preview', out, '--run', 'R'])
    assert.equal(result.code, 0, result.err)
    assert.equal(result.out, 'APPROVAL-ADD demo post 1')
  } finally {
    f.clean()
  }
})
test('post 가 아닌 종류는 표지 없는 미리보기도 그대로 받는다', () => {
  const f = fixture()
  try {
    const plain = join(f.root, '.orch/previews/demo/plan.md')
    writeFileSync(plain, '# 직접 쓴 계획')
    for (const [kind, extra] of [
      ['spec', []],
      ['step', ['--item', 'item', '--step', '2']],
      ['real', ['--target', '대상', '--change', '변경', '--rollback', '복구']],
    ] as const) {
      const result = f.run(['add', kind, '--title', '제목', '--kind', kind, '--preview', plain, '--run', 'R', ...extra])
      assert.equal(result.code, 0, result.err)
      assert.match(result.out, new RegExp(`^APPROVAL-ADD ${kind} ${kind} \\d+$`))
    }
  } finally {
    f.clean()
  }
})
test('없는 미리보기와 빈 Run 은 저장하지 않고 진입점도 Run 누락을 1로 낸다', () => {
  const f = fixture()
  try {
    assert.equal(f.run(['add', 'a', '--title', '제목', '--kind', 'post', '--preview', 'missing', '--run', 'R']).code, 1)
    assert.equal(existsSync(f.file), false)
    assert.equal(f.run(['add', 'a', '--title', '제목', '--kind', 'post', '--preview', f.preview]).code, 1)
    assert.equal(existsSync(f.file), false)
    assert.equal(f.run(['board', 'approval', 'add', 'a', '--title', '제목', '--kind', 'post', '--preview', f.preview], cli).code, 1)
    assert.equal(existsSync(f.file), false)
    const help = spawnSync(process.execPath, [cli, 'board', 'approval', '--help'], { encoding: 'utf8', env: f.env })
    assert.equal(help.status, 0)
    for (const verb of ['add', 'list', 'cancel', 'check']) assert.match(help.stdout, new RegExp(`approval ${verb}`))
    assert.doesNotMatch(help.stdout, /board sync|approval approve|approval revise/)
  } finally {
    f.clean()
  }
})
test('잘못된 인자는 Orca 없이 거절하고 worker 조회 실패는 구분해 안내한다', () => {
  const f = fixture()
  try {
    f.fake.setRules([{ code: 1 }])
    const missing = f.run(['add', 'demo'])
    assert.equal(missing.code, 2)
    assert.match(missing.err, /--title, --kind/)
    assert.equal(f.run(['add', 'a', '--title', '제목', '--kind', 'post', '--preview', 'missing', '--run', 'R']).code, 1)
    assert.equal(f.run(['add', 'a', '--title', '제목', '--kind', 'post', '--preview', f.preview]).code, 1)
    assert.equal(f.run(['add', 'a', '--step', 'bad']).code, 2)
    assert.equal(f.run(['cancel', 'bad:id']).code, 2)
    assert.equal(f.fake.calls().length, 0)
    for (const result of [f.add(), f.run(['cancel', 'demo'])]) {
      assert.equal(result.code, 1)
      assert.equal(result.err, 'worker 터미널인지 판정하지 못했다. 잠시 뒤 다시 부른다')
    }
    assert.equal(existsSync(f.file), false)
  } finally {
    f.clean()
  }
})
test('다시 올리기, 끝난 기록 보존, keep-open, list 와 cancel', () => {
  const f = fixture()
  try {
    assert.equal(f.add().code, 0)
    assert.match(f.add('demo', 'post', ['--keep-open']).out, /1 kept$/)
    assert.match(f.add().out, /2 replaced$/)
    f.approve()
    assert.equal(f.add().code, 0)
    assert.match(f.run(['check', 'demo']).out, /아직 누르지 않음$/)
    assert.equal(f.read().entries[1].state, 'approved')
    const file = f.read()
    file.entries.at(-1)!.state = 'revise'
    file.entries.at(-1)!.closedAt = new Date().toISOString()
    f.write(file)
    assert.equal(f.add().code, 0)
    assert.match(f.run(['board', 'approval', 'list', '--full'], cli).out, /revise v3/)
    assert.equal(f.add('second').code, 0)
    assert.equal(f.run(['list']).out.split('\n').length, 2)
    assert.equal(f.run(['cancel', 'demo', '--reason', 'chat']).out, 'APPROVAL-CANCEL demo')
    assert.equal(f.run(['list']).out.split('\n').length, 1)
    assert.equal(f.run(['cancel', 'missing']).code, 1)
    assert.equal(f.read().entries.find((e) => e.version === 4)?.reason, 'chat')
  } finally {
    f.clean()
  }
})
test('제목이나 미리보기 내용이 다르면 기존 대기를 보존하고 명시한 교체만 받는다', () => {
  const f = fixture()
  try {
    assert.equal(f.add().code, 0)
    const before = readFileSync(f.file, 'utf8')
    const nextPreview = join(f.root, 'new.html')
    writeFileSync(nextPreview, marked('<p>다른 내용</p>'))
    for (const args of [
      ['--title', '다른 제목'],
      ['--preview', nextPreview],
      ['--preview', nextPreview, '--replace-kind'],
    ]) {
      const refused = f.add('demo', 'post', args)
      assert.equal(refused.code, 1)
      assert.equal(refused.out, '')
      assert.match(refused.err, /다른 항목에 올리거나 --replace/)
    }
    assert.equal(readFileSync(f.file, 'utf8'), before)
    assert.deepEqual(readdirSync(join(f.root, '.orch/previews/demo')), ['preview.html'])
    assert.equal(f.add('demo', 'post', ['--keep-open', '--replace']).code, 2)
    const replaced = f.add('demo', 'post', ['--preview', nextPreview, '--replace'])
    assert.equal(replaced.code, 0, replaced.err)
    assert.equal(replaced.out, 'APPROVAL-ADD demo post 2 replaced')
    assert.deepEqual(
      f.read().entries.map((entry) => entry.state),
      ['replaced', 'open'],
    )
  } finally {
    f.clean()
  }
})
test('제목과 미리보기 내용이 같으면 새 경로에서도 다시 올린다', () => {
  const f = fixture()
  try {
    assert.equal(f.add().code, 0)
    const nextPreview = join(f.root, '.orch/previews/demo/updated.html')
    writeFileSync(nextPreview, readFileSync(f.preview))
    const added = f.add('demo', 'post', ['--preview', nextPreview])
    assert.equal(added.code, 0, added.err)
    assert.equal(added.out, 'APPROVAL-ADD demo post 2 replaced')
    assert.equal(f.read().entries.at(-1)?.preview?.path, nextPreview)
  } finally {
    f.clean()
  }
})
test('열린 real 대기가 있는 항목에 post 를 올리면 거절하고, --replace-kind 를 줘야 바꾼다', () => {
  const f = fixture()
  try {
    const realArgs = ['--target', '대상', '--change', '변경', '--rollback', '복구']
    assert.equal(f.add('item', 'real', realArgs).code, 0)
    const blocked = f.add('item', 'post')
    assert.equal(blocked.code, 1)
    assert.equal(blocked.out, '')
    assert.match(blocked.err, /열린 real 대기가 있다/)
    assert.match(blocked.err, /--replace-kind/)
    assert.equal(f.read().seq, 1)
    assert.deepEqual(
      f
        .read()
        .entries.filter((entry) => entry.state === 'open')
        .map((entry) => entry.kind),
      ['real'],
    )
    assert.match(f.run(['list']).out, /^APPROVAL item real /)
    const kept = f.add('item', 'spec', ['--keep-open'])
    assert.equal(kept.code, 0)
    assert.match(kept.out, /^APPROVAL-ADD item real 1 kept$/)
    assert.deepEqual(
      f
        .read()
        .entries.filter((entry) => entry.state === 'open')
        .map((entry) => entry.kind),
      ['real'],
    )
    const same = f.add('item', 'real', realArgs)
    assert.equal(same.code, 0)
    assert.match(same.out, /^APPROVAL-ADD item real 2 replaced$/)
    const replaced = f.add('item', 'post', ['--replace-kind'])
    assert.equal(replaced.code, 0)
    assert.match(replaced.out, /^APPROVAL-ADD item post 3 replaced$/)
    assert.deepEqual(
      f
        .read()
        .entries.filter((entry) => entry.state === 'open')
        .map((entry) => entry.kind),
      ['post'],
    )
    const clash = f.add('item', 'spec', ['--replace-kind', '--keep-open'])
    assert.equal(clash.code, 2)
    assert.match(clash.err, /--keep-open 과 --replace-kind/)
    assert.deepEqual(
      f
        .read()
        .entries.filter((entry) => entry.state === 'open')
        .map((entry) => entry.kind),
      ['post'],
    )
    const help = spawnSync(process.execPath, [cli, 'board', 'approval', '--help'], { encoding: 'utf8', env: f.env })
    assert.match(help.stdout, /--replace-kind/)
  } finally {
    f.clean()
  }
})
test('check 는 승인 신호·미리보기·버전을 대조하고 승인 한 번만 사용한다', () => {
  const f = fixture()
  try {
    assert.equal(f.run(['check', 'missing']).out, 'APPROVAL-REJECT missing 기록 없음')
    f.add()
    assert.match(f.run(['check', 'demo']).out, /아직 누르지 않음$/)
    f.approve()
    assert.match(f.run(['check', 'demo', '--version', '2']).out, /버전이 다름$/)
    assert.equal(f.run(['check', 'demo', '--version', '1']).out, 'APPROVAL-OK demo')
    assert.equal(f.read().entries[0].state, 'used')
    assert.match(f.run(['check', 'demo']).out, /이미 사용함$/)
    for (const [state, reason] of [
      ['revise', '고쳐 달라'],
      ['cancelled', '취소됨'],
    ] as const) {
      const data = f.read()
      data.entries[0].state = state
      f.write(data)
      assert.match(f.run(['check', 'demo']).out, new RegExp(reason + '$'))
    }
    const payload = f.approve()
    f.fake.setRules([{ args: ['inbox'], stdout: envelope({ messages: [{ from_handle: 'worker', payload }] }) }, { args: ['released'], stdout: workers(['worker']) }, { stdout: workers() }])
    assert.match(f.run(['check', 'demo']).out, /worker 가 보냄$/)
    f.fake.setRules([{ args: ['inbox'], stdout: envelope({ messages: [{ payload: { ...payload, nonce: 'other' } }] }) }, { stdout: workers() }])
    assert.match(f.run(['check', 'demo']).out, /신호를 읽지 못함$/)
    writeFileSync(f.preview, '바뀜')
    assert.match(f.run(['check', 'demo']).out, /미리보기가 바뀜$/)
  } finally {
    f.clean()
  }
})
test('worker 는 대기를 올리거나 거둘 수 없고 조회 실패도 거절한다', () => {
  const f = fixture()
  try {
    f.add()
    const before = readFileSync(f.file, 'utf8')
    for (const rules of [[{ stdout: workers(['term_c']) }], [{ code: 1 }]]) {
      f.fake.setRules(rules)
      assert.equal(f.add().code, 1)
      assert.equal(f.run(['cancel', 'demo']).code, 1)
      assert.equal(readFileSync(f.file, 'utf8'), before)
    }
  } finally {
    f.clean()
  }
})
test('같은 단계의 keep-open 은 열린 대기를 하나만 남긴다', () => {
  const f = fixture()
  try {
    const args = ['--item', 'x', '--step', '2', '--keep-open']
    assert.equal(f.add('step-x-2', 'step', args).code, 0)
    assert.match(f.add('step-x-2', 'step', args).out, /1 kept$/)
    assert.equal(f.run(['list']).out.split('\n').length, 1)
    assert.equal(f.read().seq, 1)
  } finally {
    f.clean()
  }
})
test('check 호출자가 worker 이면 다른 세션의 승인을 소모하지 않는다', () => {
  const f = fixture()
  try {
    f.add()
    const payload = f.approve()
    f.fake.setRules([{ args: ['inbox'], stdout: envelope({ messages: [{ from_handle: 'term_sender', payload }] }) }, { stdout: workers(['term_worker']) }])
    const result = f.run(['check', 'demo'], script, { ORCA_TERMINAL_HANDLE: 'term_worker' })
    assert.equal(result.code, 1)
    assert.match(result.out, /worker 가 보냄$/)
    assert.equal(f.read().entries[0].state, 'approved')
    f.fake.setRules([{ args: ['inbox'], stdout: envelope({ messages: [{ from_handle: 'term_sender', payload }] }) }, { code: 1 }])
    assert.match(f.run(['check', 'demo'], script, { ORCA_TERMINAL_HANDLE: 'term_worker' }).out, /신호를 읽지 못함$/)
    assert.equal(f.read().entries[0].state, 'approved')
  } finally {
    f.clean()
  }
})
test('깨진 파일은 add 만 옮겨 보존하고 쓰기 때 끝난 지 7일 넘은 기록만 정리한다', () => {
  const f = fixture()
  try {
    f.add()
    writeFileSync(f.file, '{')
    assert.equal(f.run(['list']).code, 1)
    const result = f.add()
    assert.equal(result.code, 0)
    assert.match(result.err, /broken-/)
    const broken = readdirSync(resolve(f.file, '..')).find((name) => name.includes('.broken-'))!
    assert.equal(readFileSync(join(resolve(f.file, '..'), broken), 'utf8'), '{')
    assert.ok(f.read().seq > 1)
    const data = f.read()
    const old = data.entries[0]
    old.createdAt = new Date(Date.now() - 30 * 3600000).toISOString()
    data.seq++
    data.entries.push({ ...old, id: 'old', version: data.seq, state: 'used', closedAt: new Date(Date.now() - 8 * 86400000).toISOString() })
    f.write(data)
    f.add('new')
    assert.deepEqual(
      f.read().entries.map((e) => e.id),
      ['demo', 'new'],
    )
  } finally {
    f.clean()
  }
})
test('잠금 기다림을 넘기면 1이고 30초 넘은 잠금은 넘겨받는다', () => {
  const f = fixture()
  try {
    f.add()
    const lock = f.file + '.lock'
    writeFileSync(lock, 'other')
    const result = f.add('locked')
    assert.equal(result.code, 1)
    assert.match(result.err, /잠금을/)
    const old = new Date(Date.now() - 31000)
    utimesSync(lock, old, old)
    assert.equal(f.add('stale').code, 0)
  } finally {
    f.clean()
  }
})
test('신호 조회 중 같은 id 로 다시 올리면 이전 승인을 쓰지 않는다', () => {
  const f = fixture()
  try {
    f.add()
    const payload = f.approve()
    const race = linkBin(
      f.root,
      'orca-race',
      `const {spawnSync}=require('node:child_process'); const args=process.argv.slice(2); if(args.includes('inbox')) { const r=spawnSync(process.execPath, [${JSON.stringify(script)},'add','demo','--title','새 제목','--kind','post','--preview',${JSON.stringify(f.preview)},'--run','R','--repo',${JSON.stringify(f.root)}], {env:{...process.env,ORCA:${JSON.stringify(f.fake.path)}}}); if(r.status!==0) process.exit(2); console.log(${JSON.stringify(envelope({ messages: [{ from_handle: 'term_c', payload }] }))}); } else console.log(${JSON.stringify(workers())});`,
    )
    const result = f.run(['check', 'demo'], script, { ORCA: race })
    assert.equal(result.code, 1, result.err)
    assert.match(result.out, /아직 누르지 않음$/)
    assert.deepEqual(
      f.read().entries.map((e) => e.state),
      ['approved', 'open'],
    )
  } finally {
    f.clean()
  }
})
test('신호 조회 중 미리보기가 바뀌면 승인을 소모하지 않는다', () => {
  const f = fixture()
  try {
    f.add()
    const payload = f.approve()
    const race = linkBin(
      f.root,
      'orca-preview-race',
      `const fs=require('node:fs'); if(process.argv.includes('inbox')) { fs.writeFileSync(${JSON.stringify(f.preview)}, '바뀐 내용'); console.log(${JSON.stringify(envelope({ messages: [{ from_handle: 'term_sender', payload }] }))}); } else console.log(${JSON.stringify(workers())});`,
    )
    const result = f.run(['check', 'demo'], script, { ORCA: race })
    assert.equal(result.code, 1)
    assert.match(result.out, /미리보기가 바뀜$/)
    assert.equal(f.read().entries[0].state, 'approved')
  } finally {
    f.clean()
  }
})
test('previews 폴더 밖의 미리보기는 본문과 함께 복사본을 기록하고 check 와 정리가 복사본을 본다', () => {
  const f = fixture()
  try {
    // content-preview 산출물 꼴: 한 폴더에 preview.html 과 body.md
    const outside = join(f.root, 'tmp/content-preview')
    mkdirSync(join(outside, 'sub'), { recursive: true })
    const source = join(outside, 'preview.html')
    writeFileSync(source, marked('<p>밖</p>'))
    writeFileSync(join(outside, 'body.md'), '본문')
    writeFileSync(join(outside, 'sub/inner.md'), '하위')
    writeFileSync(join(outside, 'big.md'), 'x'.repeat(BODY_COPY_MAX_BYTES + 1))
    writeFileSync(join(outside, 'note.txt'), '그 밖')
    symlinkSync(join(outside, 'body.md'), join(outside, 'link.md'))
    const result = f.run(['add', 'cab', '--title', '제목', '--kind', 'post', '--preview', source, '--run', 'R'])
    assert.equal(result.code, 0, result.err)
    assert.match(result.out, /^APPROVAL-ADD cab post 1$/)
    const entry = f.read().entries.at(-1)!
    const copyDir = resolve(entry.preview!.path, '..')
    assert.equal(resolve(copyDir, '..'), join(f.root, '.orch/previews/cab'))
    assert.match(entry.preview!.path, /\/\.orch\/previews\/cab\/[a-f0-9]{12}\/preview\.html$/)
    assert.deepEqual(readdirSync(copyDir).sort(), ['body.md', 'preview.html'])
    assert.equal(readFileSync(join(copyDir, 'body.md'), 'utf8'), '본문')
    assert.match(result.err, /big\.md/)
    assert.match(result.err, /link\.md/)
    assert.equal(readFileSync(source, 'utf8'), marked('<p>밖</p>'))
    assert.ok(existsSync(join(outside, 'body.md')))
    // check 는 복사본으로 sha256 을 맞춘다. 원본이 지워지거나 바뀌어도 통과하고, 복사본이 바뀌면 거절한다
    rmSync(outside, { recursive: true })
    f.approve()
    assert.equal(f.run(['check', 'cab']).out, 'APPROVAL-OK cab')
    // 미리보기가 같아도 본문만 바뀌면 새 폴더에 복사해 앞 복사본을 덮지 않는다. keep-open 으로 남은 카드도 그대로다
    mkdirSync(outside, { recursive: true })
    writeFileSync(source, marked('<p>밖</p>'))
    writeFileSync(join(outside, 'body.md'), '본문 v1')
    const addCab = (extra: string[] = []) => f.run(['add', 'cab', '--title', '제목', '--kind', 'post', '--preview', source, '--run', 'R', ...extra])
    assert.equal(addCab().code, 0)
    const v1 = f.read().entries.at(-1)!
    writeFileSync(join(outside, 'body.md'), '본문 v2')
    assert.match(addCab(['--keep-open']).out, /kept$/)
    assert.equal(readFileSync(join(resolve(v1.preview!.path, '..'), 'body.md'), 'utf8'), '본문 v1')
    assert.equal(f.read().entries.at(-1)!.preview!.path, v1.preview!.path)
    writeFileSync(source, marked('<p>고침</p>'))
    assert.equal(addCab(['--replace']).code, 0)
    const next = f.read().entries.at(-1)!
    assert.notEqual(next.preview!.path, v1.preview!.path)
    assert.ok(existsSync(entry.preview!.path))
    assert.ok(existsSync(v1.preview!.path))
    f.approve()
    writeFileSync(next.preview!.path, '바뀜')
    assert.match(f.run(['check', 'cab']).out, /미리보기가 바뀜$/)
    // 카드가 모두 닫히면 정기 정리가 previews/cab/ 를 통째로 옮길 후보로 낸다. 열려 있으면 남긴다
    const previews = join(f.root, '.orch/previews')
    const host = { now: Date.now(), graceMs: PREVIEW_GRACE_MS, folderDays: FOLDER_DAYS }
    const cands = (h: typeof host) => previewCandidates(previews, f.read().entries, new Map(), new Set(), h).candidates
    assert.ok(!cands(host).some((c) => c.rel === 'cab'))
    const closed = f.read()
    for (const e of closed.entries) {
      e.state = 'used'
      e.closedAt = new Date().toISOString()
    }
    f.write(closed)
    const later = { now: Date.now() + PREVIEW_GRACE_MS + 1000, graceMs: PREVIEW_GRACE_MS, folderDays: FOLDER_DAYS }
    assert.deepEqual(
      cands(later)
        .filter((c) => c.rel === 'cab')
        .map((c) => c.path),
      [join(previews, 'cab')],
    )
  } finally {
    f.clean()
  }
})
test('previews 폴더 안의 미리보기는 복사하지 않고 받은 경로를 기록한다', () => {
  const f = fixture()
  try {
    const result = f.add()
    assert.equal(result.code, 0, result.err)
    assert.equal(f.read().entries.at(-1)!.preview!.path, f.preview)
    assert.deepEqual(readdirSync(join(f.root, '.orch/previews')), ['demo'])
    assert.doesNotMatch(result.err, /복사/)
  } finally {
    f.clean()
  }
})
test('command 카드에 한글 문장을 주면 저장하지 않고 --kind step 을 안내한다', () => {
  const f = fixture()
  try {
    const result = f.run(['add', 'cmd', '--title', '명령', '--kind', 'command', '--command', '다른 맥에서 배포를 확인해 주세요', '--run', 'R'])
    assert.equal(result.code, 2)
    assert.match(result.err, /--kind step/)
    assert.equal(existsSync(f.file), false)
    const ok = f.run(['add', 'cmd', '--title', '명령', '--kind', 'command', '--command', 'gcloud auth login', '--run', 'R'])
    assert.equal(ok.code, 0, ok.err)
  } finally {
    f.clean()
  }
})
test('--link 를 여러 번 받아 저장하고 list 줄 끝에 보이며 https 가 아닌 주소는 거절한다', () => {
  const f = fixture()
  try {
    const added = f.add('demo', 'post', ['--link', 'https://github.com/o/r/pull/1', '--link', 'https://example.com/task/2'])
    assert.equal(added.code, 0, added.err)
    assert.deepEqual(f.read().entries.at(-1)!.links, ['https://github.com/o/r/pull/1', 'https://example.com/task/2'])
    assert.match(f.run(['list']).out, /^APPROVAL demo post .* 제목 https:\/\/github\.com\/o\/r\/pull\/1 https:\/\/example\.com\/task\/2$/)
    const bad = f.add('other', 'post', ['--link', 'http://example.com/x'])
    assert.equal(bad.code, 2)
    assert.match(bad.err, /https 주소만 받는다: http:\/\/example\.com\/x/)
    assert.equal(
      f.read().entries.some((entry) => entry.id === 'other'),
      false,
    )
  } finally {
    f.clean()
  }
})
test('approval add 의 worker 판정이 Orca 시간 초과면 한 번 다시 묻고, 두 번째 판정을 쓴다', async () => {
  const sequence = (...results: SelfCheck[]) => {
    const calls: SelfCheck[] = [...results]
    let n = 0
    return {
      check: async () => {
        n++
        return calls.shift()!
      },
      count: () => n,
    }
  }
  const notes: string[] = []
  const late = sequence({ worker: null, timeout: true, ms: 33_300 }, { worker: false, timeout: false, ms: 900 })
  assert.deepEqual(await checkSelfWorkerRetrying((line) => notes.push(line), late.check), { worker: false, timeout: false, ms: 900, retried: true })
  assert.equal(late.count(), 2)
  assert.deepEqual(notes, ['worker 판정이 Orca 응답 지연으로 33초 만에 시간을 넘겼다. 한 번 다시 묻는다'])
  const twice = sequence({ worker: null, timeout: true, ms: 33_300 }, { worker: null, timeout: true, ms: 33_300 })
  assert.equal((await checkSelfWorkerRetrying(() => {}, twice.check)).worker, null)
  assert.equal(twice.count(), 2)
  for (const first of [
    { worker: null, timeout: false, ms: 10 },
    { worker: true, timeout: false, ms: 10 },
    { worker: false, timeout: false, ms: 10 },
  ]) {
    const once = sequence(first)
    const quiet: string[] = []
    assert.equal((await checkSelfWorkerRetrying((line) => quiet.push(line), once.check)).retried, false)
    assert.equal(once.count(), 1)
    assert.deepEqual(quiet, [])
  }
})
