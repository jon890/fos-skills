// docs-audit 의 findings 명령 경계 테스트. 검사기 출력을 한 줄 한 지적 데이터로 남기고,
// 리포트 집계와 후속 범위 대조가 그 데이터에서 나오는지 본다. 내보내는 스킬의 테스트라 Node 내장 모듈만 쓴다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, test } from 'node:test'

// ── 명령 경계: 구현을 바꿀 때 이 묶음만 고친다 ──
const COMMAND = ['node', join(import.meta.dirname, '..', 'scripts', 'findings.ts')]
// ──

const roots: string[] = []
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })))

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }

// 커밋 하나가 있는 임시 저장소를 만들고, 그 안에서 명령을 부르는 함수를 돌려준다
function repo(files: Record<string, string>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'findings-')))
  roots.push(root)
  spawnSync('git', ['init', '-q', '.'], { cwd: root, env })
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    writeFileSync(join(root, name), text)
  }
  spawnSync('git', ['add', '-A'], { cwd: root, env })
  spawnSync('git', ['commit', '-qm', 'init'], { cwd: root, env })
  const run = (args: string[], input = '') => {
    const done = spawnSync(COMMAND[0], [...COMMAND.slice(1), ...args], { cwd: root, env, encoding: 'utf8', input })
    return { code: done.status, stdout: done.stdout, stderr: done.stderr }
  }
  const rows = (name: string) =>
    readFileSync(join(root, name), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  return { root, run, rows }
}

const DOCS = {
  'docs/a.md': '# 가\n\n가운뎃점·이 있다.\n「낫표」 도 있다.\n',
  'docs/b.md': '# 나\n\n매트릭스를 본다.\n',
}

// korean-check 와 static_check 가 내는 꼴을 섞은 검사기 출력
function checkerOutput(root: string): string {
  return [
    `${root}/docs/a.md:3  실패 [DOT] 가운뎃점: 쉼표로 잇는다`,
    `${root}/docs/a.md:3  제안 [DOT] 고쳐 쓴 줄: 가운뎃점, 이 있다.`,
    `${root}/docs/a.md:4  실패 [QUOTE] 낫표: 따옴표로 바꾼다`,
    'docs/b.md:3: 금지어 "매트릭스" (열 1, 걸린 글자 "매트릭스") — 권장 표현으로',
    'docs/a.md:1: WARN LISTED_ITEMS 책임 설명에 목록을 늘어놓았다 → (A, B, C)',
    'docs/b.md: 코드 펜스 짝이 안 맞음 (``` 1개)',
    '',
  ].join('\n')
}

const RECORD = ['record', '--checker', 'korean-check', '--checker-version', '0.379.0', '--out', 'f.jsonl']

describe('findings record', () => {
  test('검사기 출력의 지적마다 기준 커밋, 검사기 버전, 파일과 줄, 규칙, 원문 해시를 한 줄씩 남긴다', () => {
    const r = repo(DOCS)
    const done = r.run(RECORD, checkerOutput(r.root))
    assert.equal(done.code, 0, done.stderr)
    assert.equal(done.stdout, '기록: 5건, 2개 파일 → f.jsonl\n')
    const rows = r.rows('f.jsonl')
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: r.root, encoding: 'utf8' }).stdout.trim()
    assert.deepEqual(
      rows.map((row) => [row.file, row.line, row.rule, row.severity]),
      [
        ['docs/a.md', 3, 'DOT', 'fail'],
        ['docs/a.md', 4, 'QUOTE', 'fail'],
        ['docs/b.md', 3, '금지어 "매트릭스"', 'fail'],
        ['docs/a.md', 1, 'LISTED_ITEMS', 'warn'],
        ['docs/b.md', null, '코드 펜스 짝이 안 맞음', 'fail'],
      ],
    )
    assert.ok(rows.every((row) => row.commit === head && row.checker === 'korean-check' && row.checkerVersion === '0.379.0'))
    assert.match(rows[0].textHash, /^sha256:[0-9a-f]{16}$/)
    assert.equal(rows[4].textHash, null)
  })

  test('korean-check 금지어 검사의 경고 줄은 경고로 기록한다', () => {
    const r = repo({ 'docs/a.md': '# 제목\n\n설정 + 실행을 본다.\n' })
    // korean-style-check.ts 가 이 파일에 실제로 낸 줄이다
    r.run(RECORD, 'docs/a.md:3: 경고: 인라인 + 연결 — 쉼표나 와/과, 또는 목록으로\n')
    assert.deepEqual(
      r.rows('f.jsonl').map((row) => [row.line, row.rule, row.severity]),
      [[3, '인라인 + 연결', 'warn']],
    )
  })

  test('같은 원문 줄은 같은 해시, 다른 줄은 다른 해시를 받는다', () => {
    const r = repo({ 'docs/a.md': '같은 줄·\n같은 줄·\n다른 줄·\n' })
    r.run(RECORD, 'docs/a.md:1  실패 [DOT] x\ndocs/a.md:2  실패 [DOT] x\ndocs/a.md:3  실패 [DOT] x\n')
    const [one, two, three] = r.rows('f.jsonl').map((row) => row.textHash)
    assert.equal(one, two)
    assert.notEqual(one, three)
  })

  test('해석하지 못한 줄은 버리지 않고 표준 오류에 개수와 원문을 낸다', () => {
    const r = repo(DOCS)
    const done = r.run(RECORD, 'docs/a.md:3  실패 [DOT] x\n알 수 없는 줄\n')
    assert.equal(done.code, 0)
    assert.equal(done.stderr, '해석하지 못한 줄 1개 (데이터에 넣지 않았다):\n  알 수 없는 줄\n')
  })

  test('--append 를 주면 두 검사기의 지적을 한 파일에 모은다', () => {
    const r = repo(DOCS)
    r.run(RECORD, 'docs/a.md:3  실패 [DOT] x\n')
    r.run(['record', '--checker', 'static_check', '--checker-version', '0.8.6', '--out', 'f.jsonl', '--append'], 'docs/a.md:1: PLAN_REF 계획서를 번호로 가리킨다 → plan012\n')
    assert.deepEqual(
      r.rows('f.jsonl').map((row) => [row.checker, row.rule]),
      [
        ['korean-check', 'DOT'],
        ['static_check', 'PLAN_REF'],
      ],
    )
  })

  test('필수 인자가 빠지면 종료 코드 2', () => {
    const r = repo(DOCS)
    assert.equal(r.run(['record', '--checker', 'korean-check', '--out', 'f.jsonl']).code, 2)
  })
})

describe('findings summary', () => {
  test('같은 입력에서 데이터 건수와 리포트 합계가 같다', () => {
    const r = repo(DOCS)
    r.run(RECORD, checkerOutput(r.root))
    const rows = r.rows('f.jsonl')
    const done = r.run(['summary', 'f.jsonl'])
    assert.equal(done.code, 0, done.stderr)
    assert.match(done.stdout, new RegExp(`\\| 지적 \\| ${rows.length}건 \\|`))
    assert.match(done.stdout, new RegExp(`\\| 파일 \\| ${new Set(rows.map((row) => row.file)).size}개 \\|`))
    const ruleSum = [...done.stdout.matchAll(/^\| .+ \| (\d+) \|$/gm)].reduce((sum, m) => sum + Number(m[1]), 0)
    assert.equal(ruleSum, rows.length)
  })

  test('--by file 이면 파일별 건수를 내고 그 합도 데이터 건수와 같다', () => {
    const r = repo(DOCS)
    r.run(RECORD, checkerOutput(r.root))
    const done = r.run(['summary', 'f.jsonl', '--by', 'file'])
    assert.match(done.stdout, /\| `docs\/a\.md` \| 3 \|\n\| `docs\/b\.md` \| 2 \|\n$/)
  })

  test('기준 커밋과 검사기 버전을 집계 머리에 낸다', () => {
    const r = repo(DOCS)
    r.run(RECORD, checkerOutput(r.root))
    const done = r.run(['summary', 'f.jsonl'])
    assert.match(done.stdout, /\| 기준 커밋 \| `[0-9a-f]{12}` \|\n\| 검사기 \| korean-check 0\.379\.0 \|/)
  })
})

describe('findings compare', () => {
  test('앞줄이 밀려 줄 번호가 바뀐 지적은 그대로 남은 것으로 맞춘다', () => {
    const r = repo({ 'docs/a.md': '가·\n나·\n' })
    r.run(RECORD, 'docs/a.md:1  실패 [DOT] x\ndocs/a.md:2  실패 [DOT] x\n')
    writeFileSync(join(r.root, 'approved.jsonl'), readFileSync(join(r.root, 'f.jsonl')))
    writeFileSync(join(r.root, 'docs/a.md'), '새 줄\n가·\n나·\n')
    r.run(RECORD, 'docs/a.md:2  실패 [DOT] x\ndocs/a.md:3  실패 [DOT] x\n')
    const done = r.run(['compare', 'approved.jsonl', 'f.jsonl'])
    assert.equal(done.code, 0, done.stdout)
    assert.match(done.stdout, /\| 그대로 남음 \| 2 \|\n\| 사라짐 \| 0 \|\n\| 새로 생김 \| 0 \|/)
  })

  test('승인한 범위 밖의 새 지적이 있으면 위치를 내고 종료 코드 1, 고친 지적은 사라짐으로 낸다', () => {
    const r = repo({ 'docs/a.md': '가·\n나·\n' })
    r.run(RECORD, 'docs/a.md:1  실패 [DOT] x\ndocs/a.md:2  실패 [DOT] x\n')
    writeFileSync(join(r.root, 'approved.jsonl'), readFileSync(join(r.root, 'f.jsonl')))
    writeFileSync(join(r.root, 'docs/a.md'), '가,\n나·\n「다」\n')
    r.run(RECORD, 'docs/a.md:2  실패 [DOT] x\ndocs/a.md:3  실패 [QUOTE] x\n')
    const done = r.run(['compare', 'approved.jsonl', 'f.jsonl'])
    assert.equal(done.code, 1)
    assert.match(done.stdout, /\| 그대로 남음 \| 1 \|\n\| 사라짐 \| 1 \|\n\| 새로 생김 \| 1 \|/)
    assert.match(done.stdout, /새로 생김 \(승인한 범위 밖\):\n {2}docs\/a\.md:3 QUOTE\n/)
    assert.match(done.stdout, /사라짐:\n {2}docs\/a\.md:1 DOT\n/)
  })

  test('검사기 버전이 다르면 표준 오류로 안내한다', () => {
    const r = repo(DOCS)
    r.run(RECORD, 'docs/a.md:3  실패 [DOT] x\n')
    r.run(['record', '--checker', 'korean-check', '--checker-version', '0.380.0', '--out', 'g.jsonl'], 'docs/a.md:3  실패 [DOT] x\n')
    const done = r.run(['compare', 'f.jsonl', 'g.jsonl'])
    assert.equal(done.code, 0)
    assert.match(done.stderr, /검사기 버전이 다르다 \(korean-check 0\.379\.0 → korean-check 0\.380\.0\)/)
  })
})
