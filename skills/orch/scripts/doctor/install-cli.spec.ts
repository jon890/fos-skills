// install-cli 가 돌지 못하는 사본과 쓰기 실패를 정상으로 내지 않는지 본다. 설치 판정의 나머지는 tests/cli/orch-launcher.spec.ts 가 본다.
import assert from "node:assert/strict"
import fs, { chmodSync, statSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import { test } from "node:test"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { main } from "./install-cli.ts"

const install = (target: string) => inProcess(() => main(["--target", target]))

test("내용이 같아도 실행 권한이 없는 사본은 CURRENT 로 내지 않고 권한을 고친다", async () => {
  const bin = join(tempDir("install-cli-"), "bin")
  const [orch, docker] = [join(bin, "orch"), join(bin, "docker")]
  assert.equal((await install(orch)).code, 0)
  chmodSync(orch, 0o644)
  chmodSync(docker, 0o644)
  const done = await install(orch)
  assert.equal(done.code, 0, done.stderr)
  assert.equal(done.stdout, `CLI-UPDATED ${orch}\nDOCKER-UPDATED ${docker}\n`)
  assert.equal(statSync(orch).mode & 0o777, 0o755)
  assert.equal(statSync(docker).mode & 0o777, 0o755)
})

test("docker 래퍼를 쓰지 못하면 0 이 아니라 1 이다", async (t) => {
  const bin = join(tempDir("install-cli-"), "bin")
  const copy = fs.copyFileSync
  // 관리자 권한으로 도는 CI 에서는 쓰기 금지 폴더로 실패를 만들 수 없어 복사 호출만 바꾼다
  fs.copyFileSync = (from, to) => {
    if (String(to).endsWith("/docker")) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" })
    copy(from, to)
  }
  syncBuiltinESMExports()
  t.after(() => {
    fs.copyFileSync = copy
    syncBuiltinESMExports()
  })
  const done = await install(join(bin, "orch"))
  assert.equal(done.code, 1, done.stdout)
  assert.match(done.stderr, /docker 에 쓰지 못했다: ENOSPC/)
})
