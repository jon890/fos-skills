// worker-report.ts 를 가짜 Orca 와 GitHub 포트의 메모리 모델로 본다. 보고 종류와 메일 전달 확인을 다룬다.
// 스크립트는 같은 프로세스 실행기(fixtures/github-memory-main.ts)로 돈다. PR 사실은 PR_FACTS(JSON), PR 조회 실패는 VIEW_FAILS 로 꾸민다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('./worker-report.ts', import.meta.url))
const SHA = 'b'.repeat(40)
// send 는 인자를 한 줄로 기록하고 FAKE_SEND_OUT 을 낸다
const FAKE_ORCA = `#!/usr/bin/env bash
for a in "$@"; do printf '[%s]' "$a" >> "$FAKE_LOG"; done; echo >> "$FAKE_LOG"
echo "$FAKE_SEND_OUT"; printf '%s\\n' "\${FAKE_SEND_STDERR:-}" >&2; exit "\${FAKE_SEND_RC:-0}"
`
const RUNNER = fileURLToPath(new URL('../../tests/fixtures/github-memory-main.ts', import.meta.url))
const SENT = '{"ok":true,"result":{"message":{"id":"msg_r"}}}'
const PASSIVE =
  '{"ok":true,"result":{"recordedOnTask":"task_1","dispatchId":"ctx_1","next":"Recorded as passive progress note on task task_1; NOT delivered as mail and did not wake your coordinator."}}'

let tmp: string
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'worker-report-')))
  writeFileSync(join(tmp, 'orca'), FAKE_ORCA)
  chmodSync(join(tmp, 'orca'), 0o755)
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

// PR_FACTS 는 --ready 로 준 PR 의 사실(JSON), VIEW_FAILS 는 PR 조회를 실패로 끝낼 종료 코드다. 둘은 환경이 아니라 메모리 모델로 간다
function invoke(args: string[], out = SENT, rc = 0, cwd?: string, given: NodeJS.ProcessEnv = {}) {
  const { PR_FACTS: facts, VIEW_FAILS: fails, ...extra } = given
  const pr = args.includes('--ready') ? args[args.indexOf('--ready') + 1] : undefined
  const failure = { kind: 'exit', code: Number(fails), stderr: 'gh failed\n' }
  writeFileSync(
    join(tmp, 'memory.json'),
    JSON.stringify({
      state: { prs: facts && pr ? { [pr]: JSON.parse(facts) } : {} },
      failures: fails ? { 'pulls.viewJson': [failure, failure, failure] } : {},
    }),
  )
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`,
    ORCA: join(tmp, 'orca'),
    FAKE_LOG: join(tmp, 'log'),
    FAKE_SEND_OUT: out,
    FAKE_SEND_RC: String(rc),
    ORCH_OUTPUT: 'short',
    GITHUB_MEMORY: join(tmp, 'memory.json'),
    GITHUB_MEMORY_CALLS: join(tmp, 'gh-log'),
    FAKE_GH_CALLS: join(tmp, 'gh-argv'),
    ORCH_GH_CACHE: '0',
    ORCH_DIR: tmp,
    ...extra,
  }
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  // 빠진 --from 을 이 값으로 채운다. 테스트를 띄운 터미널의 값이 섞이지 않게 extra 로 줄 때만 둔다
  if (!('ORCA_TERMINAL_HANDLE' in extra)) delete env.ORCA_TERMINAL_HANDLE
  const result = spawnSync(process.execPath, [RUNNER, SCRIPT, ...args], { encoding: 'utf8', env, cwd })
  let log = ''
  let ghLog = ''
  try {
    log = readFileSync(join(tmp, 'log'), 'utf8')
  } catch {
    /* 부르지 않았다 */
  }
  try {
    ghLog = readFileSync(join(tmp, 'gh-log'), 'utf8')
  } catch {
    /* 실행기가 끝까지 돌지 않았다 */
  }
  // 포트를 거치지 않은 gh 호출은 없어야 한다
  assert.equal(existsSync(join(tmp, 'gh-argv')) ? readFileSync(join(tmp, 'gh-argv'), 'utf8') : '', '')
  return { ...result, log, ghLog }
}

function report(args: string[], out = SENT, rc = 0, cwd?: string, extra: NodeJS.ProcessEnv = {}) {
  return invoke(['--from', 'term_w', '--task-id', 'task_1', '--dispatch-id', 'ctx_1', ...args], out, rc, cwd, extra)
}

function commitRepo(): { dir: string; sha: string } {
  const dir = join(tmp, 'repo')
  mkdirSync(dir)
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' }
  delete gitEnv.GIT_DIR
  delete gitEnv.GIT_WORK_TREE
  const git = (gitArgs: string[]) => {
    const done = spawnSync('git', gitArgs, { cwd: dir, encoding: 'utf8', env: gitEnv })
    assert.equal(done.status, 0, `${gitArgs.join(' ')}: ${done.stderr}`)
    return done
  }
  git(['init', '-q', '-b', 'main'])
  writeFileSync(join(dir, 'f'), 'a\n')
  git(['add', 'f'])
  git(['commit', '-q', '-m', 'a'])
  return { dir, sha: git(['rev-parse', 'HEAD']).stdout.trim() }
}

function gitIn(dir: string, gitArgs: string[]) {
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' }
  delete gitEnv.GIT_DIR
  delete gitEnv.GIT_WORK_TREE
  const done = spawnSync('git', gitArgs, { cwd: dir, encoding: 'utf8', env: gitEnv })
  assert.equal(done.status, 0, `${gitArgs.join(' ')}: ${done.stderr}`)
  return done.stdout.trim()
}

function worktreeAdd(repo: string, dir: string, branch: string): void {
  gitIn(repo, ['worktree', 'add', '-q', '-b', branch, dir])
}

function commitIn(dir: string): string {
  writeFileSync(join(dir, 'g'), 'b\n')
  gitIn(dir, ['add', 'g'])
  gitIn(dir, ['commit', '-q', '-m', 'b'])
  return gitIn(dir, ['rev-parse', 'HEAD'])
}

// origin(bare) 에 main 을 올리고 feat/x 브랜치에서 계획 폴더를 더한다. keep 이 거짓이면 그 폴더를 지우는 커밋을 더한다
function planRepo(keep: boolean): { dir: string; sha: string } {
  const { dir } = commitRepo()
  const origin = join(tmp, 'origin.git')
  gitIn(tmp, ['init', '-q', '--bare', origin])
  gitIn(dir, ['remote', 'add', 'origin', origin])
  gitIn(dir, ['push', '-q', 'origin', 'main'])
  gitIn(dir, ['checkout', '-q', '-b', 'feat/x'])
  const plan = join(dir, 'docs/features/demo/tasks/feat-x')
  mkdirSync(plan, { recursive: true })
  writeFileSync(join(plan, 'phase-01.md'), '# 계획\n')
  writeFileSync(join(dir, 'code.ts'), 'export {}\n')
  gitIn(dir, ['add', '.'])
  gitIn(dir, ['commit', '-q', '-m', 'plan'])
  if (!keep) {
    gitIn(dir, ['rm', '-q', '-r', 'docs/features/demo/tasks/feat-x'])
    gitIn(dir, ['commit', '-q', '-m', 'drop plan'])
  }
  return { dir, sha: gitIn(dir, ['rev-parse', 'HEAD']) }
}

describe('worker-report', () => {
  test('본문 파일이나 본문 안의 경로가 옛 handoff/ 면 보내지 않고 옮긴 곳 안내와 함께 2 로 끝난다', () => {
    const old = join(tmp, 'handoff', 'pr-12', 'body.md')
    mkdirSync(join(tmp, 'handoff', 'pr-12'), { recursive: true })
    writeFileSync(old, '본문')
    const byFile = report(['--body-file', old])
    assert.equal(byFile.status, 2, byFile.stderr)
    assert.match(byFile.stderr, /worker-report: 옛 handoff\/ 는 더 읽지 않는다/)
    // 정리가 이미 옮겨 옛 파일이 없어도 읽기 오류 대신 옮긴 곳을 알린다
    const moved = join(tmp, 'from-workers', 'pr-12', 'body.md')
    mkdirSync(join(tmp, 'from-workers', 'pr-12'), { recursive: true })
    writeFileSync(moved, '본문')
    mkdirSync(join(tmp, 'state'), { recursive: true })
    writeFileSync(join(tmp, 'state', 'from-workers-moves.json'), JSON.stringify({ migratedAt: 'x', moves: [{ from: old, to: moved, at: 'x' }] }))
    rmSync(old)
    const gone = report(['--body-file', old])
    assert.equal(gone.status, 2, gone.stderr)
    assert.equal(gone.stderr.trim(), `worker-report: 옛 handoff/ 경로다: ${old}. 옮긴 곳: ${moved}`)
    const inBody = report(['--body', `대신 게시할 본문: ${old}`])
    assert.equal(inBody.status, 2, inBody.stderr)
    assert.equal(inBody.log, '', '메일을 보내지 않는다')
  })

  test('--ready 는 준비됨 줄을 merge_ready 로 보내고 메시지 ID 를 낸다', () => {
    const r = report(['--ready', '42', '--head', SHA])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /^REPORTED msg_r/)
    assert.match(r.log, /\[--type\]\[merge_ready\]/)
    assert.match(r.log, new RegExp(`\\[--body\\]\\[준비됨 #42, head ${SHA}\\]`))
    assert.match(r.log, /\[--task-id\]\[task_1\]\[--dispatch-id\]\[ctx_1\]/)
    // --head 를 주면 head 는 묻지 않고 계획 폴더 검사에 쓸 기준 브랜치만 읽는다
    assert.equal(r.ghLog, 'pulls.viewJson 42 baseRefName {"cache":false}\n')
  })

  test('--head 가 없으면 PR head 가 로컬 HEAD 와 같을 때 그 SHA 로 보낸다', () => {
    const repo = commitRepo()
    const r = report(['--ready', '42'], SENT, 0, repo.dir, { PR_FACTS: JSON.stringify({ headRefOid: repo.sha.toUpperCase() }) })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.ghLog, /^pulls\.viewJson 42 headRefOid,headRefName,baseRefName /m)
    assert.match(r.log, new RegExp(`\\[--body\\]\\[준비됨 #42, head ${repo.sha}\\]`))
  })

  test('PR head 와 로컬 HEAD 가 다르고 PR 브랜치 이름도 없으면 보내지 않고 두 SHA 와 --head 안내와 함께 2 다', () => {
    const repo = commitRepo()
    const remote = 'a'.repeat(40)
    const r = report(['--ready', '42'], SENT, 0, repo.dir, { PR_FACTS: JSON.stringify({ headRefOid: remote }) })
    assert.equal(r.status, 2, r.stderr)
    assert.equal(r.log, '')
    assert.match(r.stderr, new RegExp(`PR #42 의 head ${remote} 와 로컬 HEAD ${repo.sha} 가 다르고 PR 의 브랜치 이름을 읽지 못했다`))
    assert.match(r.stderr, /push 하지 않았거나 PR 이 앞서 있다/)
    assert.match(r.stderr, new RegExp(`--head ${remote} 로 직접 넘길 수 있다`))
  })

  test('PR head 가 지금 폴더와 달라도 PR 브랜치를 체크아웃한 다른 워크트리의 HEAD 와 같으면 그 SHA 로 보낸다', () => {
    const repo = commitRepo()
    const other = join(tmp, 'feature-tree')
    worktreeAdd(repo.dir, other, 'feat/x')
    const head = commitIn(other)
    const r = report(['--ready', '42'], SENT, 0, repo.dir, { PR_FACTS: JSON.stringify({ headRefOid: head, headRefName: 'feat/x' }) })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.log, new RegExp(`\\[--body\\]\\[준비됨 #42, head ${head}\\]`))
  })

  test('PR 브랜치 워크트리의 HEAD 도 PR head 와 다르면 보내지 않고 그 워크트리와 --head 안내를 보인다', () => {
    const repo = commitRepo()
    const other = join(tmp, 'feature-tree')
    worktreeAdd(repo.dir, other, 'feat/x')
    const remote = 'a'.repeat(40)
    const r = report(['--ready', '42'], SENT, 0, repo.dir, { PR_FACTS: JSON.stringify({ headRefOid: remote, headRefName: 'feat/x' }) })
    assert.equal(r.status, 2, r.stderr)
    assert.equal(r.log, '')
    assert.match(r.stderr, new RegExp(`feat/x 워크트리\\(.*feature-tree\\)의 HEAD ${repo.sha} 가 다르다`))
    assert.match(r.stderr, new RegExp(`--head ${remote} 로 직접 넘길 수 있다`))
  })

  test('PR 브랜치를 체크아웃한 워크트리가 없으면 보내지 않고 --head 로 직접 넘기는 길을 안내한다', () => {
    const repo = commitRepo()
    const remote = 'a'.repeat(40)
    const r = report(['--ready', '42'], SENT, 0, repo.dir, { PR_FACTS: JSON.stringify({ headRefOid: remote, headRefName: 'feat/elsewhere' }) })
    assert.equal(r.status, 2, r.stderr)
    assert.equal(r.log, '')
    assert.match(r.stderr, /feat\/elsewhere 를 체크아웃한 워크트리가 없다/)
    assert.match(r.stderr, new RegExp(`--head ${remote} 로 직접 넘길 수 있다`))
  })

  test('PR head 조회가 실패하면 로컬 HEAD 로 보내고 경고 한 줄을 낸다', () => {
    const repo = commitRepo()
    const failed = report(['--ready', '42'], SENT, 0, repo.dir, { VIEW_FAILS: '1' })
    assert.equal(failed.status, 0, failed.stderr)
    assert.match(failed.stderr, /worker-report: PR head 를 읽지 못해 로컬 HEAD 를 쓴다/)
    assert.match(failed.stderr, /기준 브랜치를 읽지 못해 계획 폴더를 확인하지 않고 보낸다/)
    assert.equal(failed.stderr.trim().split('\n').length, 2)
    assert.match(failed.log, new RegExp(`\\[--body\\]\\[준비됨 #42, head ${repo.sha}\\]`))

    const bad = report(['--ready', '7'], SENT, 0, repo.dir, { PR_FACTS: '{"headRefOid":"abc"}' })
    assert.equal(bad.status, 0, bad.stderr)
    assert.match(bad.stderr, /PR head 를 읽지 못해 로컬 HEAD 를 쓴다/)
    assert.match(bad.log, new RegExp(`준비됨 #7, head ${repo.sha}`))
  })

  test('로컬 HEAD 를 읽지 못하면 gh 를 부르지 않고 2 다', () => {
    const bare = join(tmp, 'empty')
    mkdirSync(bare)
    const r = report(['--ready', '42'], SENT, 0, bare)
    assert.equal(r.status, 2, r.stderr)
    assert.match(r.stderr, /HEAD 를 읽지 못했다/)
    assert.equal(r.log, '')
    assert.equal(r.ghLog, '')
  })

  test('준비됨 보고는 기준 브랜치에 없는 계획 폴더가 남았으면 보내지 않고 지울 경로를 알린다', () => {
    const { dir, sha } = planRepo(true)
    const r = report(['--ready', '42'], SENT, 0, dir, { PR_FACTS: JSON.stringify({ headRefOid: sha, headRefName: 'feat/x', baseRefName: 'main' }) })
    assert.equal(r.status, 2, r.stderr)
    assert.equal(r.log, '')
    assert.match(r.stderr, /PR #42 에 기준 브랜치\(main\)에 없는 계획 폴더가 남아 준비됨을 보내지 않는다/)
    assert.match(r.stderr, /지울 계획 폴더: docs\/features\/demo\/tasks\/feat-x/)
    assert.match(r.stderr, /plan_folders\.ts --base main/)
  })

  test('준비됨 보고는 계획 폴더를 지운 뒤면 그대로 보낸다', () => {
    const { dir, sha } = planRepo(false)
    const r = report(['--ready', '42', '--head', sha], SENT, 0, dir, { PR_FACTS: JSON.stringify({ baseRefName: 'main' }) })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.log, new RegExp(`\\[--body\\]\\[준비됨 #42, head ${sha}\\]`))
    assert.doesNotMatch(r.stderr, /계획 폴더/)
  })

  test('준비됨 보고는 --head 로 준 커밋을 체크아웃한 워크트리에서 계획 폴더를 본다', () => {
    const { dir, sha: dirty } = planRepo(true)
    // 같은 저장소의 다른 워크트리에 계획 폴더가 없는 브랜치를 둔다
    const clean = join(tmp, 'clean')
    gitIn(dir, ['worktree', 'add', '-q', '-b', 'feat/clean', clean, 'main'])
    const cleanSha = commitIn(clean)
    const gh = { PR_FACTS: JSON.stringify({ baseRefName: 'main' }) }
    // 지금 폴더에는 계획 폴더가 있어도, 보고할 커밋이 깨끗하면 보낸다
    const pass = report(['--ready', '42', '--head', cleanSha], SENT, 0, dir, gh)
    assert.equal(pass.status, 0, pass.stderr)
    assert.match(pass.log, new RegExp(`준비됨 #42, head ${cleanSha}`))
    // 지금 폴더가 깨끗해도, 보고할 커밋에 계획 폴더가 남았으면 거절한다
    const refused = report(['--ready', '42', '--head', dirty], SENT, 0, clean, gh)
    assert.equal(refused.status, 2, refused.stderr)
    assert.equal(refused.log, pass.log) // 같은 테스트의 fake 기록이 쌓인다. 거절은 보내지 않아 늘지 않는다
    assert.match(refused.stderr, /지울 계획 폴더: docs\/features\/demo\/tasks\/feat-x/)
    // 그 커밋을 체크아웃한 워크트리가 없으면 경고만 내고 보낸다
    const none = report(['--ready', '42', '--head', SHA], SENT, 0, dir, gh)
    assert.equal(none.status, 0, none.stderr)
    assert.match(none.stderr, new RegExp(`head ${SHA} 를 체크아웃한 워크트리가 없어 계획 폴더를 확인하지 않고 보낸다`))
  })

  test('준비됨 보고는 계획 폴더 검사가 돌지 못하면 경고하고 보낸다', () => {
    const repo = commitRepo()
    const r = report(['--ready', '42', '--head', repo.sha], SENT, 0, repo.dir, { PR_FACTS: JSON.stringify({ baseRefName: 'main' }) })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stderr, /계획 폴더를 확인하지 못하고 보낸다\(plan_folders: origin\/main 를 받지 못했다\)/)
    assert.match(r.log, /준비됨 #42/)
  })

  test('--body 는 둘째 줄부터 붙고 제목은 첫 줄이다', () => {
    const r = report(['--ready', '42', '--head', SHA, '--body', 'HOLD: 리뷰 대기'])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.log, new RegExp(`\\[--subject\\]\\[준비됨 #42, head ${SHA}\\]`))
    assert.match(r.log, /HOLD: 리뷰 대기\]/)
  })

  test('옛 설치본 경고가 stderr 에 섞이고 JSON 이 여러 줄이어도 메시지 ID 를 읽어 REPORTED 와 0 이다', () => {
    const pretty = JSON.stringify({ ok: true, result: { message: { id: 'msg_r' } } }, null, 2)
    const r = report(['--ready', '42', '--head', SHA], pretty, 0, undefined, { FAKE_SEND_STDERR: 'STALE-BUNDLE orch: /cache/0.201.0 는 현재 설치본과 다르다' })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /^REPORTED msg_r/)
  })

  test('진행 메모로만 남은 응답은 PASSIVE 와 4 다', () => {
    const r = report(['--body', '검증 요청: #42'], PASSIVE)
    assert.match(r.log, /\[--type\]\[question\]/)
    assert.equal(r.status, 4)
    assert.match(r.stdout, /^PASSIVE/)
  })

  test('메시지 ID 가 없으면 메일로 갔는지 몰라 4 다', () => {
    const r = report(['--body', '검증 요청'], '{"ok":true,"result":{}}')
    assert.equal(r.status, 4)
  })

  test('send 실패는 2 다', () => {
    assert.equal(report(['--body', 'x'], '{"ok":false}', 1).status, 2)
  })

  test('잘못된 PR 번호와 SHA, 빈 본문은 보내지 않고 2 다', () => {
    for (const args of [['--ready', 'abc', '--head', SHA], ['--ready', '1', '--head', 'abc'], [], ['--head', SHA, '--body', 'x']]) {
      const r = report(args)
      assert.equal(r.status, 2, args.join(' '))
      assert.equal(r.log, '')
    }
  })

  test('빠진 필수 인자를 한 번에 모두 알리고 2 로 끝난다', () => {
    const all = invoke([])
    assert.equal(all.status, 2)
    assert.equal(all.log, '')
    assert.equal((all.stderr.match(/사용법:/g) ?? []).length, 1)
    assert.match(all.stderr, /worker-report: --from, --task-id, --dispatch-id 가 필요하다\. dispatch 머리말의 값을 쓴다/)

    const two = invoke(['--task-id', 'task_1', '--body', 'x'])
    assert.equal(two.status, 2)
    assert.equal(two.log, '')
    assert.match(two.stderr, /worker-report: --from, --dispatch-id 가 필요하다\. dispatch 머리말의 값을 쓴다/)

    for (const [name, args] of [
      ['--from', ['--task-id', 'task_1', '--dispatch-id', 'ctx_1', '--body', 'x']],
      ['--task-id', ['--from', 'term_w', '--dispatch-id', 'ctx_1', '--body', 'x']],
      ['--dispatch-id', ['--from', 'term_w', '--task-id', 'task_1', '--body', 'x']],
    ] as const) {
      const one = invoke([...args])
      assert.equal(one.status, 2, name)
      // Task 와 Dispatch 를 찾으려고 check 는 부를 수 있지만 send 는 하지 않는다
      assert.doesNotMatch(one.log, /\[send\]/, name)
      const line = one.stderr.split('\n').find((row) => row.startsWith('worker-report:')) ?? ''
      assert.equal(line, `worker-report: ${name} 가 필요하다. dispatch 머리말의 값을 쓴다`)
    }
  })
})
