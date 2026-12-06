// 하위 명령별 자식 프로세스 확인 점검 명령(scripts/check-subcommand-tests)의 테스트.
// 세는 규칙은 작은 명령 표를 넣은 순수 함수로 보고, 명령 경계는 임시 git 저장소를 --repo 로 주어 자식 프로세스로 한 번씩 본다.

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { nodeScript, runCommand } from '../../modules/testkit/command.ts'
import { tempDir } from '../../modules/testkit/temp.ts'
import { countCoverage, literalRuns, render, scanTest, type Row } from '../check-subcommand-tests.ts'
import { REPO_ROOT } from './boundary.ts'

const CHECKER = join(REPO_ROOT, 'scripts', 'check-subcommand-tests.ts')

const row = (group: string, verb: string | null, script: string, prepend: string[] = [], extra: Partial<Row> = {}): Row => ({ group, verb, script, prepend, legacy: null, ...extra })

const ROWS: Row[] = [
  row('board', 'set', 'board/board-edit.ts', ['set']),
  row('board', 'del', 'board/board-edit.ts', ['del']),
  row('board', 'sync', 'board/board-sync.ts'),
  row('loop', 'start', 'loop/orch-loop.ts', ['--start'], { legacy: { name: 'orch-loop', flags: ['--start'] } }),
  row('loop', 'status', 'loop/orch-loop.ts', ['--status'], { legacy: { name: 'orch-loop', flags: ['--status'] } }),
  row('approval', 'add', 'board/board-approval.ts', ['add']),
  row('approval', 'list', 'board/board-approval.ts', ['list']),
  row('wait', null, 'wait/wait-important.ts', [], { retired: { since: 'x' } }),
]
const SCRIPTS = new Set([...ROWS.map((r) => r.script), 'worker/resume-exec.ts'])
const forms = (source: string) => [...scanTest(source, ROWS, SCRIPTS).rows].map((r) => `${r.group} ${r.verb}`).sort()

describe('문자열 묶음', () => {
  test('쉼표로만 이어진 리터럴을 한 묶음으로 모으고 import 경로와 주석은 뺀다', () => {
    const source = [
      "import { x } from '../scripts/board/board-sync.ts'",
      "// 'board', 'set'",
      "spawnSync(process.execPath, [ENTRY, 'board', 'set', '--id', id])",
    ].join('\n')
    assert.deepEqual(literalRuns(source), [['board', 'set', '--id']])
  })

  test('${} 가 든 템플릿을 건너뛰고 그 뒤의 리터럴을 제대로 읽는다', () => {
    const source = "const a = `x ${f('in')} y`\nrun('set', 'z')"
    assert.deepEqual(literalRuns(source), [['in'], ['set', 'z']])
  })
})

describe('하위 명령 세기', () => {
  test('경로 상수로 띄운 스크립트는 앞 인자가 없는 행을 그것만으로 센다', () => {
    const source = "const SCRIPT = fileURLToPath(new URL('../scripts/board/board-sync.ts', import.meta.url))\nspawnSync(process.execPath, [SCRIPT])"
    assert.deepEqual(forms(source), ['board sync'])
  })

  test('같은 스크립트의 여러 행 가운데 문자열 묶음 첫 낱말이 앞 인자와 같은 행만 센다', () => {
    const source = "const SCRIPT = '../scripts/board/board-edit.ts'\nconst run = (...a) => spawnSync(process.execPath, [SCRIPT, ...a])\nrun('set', '--id', 'x')"
    assert.deepEqual(forms(source), ['board set'])
  })

  test('경로 바로 뒤 낱말과 join 으로 나눈 경로도 센다', () => {
    const source = "spawnSync(process.execPath, [join(SCRIPTS, 'loop', 'orch-loop.ts'), '--status'])"
    assert.deepEqual(forms(source), ['loop status'])
  })

  test('진입점에 묶음과 동작을 넘긴 호출을 센다(두 낱말 동작 포함)', () => {
    const source = "const ENTRY = fileURLToPath(new URL('../bin/orch.ts', import.meta.url))\nspawnSync(process.execPath, [ENTRY, 'board', 'del', '--id', 'x'])\nspawnSync(process.execPath, [ENTRY, 'approval', 'list'])"
    assert.deepEqual(forms(source), ['approval list', 'board del'])
  })

  test('진입점에 묶음만 넣고 동작은 도우미 호출에서 주는 모양을 센다', () => {
    const source = "const ENTRY = '../bin/orch.ts'\nconst orch = (args) => spawnSync(process.execPath, [ENTRY, 'board', ...args])\norch(['set', '--id', 'x'])"
    assert.deepEqual(forms(source), ['board set'])
  })

  test('옛 이름 호출을 행의 legacy 로 풀어 센다', () => {
    const source = "spawnSync('sh', ['-c', 'node /p/skills/orch/bin/orch.ts orch-loop --start'])"
    assert.deepEqual(forms(source), ['loop start'])
  })

  test('import 만 하거나 자식 프로세스 호출이 없는 파일은 세지 않는다', () => {
    assert.deepEqual(forms("import { main } from '../scripts/board/board-sync.ts'\nspawnSync('git', ['init'])"), [])
    assert.deepEqual(forms("const p = '../scripts/board/board-sync.ts'\nreadFileSync(p, 'utf8')"), [])
  })

  test('명령 표에 없는 진입 스크립트를 띄우면 UNMAPPED 로 내고, 은퇴한 행의 스크립트는 내지 않는다', () => {
    const source = "spawnSync(process.execPath, ['../scripts/worker/resume-exec.ts'])\nspawnSync(process.execPath, ['../scripts/wait/wait-important.ts'])"
    const hit = scanTest(source, ROWS, SCRIPTS)
    assert.deepEqual([...hit.unmapped], ['worker/resume-exec.ts'])
    assert.deepEqual([...hit.rows], [])
  })

  test('확인이 0 개인 하위 명령을 ZERO 줄로 내고 은퇴한 행은 목록에 넣지 않는다', () => {
    const files = [{ path: 'tests/a.spec.ts', source: "spawnSync(process.execPath, ['../scripts/board/board-sync.ts'])" }]
    const { lines, zero } = render(countCoverage(files, ROWS, SCRIPTS))
    assert.deepEqual(zero, ['orch board set', 'orch board del', 'orch loop start', 'orch loop status', 'orch approval add', 'orch approval list'])
    assert.match(lines.at(-1) as string, /^결과: 하위 명령 7개 가운데 자식 프로세스 확인이 0개인 것 6개, 명령 표에 없는 스크립트 0개$/)
  })
})

describe('명령 경계', () => {
  // 임시 git 저장소에 작은 명령 표와 테스트 파일을 둔다. 명령 표는 --repo 저장소의 것을 읽는다
  function repo(t: { after(fn: () => void): void }, tests: Record<string, string>): string {
    const root = tempDir('check-subcommand-', t)
    const files: Record<string, string> = {
      'skills/orch/scripts/lib/commands.ts': `export const COMMANDS = [
  { group: 'board', verb: 'set', script: 'board/board-edit.ts', prepend: ['set'], legacy: null },
  { group: 'board', verb: 'sync', script: 'board/board-sync.ts', prepend: [], legacy: null },
]\n`,
      'skills/orch/scripts/board/board-edit.ts': 'main()\n',
      'skills/orch/scripts/board/board-sync.ts': 'main()\n',
      'skills/orch/scripts/worker/helper.ts': '#!/usr/bin/env node\n',
      ...tests,
    }
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), text)
    }
    assert.equal(runCommand(['git', 'init', '-q'], { cwd: root }).code, 0)
    return root
  }

  test('확인이 0 개인 하위 명령이 있으면 ZERO 와 UNMAPPED 줄, 요약을 내고 종료 코드 1 이다', (t) => {
    const root = repo(t, { 'skills/orch/tests/a.spec.ts': "spawnSync(process.execPath, ['../scripts/board/board-sync.ts'])\nspawnSync(process.execPath, ['../scripts/worker/helper.ts'])\n" })
    const done = runCommand(nodeScript(CHECKER, ['--repo', root]))
    assert.equal(done.code, 1, done.stderr)
    assert.equal(done.stdout, 'ZERO orch board set\nUNMAPPED worker/helper.ts <- skills/orch/tests/a.spec.ts\n결과: 하위 명령 2개 가운데 자식 프로세스 확인이 0개인 것 1개, 명령 표에 없는 스크립트 1개\n')
  })

  test('모든 하위 명령에 확인이 있으면 종료 코드 0 이고 --json 은 명령마다 테스트 경로를 낸다', (t) => {
    const root = repo(t, { 'skills/orch/tests/a.spec.ts': "const S = '../scripts/board/board-edit.ts'\nspawnSync(process.execPath, [S, 'set'])\nspawnSync(process.execPath, ['../scripts/board/board-sync.ts'])\n" })
    const done = runCommand(nodeScript(CHECKER, ['--repo', root, '--json']))
    assert.equal(done.code, 0, done.stderr)
    const out = JSON.parse(done.stdout)
    assert.deepEqual(out.zero, [])
    assert.deepEqual(out.commands, [
      { command: 'orch board set', tests: ['skills/orch/tests/a.spec.ts'] },
      { command: 'orch board sync', tests: ['skills/orch/tests/a.spec.ts'] },
    ])
  })

  test('모르는 옵션은 사용법을 내고 종료 코드 2 다', () => {
    const done = runCommand(nodeScript(CHECKER, ['--nope']))
    assert.equal(done.code, 2)
    assert.match(done.stderr, /^사용: /)
  })
})
