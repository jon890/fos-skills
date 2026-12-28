// 루프가 꺼진 다른 저장소를 차례로 보는 단계다. 자식(cleanup sweep --other-repo)은 띄우지 않고 받은 인자와 환경만 남긴다.
// git, orca, ps 는 메모리 가짜이고 머신 폴더는 임시 폴더다. 자식이 하는 일은 cleanup/cleanup-sweep-other-repo.spec.ts 가 본다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, describe, mock } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { fx, git, has, inWorld, makeRepo } from "../../../tests/fixtures/cleanup-sweep.ts"
import { OrcaRuns } from "../../../tests/fixtures/orca-runs.ts"
import { ProcessTable } from "../../../tests/fixtures/process-table.ts"
import { dedicatedFolder, loadTurns, saveTurns } from "../../lib/cleanup/orphan-repos.ts"
import { anyLoop, tryLoopLock } from "../../lib/coordinator/loop-lock.ts"
import { loopFile } from "../../lib/coordinator/loop.ts"
import { saveText } from "../../lib/fs.ts"
import { withRunAsync, type RunResult } from "../../lib/proc.ts"
import type { StepContext, StepState } from "./context.ts"
import { sweepOtherRepos } from "./orphan-repos.ts"
import { setLogFile } from "./shared.ts"

const MIN = 60_000
const OTHER_LOOP = 900_004_200
type Child = { repo: string; args: string[]; env: Record<string, string | undefined> }

let table: ProcessTable
let orca: OrcaRuns
let children: Child[]
// 자식 하나가 하는 일. 기본은 바로 성공한다
let child: (given: Child) => Partial<RunResult>
let lock: string
let logged: string

beforeEach(() => {
  table = new ProcessTable()
  table.add(process.pid, "node /x/orch-loop.ts --repo /own --tick --slow")
  fx.answers.set(join(fx.bin, "ps"), (args) => table.ps(args))
  orca = new OrcaRuns().install()
  orca.repos = [fx.repo]
  children = []
  child = () => ({})
  lock = join(fx.tmp, "machine", "orphan-repos.lock")
  logged = join(fx.tmp, "step.log")
  setLogFile(logged)
})

afterEach(() => {
  setLogFile(null)
  mock.timers.reset()
})

// 루프가 꺼졌고 orch 로 워크트리를 만든 저장소. host 는 원격의 호스트다
function target(name: string, host?: string): string {
  const repo = makeRepo(name)
  git("-C", repo, "remote", "set-head", "origin", "main")
  if (host) git("-C", repo, "remote", "set-url", "origin", `https://${host}/o/${name}.git`)
  mkdirSync(join(repo, ".orch"), { recursive: true })
  mkdirSync(dedicatedFolder(repo), { recursive: true })
  orca.repos.push(repo)
  return repo
}

async function inStep<T>(action: () => T | Promise<T>, env: NodeJS.ProcessEnv = {}): Promise<T> {
  const before = { ...process.env }
  Object.assign(process.env, fx.env, { ORCH_MACHINE_DIR: join(fx.tmp, "machine") })
  delete process.env.ORCH_DIR
  Object.assign(process.env, env)
  try {
    return await inWorld(() =>
      withRunAsync(
        async (argv, opts) => {
          const args = argv.slice(argv.indexOf("--repo"))
          const given = { repo: args[1], args, env: opts?.env ?? {} }
          children.push(given)
          return { code: 0, stdout: "", stderr: "", timedOut: false, ...child(given) }
        },
        () => table.within(action),
      ),
    )
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key]
    Object.assign(process.env, before)
  }
}

const step = (over: Partial<StepContext> = {}, env: NodeJS.ProcessEnv = {}) =>
  inStep(() => sweepOtherRepos({ repo: fx.repo, primary: "run_loop", slowSec: 300, ...over } as StepContext, {} as StepState), env)

const seen = () => children.map((given) => given.repo)
const turns = () => inStep(() => loadTurns())
const ago = (minutes: number) => ({ checked_at: new Date(Date.now() - minutes * MIN).toISOString() })
const log = () => (existsSync(logged) ? readFileSync(logged, "utf8") : "")

describe("볼 저장소와 넘기는 값", () => {
  test("루프가 꺼진 저장소마다 정리 명령을 띄우고 이 루프의 저장소는 띄우지 않는다", async () => {
    const [a, b] = [target("a"), target("b")]
    await step()
    assert.deepEqual(seen().sort(), [a, b].sort())
    const args = children[0].args.slice(2)
    const until = Number(args.splice(args.indexOf("--until"), 2)[1])
    assert.ok(until > Date.now() && until <= Date.now() + 2 * MIN, "새 저장소를 시작할 수 있는 시간까지다")
    assert.deepEqual(args, ["--other-repo", "--orphans", "--apply", "--notice-run", "run_loop"])
  })

  test("삭제가 기한에 걸린 저장소는 다음 틱에 30분을 기다리지 않고 먼저 하나는 지우게 띄우고, 이어서 또 걸려도 다시 먼저 보지 않는다", async () => {
    const [a, b] = [target("a"), target("b")]
    child = ({ repo }) => (repo === a ? { stdout: `ORPHAN-DEFERRED ${a}: 기한이 지나 3개를 다음 차례로 넘긴다\n` } : {})
    await step()
    assert.deepEqual([(await turns())[a].deferred, (await turns())[b].deferred], [true, undefined])
    has(log(), `${a} ORPHAN-DEFERRED`)
    children = []
    await inStep(async () => saveTurns({ ...loadTurns(), [b]: ago(60) }))
    await step()
    assert.deepEqual(seen(), [a, b], "오래 못 본 b 보다 먼저 보고, b 를 막지 않는다")
    assert.ok(children[0].args.includes("--at-least-one"))
    assert.ok(!children[1].args.includes("--at-least-one"))
    assert.equal((await turns())[a].deferred, undefined)
    children = []
    await step()
    assert.deepEqual(seen(), [])
  })

  test("자식에게 저장소를 바꾸는 환경 변수를 물려주지 않고 worker 목록은 나눠 쓰게 한다", async () => {
    target("a")
    target("b")
    await step({}, { GH_REPO: "o/own", GIT_DIR: "/own/.git", GIT_WORK_TREE: "/own" })
    for (const { env } of children) for (const name of ["ORCH_DIR", "GH_REPO", "GIT_DIR", "GIT_WORK_TREE"]) assert.ok(name in env && env[name] === undefined, `${name} 를 물려준다`)
    assert.ok(children[0].env.ORCH_SWEEP_CACHE)
    assert.equal(children[0].env.ORCH_SWEEP_CACHE, children[1].env.ORCH_SWEEP_CACHE)
  })

  test("orch 로 워크트리를 만든 흔적이 없는 저장소는 보지 않는다", async () => {
    const plain = makeRepo("plain")
    const onlyConfig = makeRepo("only-config")
    mkdirSync(join(onlyConfig, ".orch"))
    writeFileSync(join(onlyConfig, ".orch", "config.json"), "{}")
    orca.repos.push(plain, onlyConfig)
    await step()
    assert.deepEqual(seen(), [])
    assert.deepEqual(await turns(), {})
  })

  test("폴더가 사라진 저장소는 넘기고 나머지를 본다", async () => {
    orca.repos.push(join(fx.tmp, "gone"))
    const a = target("a")
    await step()
    assert.deepEqual(seen(), [a])
  })

  test("이 루프가 ORCH_DIR 를 쓰면 다른 저장소를 보지 않는다", async () => {
    target("a")
    await step({}, { ORCH_DIR: join(fx.tmp, "elsewhere") })
    assert.deepEqual(seen(), [])
    assert.ok(!existsSync(lock))
  })

  test("저장소의 루프가 켜져 있으면 띄우지 않고 이유를 남긴다", async () => {
    const a = target("a")
    table.add(OTHER_LOOP, `node /x/orch-loop.ts --repo ${a} --foreground`)
    await inStep(() => saveText(loopFile(a), JSON.stringify({ pid: OTHER_LOOP, run: "run_a", tick_sec: 60, alive_at: new Date().toISOString() })))
    await step()
    assert.deepEqual(seen(), [])
    assert.equal((await turns())[a].skipped, "루프가 돈다")
  })
})

describe("한 루프만 맡기", () => {
  const hold = (pid: number) => {
    mkdirSync(join(fx.tmp, "machine"), { recursive: true })
    writeFileSync(lock, String(pid))
  }

  test("한 루프가 도는 동안 다른 루프는 잠금을 잡지 못하고, 끝나면 잠금이 풀린다", async () => {
    target("a")
    let second: unknown
    child = () => {
      second = tryLoopLock(lock, anyLoop, OTHER_LOOP)
      return {}
    }
    await step()
    assert.deepEqual(second, { holder: process.pid })
    assert.ok(!existsSync(lock))
  })

  test("다른 루프가 잠금을 쥐고 있으면 이번 차례를 건너뛰고 그 잠금을 지우지 않는다", async () => {
    target("a")
    hold(table.add(OTHER_LOOP, "node /x/orch-loop.ts --repo /other --tick --slow"))
    await step()
    assert.deepEqual(seen(), [])
    assert.equal(readFileSync(lock, "utf8"), String(OTHER_LOOP))
  })

  test("잠금을 쥔 루프가 죽었거나 그 pid 를 다른 프로그램이 받았으면 회수해 이어 본다", async () => {
    const a = target("a")
    hold(OTHER_LOOP)
    await step()
    assert.deepEqual(seen(), [a])
    await inStep(() => saveTurns({}))
    hold(table.add(OTHER_LOOP, "node server.js"))
    await step()
    assert.deepEqual(seen(), [a, a])
  })

  test("잠금보다 늦게 시작한 루프가 그 pid 를 다시 받았으면 죽은 잠금으로 보고 회수한다", async () => {
    const a = target("a")
    const [, week, day, month, year, time] = /^(\w+), (\d+) (\w+) (\d+) ([\d:]+)/.exec(new Date().toUTCString())!
    hold(table.add(OTHER_LOOP, "node /x/orch-loop.ts --repo /other --tick --slow", 1, `${week} ${month} ${day} ${time} ${year}`))
    const old = new Date(Date.now() - 60 * MIN)
    utimesSync(lock, old, old)
    await step()
    assert.deepEqual(seen(), [a])
  })
})

describe("차례와 시간", () => {
  test("30분이 지난 저장소만 오래 못 본 순서로 본다", async () => {
    const [a, b, c, d] = ["a", "b", "c", "d"].map((name) => target(name))
    await inStep(() => saveTurns({ [a]: ago(31), [b]: ago(29), [c]: ago(90) }))
    await step()
    assert.deepEqual(seen(), [d, c, a])
    await step()
    assert.equal(children.length, 3)
  })

  test("Orca 에서 빠진 저장소의 차례 기록은 지운다", async () => {
    const a = target("a")
    await inStep(() => saveTurns({ "/removed": ago(90) }))
    await step()
    assert.deepEqual(Object.keys(await turns()), [a])
  })

  for (const [what, slowSec, limit] of [
    ["느린 틱이 따로 있으면 2분", 300, 2 * MIN],
    ["모든 단계가 한 틱에 돌면 30초", null, 30_000],
  ] as const)
    test(`${what}이 지나면 새 저장소를 시작하지 않고 남은 저장소를 다음 차례에 먼저 본다`, async () => {
      const repos = ["a", "b", "c"].map((name) => target(name))
      mock.timers.enable({ apis: ["Date"], now: Date.now() })
      child = () => {
        mock.timers.tick(limit / 2)
        return {}
      }
      await step({ slowSec })
      assert.equal(children.length, 2)
      const left = repos.find((repo) => !seen().includes(repo))
      await step({ slowSec })
      assert.equal(children.length, 3)
      assert.equal(children[2].repo, left)
    })
})

describe("실패한 저장소", () => {
  test("한 저장소의 실패나 시간 초과가 다음 저장소를 막지 않고 이유가 기록에 남는다", async () => {
    const [a, b, c] = ["a", "b", "c"].map((name) => target(name))
    child = ({ repo }) => (repo === a ? { code: 1, stderr: "cleanup-sweep: 루프가 돈다\n" } : repo === b ? { code: 124, timedOut: true } : {})
    await step()
    assert.deepEqual(seen().sort(), [a, b, c].sort())
    const after = await turns()
    assert.equal(after[a].skipped, "종료 코드 1: cleanup-sweep: 루프가 돈다")
    assert.equal(after[b].skipped, "시간 초과")
    assert.equal(after[c].skipped, undefined)
  })

  test("정리 명령이 판정을 건너뛰면 그 이유를 기록에 남긴다", async () => {
    const a = target("a")
    child = () => ({ stdout: "주인 없음 건너뜀: 다른 실행이 판정하고 있다\n" })
    await step()
    assert.equal((await turns())[a].skipped, "다른 실행이 판정하고 있다")
  })

  test("이 루프의 로그에는 합계와 알림 결과만 남기고 대상마다의 줄은 남기지 않는다", async () => {
    target("a")
    child = () => ({
      stdout:
        "주인 없음 알림 대상 /a/left: 커밋이 남았다\n주인 없음 합계 지울대상=0 알림대상=1\n주인 없음 알림: 1개\n주인 없음 알림 실패: 응답이 없다\n남김 표시 풂 /a/held: PR #1 머지\n빈 셸 터미널 닫음 term_1 (/a/left)\n",
    })
    await step()
    assert.doesNotMatch(log(), /알림 대상 /)
    for (const kept of ["주인 없음 합계 지울대상=0 알림대상=1", "주인 없음 알림: 1개", "주인 없음 알림 실패: 응답이 없다", "남김 표시 풂 /a/held: PR #1 머지", "빈 셸 터미널 닫음 term_1 (/a/left)"])
      assert.ok(log().includes(kept), kept)
  })

  test("보는 중에 루프가 종료 신호를 받으면 남은 저장소는 본 것으로 적지 않는다", async () => {
    target("a")
    target("b")
    let signal: NodeJS.Signals | null = null
    child = () => {
      signal = "SIGTERM"
      return { code: 143 }
    }
    await inStep(() => sweepOtherRepos({ repo: fx.repo, primary: "run_loop", slowSec: 300 } as StepContext, {} as StepState, () => signal))
    assert.equal(seen().length, 1)
    assert.deepEqual(Object.keys(await turns()), seen())
  })

  test("본 시각은 띄우기 전에 적어 도중에 죽어도 같은 저장소가 다시 맨 앞에 오지 않는다", async () => {
    const a = target("a")
    let during: string | undefined
    child = () => {
      during = loadTurns()[a]?.checked_at
      return {}
    }
    await step()
    assert.ok(during)
  })

  test("한 호스트의 연결 실패는 그 호스트의 저장소만 건너뛰게 하고, 건너뛴 저장소는 본 것으로 적지 않는다", async () => {
    const [a, b, c] = [target("a", "one.example"), target("b", "one.example"), target("c", "two.example")]
    await inStep(() => saveTurns({ [a]: ago(120), [b]: ago(90), [c]: ago(60) }))
    child = ({ repo, env }) => {
      // gh 가 연결하지 못하면 자식이 받은 표시를 만든다(lib/github/gh-tick.ts)
      if (repo === a) mkdirSync(env.ORCH_GH_TICK_FAILURE!)
      return {}
    }
    const before = (await turns())[b].checked_at
    await step()
    assert.deepEqual(seen(), [a, c])
    assert.equal((await turns())[b].checked_at, before)
    assert.match(log(), /one\.example 에 연결하지 못했다/)
  })

  test("Orca 의 저장소 목록을 읽지 못하면 아무것도 보지 않고 차례 기록을 그대로 둔다", async () => {
    const a = target("a")
    await inStep(() => saveTurns({ [a]: ago(90) }))
    const before = await turns()
    fx.answers.set(join(fx.bin, "orca"), () => ({ code: 1, stdout: "", stderr: "offline", timedOut: false }))
    await step()
    assert.deepEqual(seen(), [])
    assert.deepEqual(await turns(), before)
  })
})
