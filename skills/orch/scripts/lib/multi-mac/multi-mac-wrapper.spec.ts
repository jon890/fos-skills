import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { GUARD_DIR, envLines, writeEnvFile } from '../../../hooks/multi-mac-env.ts'
import { makeFixture } from '../../../tests/fixtures/multi-mac.ts'

test('PATH 맨 앞에 놓는 orca 실행 파일은 래퍼에 인자를 넘기고 그 종료 코드를 쓴다', () => {
  const shim = readFileSync(join(GUARD_DIR, 'orca'), 'utf8')
  assert.match(shim, /^#!.*\bnode\b/)
  assert.match(shim, /import\(pathToFileURL\(join\(dirname\(realpathSync\(process\.argv\[1\]\)\), 'orca-wrapper\.ts'\)\)\.href\)/)
  assert.match(shim, /process\.exitCode = wrapper\.main\(process\.argv\.slice\(2\)\)/)
})

test('세션 시작 훅은 빈 PATH 칸과 예전 래퍼 경로를 건너뛰고 현재 래퍼를 앞에 넣는 줄을 만든다', () => {
  const lines = envLines(null, "/current/'bundle/skills/orch/scripts/lib/multi-mac")
  assert.match(lines, /while \[ -n "\$__orch_rest" \]; do __orch_dir="\$\{__orch_rest%%:\*\}"; __orch_rest="\$\{__orch_rest#\*:\}"/)
  assert.ok(lines.includes(`case "$__orch_dir" in ''|*/skills/orch/scripts/lib/multi-mac|*/skills/orch/scripts/lib/multi-mac/) ;; *) __orch_keep="\${__orch_keep:+$__orch_keep:}$__orch_dir" ;; esac`))
  assert.ok(lines.includes("export PATH='/current/'\\''bundle/skills/orch/scripts/lib/multi-mac'${__orch_keep:+:$__orch_keep}"))
  assert.match(lines, /unset __orch_rest __orch_keep __orch_dir/)
})

test('세션 시작 훅은 래퍼와 세션 디렉터리를 적고 여러 번 불러도 같은 경로 정리 줄을 더한다', (t) => {
  const fx = makeFixture()
  t.after(() => rmSync(fx.root, { recursive: true, force: true }))
  const envFile = join(fx.root, 'claude-env')
  const input = JSON.stringify({ hook_event_name: 'SessionStart', cwd: fx.repo })
  writeEnvFile(input, envFile)
  const written = readFileSync(envFile, 'utf8')
  assert.ok(written.includes(`export PATH='${GUARD_DIR}'`))
  assert.ok(written.endsWith(`export ORCH_SESSION_CWD='${fx.repo}'\n`))
  writeEnvFile(input, envFile)
  assert.equal(readFileSync(envFile, 'utf8'), written.repeat(2))
})

// 환경 파일을 위에서 아래로 읽었을 때 남는 시작 폴더와 세션 id. 물려받은 값(inherited)에서 시작하고 unset 줄은 값을 지운다
function rootAfter(file: string, inherited: { root?: string; id?: string } = {}): { root?: string; id?: string } {
  let now = inherited
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const set = /^export ORCH_SESSION_ROOT='([^']*)' ORCH_SESSION_ROOT_ID='([^']*)'$/.exec(line)
    if (set) now = { root: set[1], id: set[2] }
    else if (line === 'unset ORCH_SESSION_ROOT ORCH_SESSION_ROOT_ID') now = {}
  }
  return now
}
const started = (source: string, cwd: string, session = 's1') => JSON.stringify({ hook_event_name: 'SessionStart', source, cwd, session_id: session })

test('세션을 시작하면 띄운 폴더와 세션 id 를 적는다', (t) => {
  const fx = makeFixture()
  t.after(() => rmSync(fx.root, { recursive: true, force: true }))
  const file = join(fx.root, 'claude-env')
  writeEnvFile(started('startup', fx.repo), file, fx.repo)
  assert.deepEqual(rootAfter(file), { root: fx.repo, id: 's1' })
})

test('다른 폴더로 옮긴 뒤 압축해도 띄운 폴더는 그대로이고 세션 작업 디렉터리만 바뀐다', (t) => {
  const fx = makeFixture()
  t.after(() => rmSync(fx.root, { recursive: true, force: true }))
  const file = join(fx.root, 'claude-env')
  writeEnvFile(started('startup', fx.repo), file, fx.repo)
  writeEnvFile(started('compact', fx.outside), file, fx.repo)
  assert.deepEqual(rootAfter(file), { root: fx.repo, id: 's1' })
  assert.ok(readFileSync(file, 'utf8').endsWith(`export ORCH_SESSION_CWD='${fx.outside}'\n`))
})

test('세션을 재개하면 재개하며 띄운 폴더를 적는다', (t) => {
  const fx = makeFixture()
  t.after(() => rmSync(fx.root, { recursive: true, force: true }))
  const file = join(fx.root, 'claude-env')
  writeEnvFile(started('startup', fx.outside), file, fx.outside)
  writeEnvFile(started('resume', fx.outside), file, fx.repo)
  assert.deepEqual(rootAfter(file), { root: fx.repo, id: 's1' })
})

test('부모 세션의 값을 물려받고 시작하면 자기 폴더로 덮고, 자기 폴더를 모르면 물려받은 값을 지운다', (t) => {
  const fx = makeFixture()
  t.after(() => rmSync(fx.root, { recursive: true, force: true }))
  const parent = { root: fx.outside, id: 'parent' }
  const known = join(fx.root, 'known-env')
  writeEnvFile(started('startup', fx.repo, 'child'), known, fx.repo)
  assert.deepEqual(rootAfter(known, parent), { root: fx.repo, id: 'child' })
  const unknown = join(fx.root, 'unknown-env')
  writeEnvFile(started('startup', fx.repo, 'child'), unknown, '')
  assert.deepEqual(rootAfter(unknown, parent), {})
})
