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
