// 남은 GitHub 한도로 자동 대기를 늦추는 배수(gh.ts 의 ghBudgetSlowdown)를 메모리 모델로 본다. 실제 GitHub 는 부르지 않는다
import assert from "node:assert/strict"
import { mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { MemoryGitHub } from "../../../tests/fixtures/github-memory-model.ts"
import { ghBudgetSlowdown, withGhRetryableErrors } from "./gh.ts"
import { withGitHub } from "./port.ts"
import { withRun } from "../proc.ts"
import type { RunResult } from "../proc.ts"

const NOW = Date.now()
const RESET = Math.floor(NOW / 1000) + 1800

// 한도 표시와 같이 ORCH_GH_CACHE=0 이면 읽지 않으므로, 이 테스트 동안만 켜고 공유 파일은 임시 orch 폴더에 둔다
function setup(t: TestContext, cache = "1", machine?: string): string {
  const root = tempDir("gh-slowdown-", t)
  const repo = join(root, "repo")
  mkdirSync(repo)
  const saved = { cache: process.env.ORCH_GH_CACHE, dir: process.env.ORCH_DIR, machine: process.env.ORCH_MACHINE_DIR, host: process.env.GH_HOST }
  process.env.ORCH_GH_CACHE = cache
  process.env.ORCH_DIR = join(root, "orch")
  process.env.ORCH_MACHINE_DIR = machine ?? join(root, "machine")
  process.env.GH_HOST = "github.com"
  t.after(() => {
    for (const [name, value] of [
      ["ORCH_GH_CACHE", saved.cache],
      ["ORCH_DIR", saved.dir],
      ["ORCH_MACHINE_DIR", saved.machine],
      ["GH_HOST", saved.host],
    ] as const) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  return repo
}

// 저장소 위치와 origin 을 묻는 git 에는 저장소 밖이라고 답한다. 프로세스를 띄우지 않고, git 이 아닌 실행은 실패로 본다
const OUTSIDE: RunResult = { code: 128, stdout: "", stderr: "fatal: not a git repository (or any of the parent directories): .git\n", timedOut: false }

function inMemory<T>(memory: MemoryGitHub, action: () => T): T {
  return withGitHub(memory, () =>
    withRun((argv: string[]) => {
      if (argv[0] !== "git") throw new Error(`메모리 가짜 밖의 실행: ${argv.join(" ")}`)
      return OUTSIDE
    }, action),
  )
}

const reads = (memory: MemoryGitHub) => memory.calls.filter((call) => call.method === "checks.rateLimitReset").length

test("남은 GraphQL 한도가 20% 미만이면 4배를 돌려주고, 1분 안의 다음 판정은 한도를 다시 읽지 않는다", (t) => {
  const repo = setup(t)
  const memory = new MemoryGitHub({ rateLimits: { graphql: { remaining: 600, limit: 5000, reset: RESET }, core: { remaining: 4900, limit: 5000, reset: RESET } } })
  inMemory(memory, () => {
    assert.deepEqual(ghBudgetSlowdown(repo, NOW), { factor: 4, resource: "graphql", percent: 12 })
    assert.equal(ghBudgetSlowdown(repo, NOW + 30_000).factor, 4)
    assert.equal(reads(memory), 1, "같은 1분 안에 한도를 두 번 읽었다")
    ghBudgetSlowdown(repo, NOW + 61_000)
    assert.equal(reads(memory), 2, "1분이 지났는데 한도를 다시 읽지 않았다")
  })
})

test("다른 저장소가 1분 안에 읽은 남은 한도를 나눠 쓰고, 다른 계정과 다른 호스트는 따로 읽는다", (t) => {
  const machine = tempDir("gh-slowdown-machine-", t)
  const token = process.env.GH_TOKEN
  t.after(() => {
    if (token === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = token
  })
  const low = { rateLimits: { graphql: { remaining: 600, limit: 5000, reset: RESET } }, rateLimitHeaders: { core: { remaining: 4000, limit: 5000, reset: RESET } } }
  const first = new MemoryGitHub(low)
  const one = setup(t, "1", machine)
  inMemory(first, () => assert.equal(ghBudgetSlowdown(one, NOW).factor, 4))

  const two = setup(t, "1", machine)
  const second = new MemoryGitHub(low)
  inMemory(second, () => assert.equal(ghBudgetSlowdown(two, NOW + 1000).factor, 4))
  assert.equal(second.calls.length, 0, "같은 계정의 남은 한도를 다시 읽었다")

  process.env.GH_TOKEN = "another-account"
  inMemory(second, () => ghBudgetSlowdown(two, NOW + 1000))
  assert.equal(reads(second), 1, "다른 계정이 앞 계정의 값을 썼다")
  process.env.GH_HOST = "ghe.example.com"
  inMemory(second, () => ghBudgetSlowdown(two, NOW + 1000))
  assert.equal(reads(second), 2, "다른 호스트가 앞 호스트의 값을 썼다")
  assert.doesNotMatch(readFileSync(join(machine, "github", "budget.json"), "utf8"), /another-account/)
})

test("한도가 넉넉하면 지금 간격(배수 1)이다", (t) => {
  const repo = setup(t)
  const memory = new MemoryGitHub({ rateLimits: { graphql: { remaining: 4000, limit: 5000, reset: RESET }, core: { remaining: 4000, limit: 5000, reset: RESET } } })
  inMemory(memory, () => assert.deepEqual(ghBudgetSlowdown(repo, NOW), { factor: 1 }))
})

test("한도를 읽지 못하면 지금 간격을 쓴다", (t) => {
  const repo = setup(t)
  const memory = new MemoryGitHub({ rateLimits: { graphql: { remaining: 10, limit: 5000, reset: RESET } } })
  memory.failNext("checks.rateLimitReset", { kind: "offline" })
  inMemory(memory, () => assert.deepEqual(ghBudgetSlowdown(repo, NOW), { factor: 1 }))
})

test("ORCH_GH_CACHE=0 이면 한도를 읽지 않고 지금 간격을 쓴다", (t) => {
  const repo = setup(t, "0")
  const memory = new MemoryGitHub({ rateLimits: { graphql: { remaining: 10, limit: 5000, reset: RESET } } })
  inMemory(memory, () => assert.deepEqual(ghBudgetSlowdown(repo, NOW), { factor: 1 }))
  assert.equal(reads(memory), 0)
})

test("실제 응답 헤더의 남음이 0 이면 rate_limit 이 4000 남았다고 해도 늦추고, 헤더 조회는 5분 동안 나눠 쓴다", (t) => {
  const repo = setup(t)
  const plenty = { remaining: 4000, limit: 5000, reset: RESET }
  const memory = new MemoryGitHub({ rateLimits: { graphql: plenty, core: plenty }, rateLimitHeaders: { core: { remaining: 0, limit: 5000, reset: RESET } } })
  const probes = () => memory.calls.filter((call) => call.method === "checks.rateLimitHeaders").length
  inMemory(memory, () => {
    assert.deepEqual(ghBudgetSlowdown(repo, NOW), { factor: 4, resource: "core", percent: 0 })
    assert.equal(ghBudgetSlowdown(repo, NOW + 61_000).factor, 4)
    assert.equal(probes(), 2, "5분 안에 헤더 조회를 다시 했다")
    ghBudgetSlowdown(repo, NOW + 301_000)
    assert.equal(probes(), 4, "5분이 지났는데 헤더를 다시 읽지 않았다")
  })
})

test("rate_limit 이 헤더보다 적게 남았다고 하면 rate_limit 값을 쓴다", (t) => {
  const repo = setup(t)
  const memory = new MemoryGitHub({
    rateLimits: { graphql: { remaining: 600, limit: 5000, reset: RESET } },
    rateLimitHeaders: { graphql: { remaining: 4000, limit: 5000, reset: RESET } },
  })
  inMemory(memory, () => assert.equal(ghBudgetSlowdown(repo, NOW).factor, 4))
})

test("머지 전 검사 안에서 헤더 조회가 한도나 연결 실패로 끝나도 rate_limit 값으로 늦춘다", (t) => {
  for (const failure of [{ kind: "rateLimit" }, { kind: "offline" }] as const) {
    const repo = setup(t)
    const memory = new MemoryGitHub({ rateLimits: { graphql: { remaining: 600, limit: 5000, reset: RESET } } })
    memory.failNext("checks.rateLimitHeaders", failure)
    inMemory(memory, () => withGhRetryableErrors(() => assert.equal(ghBudgetSlowdown(repo, NOW).factor, 4, failure.kind)))
  }
})

test("머지 전 검사 안에서 헤더 조회가 한도 초과로 끝나면 남음 0 으로 보고 늦춘다", (t) => {
  const repo = setup(t)
  const plenty = { remaining: 4000, limit: 5000, reset: RESET }
  const memory = new MemoryGitHub({ rateLimits: { graphql: plenty, core: plenty } })
  memory.failNext("checks.rateLimitHeaders", { kind: "rateLimit", resetAt: RESET * 1000 })
  inMemory(memory, () => withGhRetryableErrors(() => assert.equal(ghBudgetSlowdown(repo, NOW).factor, 4)))
})

test("머지 전 검사 안에서 rate_limit 조회가 연결 실패로 끝나도 공유해 둔 헤더 값으로 늦춘다", (t) => {
  const repo = setup(t)
  const memory = new MemoryGitHub({ rateLimitHeaders: { core: { remaining: 0, limit: 5000, reset: RESET } } })
  inMemory(memory, () =>
    withGhRetryableErrors(() => {
      assert.equal(ghBudgetSlowdown(repo, NOW).factor, 4)
      memory.failNext("checks.rateLimitReset", { kind: "offline" })
      assert.equal(ghBudgetSlowdown(repo, NOW + 61_000).factor, 4)
    }),
  )
})
