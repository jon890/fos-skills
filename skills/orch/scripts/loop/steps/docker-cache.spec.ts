// 느린 틱이 빌드 캐시 줄이기 작업을 띄울지의 판단과, 루프 틱에서 실제로 띄우는 명령을 본다. 작업 자체는 ../docker-cache-job.spec.ts 가 본다.
import "../../../tests/helpers/session-env.ts"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { chain, fakeOrca, loopCall } from "../../../tests/helpers/loop-inproc.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import { ConfigError } from "../../core/config.ts"
import { withDetached } from "../../lib/proc.ts"
import { runDockerCacheStep, type DockerCacheStepIo } from "./docker-cache.ts"
import { parseDockerCache, type DockerCacheRun } from "./docker-cache.schema.ts"

const DAY = 24 * 60 * 60 * 1000
const NOW = 1_800_000_000_000
const ran = (over: Partial<DockerCacheRun> = {}): DockerCacheRun => ({ finished_at: NOW - 1000, limit_gb: 20, failed_days: 0, failure_told: false, ...over })

async function step(over: Partial<DockerCacheStepIo> = {}) {
  let launches = 0
  const lines: string[] = []
  const result = await runDockerCacheStep({
    limitGb: () => 20,
    nowMs: () => NOW,
    readRun: () => null,
    launch: async () => {
      launches += 1
      return { ok: true, pid: 1 }
    },
    log: (line) => lines.push(line),
    ...over,
  })
  assert.deepEqual(result, {}, "오류를 틱의 errors 에 넣지 않는다")
  return { launches, lines }
}

test("끝낸 지 하루가 지났거나 상한이 바뀌었거나 시각이 미래면 띄운다", async () => {
  assert.equal((await step()).launches, 1)
  assert.equal((await step({ readRun: () => ran() })).launches, 0)
  assert.equal((await step({ readRun: () => ran({ failed_days: 2 }) })).launches, 0, "실패한 날도 다음 날 다시 한다")
  assert.equal((await step({ readRun: () => ran({ finished_at: NOW - DAY }) })).launches, 1)
  assert.equal((await step({ readRun: () => ran({ limit_gb: 10 }) })).launches, 1)
  assert.equal((await step({ readRun: () => ran({ finished_at: NOW + 1000 }) })).launches, 1)
})

test("꺼져 있으면 상태 파일도 읽지 않는다", async () => {
  const never = () => {
    throw new Error("읽으면 안 된다")
  }
  assert.deepEqual(await step({ limitGb: () => false, readRun: never, launch: never }), { launches: 0, lines: [] })
})

test("설정이 틀리거나 띄우지 못하면 로그 한 줄만 남기고 틱을 이어 간다", async () => {
  const cases: [Partial<DockerCacheStepIo>, RegExp][] = [
    [{ limitGb: () => assert.fail(new ConfigError("machine.docker_cache_gb: 틀렸다")) }, /^DOCKER-CACHE-SKIP config /],
    [{ launch: async () => ({ ok: false, error: "spawn EAGAIN" }) }, /^DOCKER-CACHE-FAIL 작업을 띄우지 못했다: spawn EAGAIN$/],
    [{ launch: () => Promise.reject(new Error("ENOSPC")) }, /^DOCKER-CACHE-FAIL ENOSPC$/],
  ]
  for (const [over, line] of cases) {
    const { lines } = await step(over)
    assert.equal(lines.length, 1)
    assert.match(lines[0], line)
  }
})

test("상태 파일의 형식이 틀리면 돈 적이 없는 것이다", () => {
  assert.deepEqual(parseDockerCache(ran()), ran())
  for (const wrong of [null, [], {}, { ...ran(), finished_at: "1" }, { ...ran(), failure_told: 1 }]) assert.equal(parseDockerCache(wrong), null)
})

// 루프 틱 하나. 띄운 명령과 틱 결과를 낸다
async function tick(t: TestContext, machine: Record<string, unknown>, args: string[]) {
  const root = tempDir("docker-cache-step-", t)
  const repo = join(root, "repo")
  const orch = join(root, "orch")
  const config = join(root, "machine.json")
  mkdirSync(join(repo, ".git"), { recursive: true })
  mkdirSync(orch)
  writeFileSync(config, JSON.stringify({ machine: { disk_free_gb: 0, ...machine } }))
  const launched: string[][] = []
  const done = await withDetached(
    async (argv) => {
      launched.push(argv)
      return { ok: true, pid: 1 }
    },
    () =>
      loopCall(["--repo", repo, "--run", "r", "--tick", "--tick-number", "1", ...args], {
        env: { ORCH_DIR: orch, ORCH_MACHINE_DIR: join(root, "machine"), ORCH_MACHINE_CONFIG: config, ORCA: "orca", GH: join(root, "no-gh"), GIT_CEILING_DIRECTORIES: root },
        runner: chain(fakeOrca().runner, repoGit),
      }),
  )
  assert.equal(done.code, 0, done.stderr)
  const left = existsSync(join(root, "machine")) ? readdirSync(join(root, "machine")).filter((name) => name.startsWith("docker-")) : []
  return { repo, left, docker: done.spawned.filter((argv) => argv[0] === "docker"), jobs: launched.filter((argv) => argv.some((arg) => arg.endsWith("docker-cache-job.ts"))) }
}

test("켠 컴퓨터의 느린 틱은 작업을 틱 밖에 띄우고 기다리지 않는다. 빠른 틱은 띄우지 않는다", async (t) => {
  const slow = await tick(t, { docker_cache_gb: 20 }, ["--slow"])
  assert.equal(slow.jobs.length, 1)
  assert.deepEqual(slow.jobs[0].slice(-4), ["--repo", slow.repo, "--run", "r"])
  assert.ok(existsSync(slow.jobs[0].find((arg) => arg.endsWith("docker-cache-job.ts"))!))
  assert.deepEqual(slow.docker, [])
  assert.deepEqual((await tick(t, { docker_cache_gb: 20 }, ["--fast"])).jobs, [])
})

test("꺼진 컴퓨터의 느린 틱은 작업을 띄우지 않고 Docker 명령, 잠금, 상태 파일도 없다", async (t) => {
  for (const machine of [{}, { docker_cache_gb: false }]) {
    const { jobs, docker, left } = await tick(t, machine, ["--slow"])
    assert.deepEqual({ jobs, docker, left }, { jobs: [], docker: [], left: [] })
  }
})
