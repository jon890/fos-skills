import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"
import { runCommand } from "../command.ts"
import { copyRepo, git } from "../git.ts"
import { tempDir } from "../temp.ts"

const MEASURE = join(import.meta.dirname, "..", "measure.ts")
const SPAWNING = `import { spawnSync } from 'node:child_process'
import { it } from 'node:test'
it('child', () => {
  spawnSync(process.execPath, ['-e', '0'])
})
`

describe("measure.ts", () => {
  it("자식 프로세스를 띄우는 파일의 전후 기동 수를 센다", () => {
    const { dir } = copyRepo(join(tempDir(), "r"))
    mkdirSync(join(dir, "t"))
    writeFileSync(join(dir, "t/spawn.spec.ts"), SPAWNING)
    git(dir, ["add", "-A"])
    git(dir, ["commit", "-q", "-m", "add"])
    const done = runCommand([process.execPath, MEASURE, "--before", "HEAD", "--after", "HEAD", "--runs", "1", "t/spawn.spec.ts"], { cwd: dir })
    assert.equal(done.code, 0, done.stdout + done.stderr)
    const row = done.stdout.split("\n").find((line) => line.startsWith("| t/spawn.spec.ts"))
    assert.ok(row, done.stdout)
    const cells = row.split("|").map((c) => c.trim())
    const [before, after] = [Number(cells[4]), Number(cells[5])]
    assert.ok(before > 0, row)
    assert.equal(before, after)
    assert.equal(cells[6], "0")
  })

  it("promisify(execFile) 로 띄우는 파일도 세는 실행에서 같은 결과를 받고 한 번으로 센다", () => {
    const { dir } = copyRepo(join(tempDir(), "r"))
    mkdirSync(join(dir, "t"))
    writeFileSync(join(dir, "t/spawn.spec.ts"), SPAWNING)
    writeFileSync(
      join(dir, "t/promise.spec.ts"),
      "import { execFile } from 'node:child_process'\nimport { it } from 'node:test'\nimport { promisify } from 'node:util'\nit('x', async () => {\n  const { stdout } = await promisify(execFile)(process.execPath, ['-p', '7'])\n  if (stdout !== '7\\n') throw new Error(String(stdout))\n})\n",
    )
    git(dir, ["add", "-A"])
    git(dir, ["commit", "-q", "-m", "add"])
    const done = runCommand([process.execPath, MEASURE, "--before", "HEAD", "--after", "HEAD", "--runs", "1", "t/promise.spec.ts", "t/spawn.spec.ts"], { cwd: dir })
    assert.equal(done.code, 0, done.stdout + done.stderr)
    const counts = done.stdout
      .split("\n")
      .filter((line) => line.startsWith("| t/"))
      .map((line) => line.split("|")[4].trim())
    assert.equal(counts[0], counts[1], done.stdout)
  })

  it("기동 수를 세는 실행만 실패하면 표에 적고 1 로 끝난다", () => {
    const { dir } = copyRepo(join(tempDir(), "r"))
    mkdirSync(join(dir, "t"))
    writeFileSync(join(dir, "t/only-count.spec.ts"), "import { it } from 'node:test'\nit('x', () => { if (process.env.TESTKIT_MEASURE_LOG) throw new Error('계측 때만 실패') })\n")
    git(dir, ["add", "-A"])
    git(dir, ["commit", "-q", "-m", "add"])
    const done = runCommand([process.execPath, MEASURE, "--before", "HEAD", "--after", "HEAD", "--runs", "1", "t/only-count.spec.ts"], { cwd: dir })
    assert.equal(done.code, 1, done.stdout + done.stderr)
    assert.match(done.stdout, /기동 수 계측 실패\(전, 후\)/)
  })

  it("모르는 옵션이면 2 다", () => {
    const done = runCommand([process.execPath, MEASURE, "--bogus"])
    assert.equal(done.code, 2)
  })
})
