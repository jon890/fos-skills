import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from '../../../tests/helpers/repo-path-test.ts'
import { copyWorkerSpec, workerSpecLine } from './worker-spec-copy.ts'
import { coordinatorCommandWarning } from '../spec/spec.ts'

test('지시서와 공통 지시서, 명시한 커밋 전 파일을 워크트리 안에서 읽는다', () => {
  const root = mkdtempSync(join(tmpdir(), 'worker-spec-copy-'))
  try {
    const specs = join(root, '.orch', 'specs')
    const worktree = join(root, 'worktrees', 'task')
    mkdirSync(specs, { recursive: true })
    mkdirSync(worktree, { recursive: true })
    const common = join(specs, 'spec-common.md')
    const draft = join(specs, 'draft.md')
    const spec = join(specs, 'spec-task.md')
    writeFileSync(common, '공통 규칙')
    writeFileSync(draft, '아직 커밋하지 않은 입력')
    writeFileSync(spec, `공통 지시서: ${common}\n입력: ${draft}\n`)
    const copied = copyWorkerSpec(spec, root, worktree)
    const body = readFileSync(copied, 'utf8')
    assert.ok(copied.startsWith(join(worktree, '.orch', 'worker-specs')))
    assert.equal(readFileSync(join(dirname(copied), 'spec-common.md'), 'utf8'), '공통 규칙')
    assert.doesNotMatch(body, /\.orch\/specs\//)
    assert.match(body, /공통 지시서:/)
    for (const file of body.matchAll(/\/[^\s]+\.md/g)) assert.ok(existsSync(file[0]))
    assert.equal(copyWorkerSpec(spec, root, worktree), copied)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('직접 실행처럼 읽히는 허락 줄만 경고한다', () => {
  assert.deepEqual(coordinatorCommandWarning('허락: ssh 서버 조회를 허락했다.'), { no: 1, command: 'ssh' })
  assert.deepEqual(coordinatorCommandWarning('허락: git rm 대량 삭제를 허락했다.'), { no: 1, command: '대량 삭제' })
  assert.equal(coordinatorCommandWarning('허락: ssh 명령은 ask 로 코디네이터에게 보낸다.'), null)
  assert.equal(coordinatorCommandWarning('허락: ssh 는 실행하지 않는다.'), null)
  assert.deepEqual(coordinatorCommandWarning('허락: ssh 조회를 허락한다. 승인을 기다리지 않고 진행한다.'), { no: 1, command: 'ssh' })
})

test('복사에 실패하면 원본 지시 줄로 계속 띄우고 경고한다', () => {
  const root = mkdtempSync(join(tmpdir(), 'worker-spec-fallback-'))
  try {
    const spec = join(root, 'spec.md')
    const worktree = join(root, 'worktree')
    mkdirSync(worktree)
    writeFileSync(spec, '# 일')
    writeFileSync(join(worktree, '.orch'), '폴더를 만들 수 없음')
    const line = `지시서 ${spec} 를 끝까지 읽는다.`
    const warnings: string[] = []
    assert.equal(
      workerSpecLine(line, spec, root, worktree, (message) => warnings.push(message)),
      line,
    )
    assert.match(warnings[0], /지시서 복사에 실패해 원본 경로로 띄운다/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('다른 내용의 추적 파일은 원본 내용을 복사하고 from-workers 출력 경로는 유지한다', () => {
  const root = mkdtempSync(join(tmpdir(), 'worker-spec-paths-'))
  try {
    const worktree = join(root, 'worktree')
    const specs = join(root, '.orch', 'specs')
    const handoff = join(root, '.orch', 'from-workers', 'result.md')
    const input = join(root, 'input.md')
    const longer = join(root, 'input.md-extra.md')
    const spec = join(specs, 'spec-task.md')
    mkdirSync(specs, { recursive: true })
    mkdirSync(dirname(handoff), { recursive: true })
    mkdirSync(worktree)
    writeFileSync(handoff, '결과를 쓸 곳')
    writeFileSync(input, '최신 입력')
    writeFileSync(longer, '다른 입력')
    writeFileSync(join(worktree, 'input.md'), '옛 입력')
    writeFileSync(spec, `입력: ${input}\n다른 입력: ${longer}\n출력: ${handoff}\n`)
    const body = readFileSync(copyWorkerSpec(spec, root, worktree), 'utf8')
    assert.ok(body.includes(`출력: ${handoff}`), body)
    assert.ok(!body.includes(`입력: ${join(worktree, 'input.md')}\n`), body)
    const copiedInput = /입력: (\S+\.md)\n/.exec(body)?.[1]
    assert.equal(readFileSync(copiedInput!, 'utf8'), '최신 입력')
    const copiedLonger = /다른 입력: (\S+\.md)\n/.exec(body)?.[1]
    assert.equal(readFileSync(copiedLonger!, 'utf8'), '다른 입력')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('공통 지시서를 상대 경로로 가리켜도 워크트리 안 복사본 경로로 바꾼다', () => {
  const root = mkdtempSync(join(tmpdir(), 'worker-spec-relative-'))
  try {
    const specs = join(root, '.orch', 'specs')
    const worktree = join(root, 'worktrees', 'task')
    mkdirSync(specs, { recursive: true })
    mkdirSync(worktree, { recursive: true })
    writeFileSync(join(specs, 'spec-common.md'), '공통 규칙')
    const spec = join(specs, 'spec-task.md')
    writeFileSync(spec, '# 일\n공통 규칙은 `.orch/specs/spec-common.md` 를 따른다.\n다음은 ./spec-common.md 다.\n')
    const copied = copyWorkerSpec(spec, root, worktree)
    const body = readFileSync(copied, 'utf8')
    const common = join(dirname(copied), 'spec-common.md')
    assert.ok(body.includes(`\`${common}\` 를 따른다`), body)
    assert.ok(body.includes(`다음은 ${common} 다.`), body)
    assert.equal(readFileSync(common, 'utf8'), '공통 규칙')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('지시서 첨부를 .orch/specs/<지시서 이름>/ 상대 경로로 적으면 worker 사본 폴더로 복사하고 공통 지시서 상대 경로는 그대로 다룬다', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'worker-spec-attach-')))
  try {
    const specs = join(root, '.orch', 'specs')
    const worktree = join(root, 'worktrees', 'audit')
    mkdirSync(join(specs, 'audit'), { recursive: true })
    mkdirSync(worktree, { recursive: true })
    writeFileSync(join(specs, 'audit', 'table.md'), '감사 표')
    writeFileSync(join(specs, 'spec-common.md'), '공통 규칙')
    const spec = join(specs, 'spec-audit.md')
    writeFileSync(spec, '입력: `.orch/specs/audit/table.md` 를 읽는다.\n공통: `.orch/specs/spec-common.md` 를 따른다.\n')
    const copied = copyWorkerSpec(spec, root, worktree)
    const body = readFileSync(copied, 'utf8')
    const input = /입력: `(\S+)`/.exec(body)?.[1]
    assert.ok(input?.startsWith(join(worktree, '.orch', 'worker-specs')), body)
    assert.equal(readFileSync(input!, 'utf8'), '감사 표')
    assert.ok(body.includes(`공통: \`${join(dirname(copied), 'spec-common.md')}\` 를 따른다.`), body)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('계획과 인계 파일을 .orch/ 상대 경로로 적어도 worker 가 주 checkout 의 파일을 연다', () => {
  // 워크트리에는 git 이 무시한 .orch/ 가 없어, 상대 경로를 그대로 두면 worker 가 계획과 verify 결과를 찾지 못한다
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'worker-spec-orch-relative-')))
  try {
    const specs = join(root, '.orch', 'specs')
    const worktree = join(root, 'worktrees', 'task')
    const planDir = join(root, '.orch', 'data', 'item', 'plan', 'p')
    const handoff = join(root, '.orch', 'from-workers', 'pending', 'task', 'verify-result.md')
    mkdirSync(specs, { recursive: true })
    mkdirSync(worktree, { recursive: true })
    mkdirSync(planDir, { recursive: true })
    mkdirSync(dirname(handoff), { recursive: true })
    writeFileSync(join(planDir, 'phase-1.md'), '# phase 1')
    writeFileSync(handoff, '검증 결과')
    const spec = join(specs, 'spec-task.md')
    writeFileSync(
      spec,
      [
        '계획 phase: `.orch/data/item/plan/p/phase-1.md`',
        '계획 폴더: .orch/data/item/plan/p/',
        '검증 결과: ./.orch/from-workers/pending/task/verify-result.md 를 읽는다.',
        '새로 쓸 곳: .orch/from-workers/pending/<워크트리 이름>/next.md',
        '화면은 워크트리의 `.orch/scratch/` 에 둔다.',
        '',
      ].join('\n'),
    )
    const body = readFileSync(copyWorkerSpec(spec, root, worktree), 'utf8')
    const phase = /계획 phase: `(\S+)`/.exec(body)?.[1]
    assert.ok(phase?.startsWith(join(worktree, '.orch', 'worker-specs')), body)
    assert.equal(readFileSync(phase!, 'utf8'), '# phase 1')
    assert.ok(body.includes(`계획 폴더: ${planDir}/\n`), body)
    assert.ok(body.includes(`검증 결과: ${handoff} 를 읽는다.`), body)
    assert.ok(body.includes(`새로 쓸 곳: ${join(root, '.orch', 'from-workers', 'pending')}/<워크트리 이름>/next.md`), body)
    assert.ok(body.includes('워크트리의 `.orch/scratch/` 에 둔다.'), body)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('ORCH_DIR 로 옮긴 orch 폴더의 인계 파일도 사본으로 바꾸지 않고 주 checkout 원본을 가리킨다', () => {
  // 사본으로 바뀌면 worker 가 verify 결과를 고쳐도 코디네이터가 읽는 원본에는 반영되지 않는다
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'worker-spec-orch-dir-')))
  const before = process.env.ORCH_DIR
  try {
    process.env.ORCH_DIR = 'control'
    const specs = join(root, 'control', 'specs')
    const worktree = join(root, 'worktrees', 'task')
    const handoff = join(root, 'control', 'from-workers', 'pending', 'task', 'verify-result.md')
    mkdirSync(specs, { recursive: true })
    mkdirSync(worktree, { recursive: true })
    mkdirSync(dirname(handoff), { recursive: true })
    writeFileSync(handoff, '검증 결과')
    const spec = join(specs, 'spec-task.md')
    writeFileSync(spec, `상대: .orch/from-workers/pending/task/verify-result.md 를 고친다.\n절대: ${handoff} 를 고친다.\n`)
    const body = readFileSync(copyWorkerSpec(spec, root, worktree), 'utf8')
    assert.ok(body.includes(`상대: ${handoff} 를 고친다.`), body)
    assert.ok(body.includes(`절대: ${handoff} 를 고친다.`), body)
  } finally {
    if (before === undefined) delete process.env.ORCH_DIR
    else process.env.ORCH_DIR = before
    rmSync(root, { recursive: true, force: true })
  }
})
