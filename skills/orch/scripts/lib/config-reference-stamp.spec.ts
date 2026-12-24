// 생성기를 띄우지 못했을 때의 안내가 실제 재시도 시점과 맞는지 본다. 갱신과 보류의 나머지 동작은 config/config-reference.spec.ts 가 본다.
import assert from "node:assert/strict"
import type { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, test } from "node:test"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { refreshInChild, RETRY_MS } from "./config-reference-stamp.ts"

const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test("생성기를 띄우지 못하면 보류가 끝나는 때를 알리고 그때 다시 띄운다", async () => {
  const repo = mkdtempSync(join(tmpdir(), "reference-stamp-"))
  made.push(repo)
  const git = new MemoryGit()
  assert.equal(git.run(["init", "-q", "-b", "main", repo], { cwd: repo }).code, 0)
  mkdirSync(join(repo, ".orch"))
  let spawned = 0
  const broken = (() => {
    spawned += 1
    return { error: new Error("ETIMEDOUT"), status: null }
  }) as unknown as typeof spawnSync
  const at = (now: number) =>
    inProcess(() => void console.log(refreshInChild(repo, resolve(import.meta.dirname, ".."), broken, now)), {
      cwd: repo,
      env: { ORCH_DIR: undefined },
      runner: (argv, opts) => git.run(argv.slice(1), { cwd: opts.cwd }),
    })
  const first = await at(1_000_000)
  assert.equal(first.stdout.trim(), "failed")
  assert.match(first.stderr, new RegExp(`ETIMEDOUT\\. ${RETRY_MS / 60_000}분 뒤의 orch 실행에서 다시 시도한다`))
  // 안내대로다. 그 전에는 다시 띄우지 않는다
  assert.equal((await at(1_000_000 + RETRY_MS - 1)).stdout.trim(), "held")
  assert.equal(spawned, 1)
  assert.equal((await at(1_000_000 + RETRY_MS)).stdout.trim(), "failed")
  assert.equal(spawned, 2)
})
