// 시작하는 도중 다른 쪽이 기록을 바꿔도 두 번 시작하지 않는지 본다. 틱 전체의 순서와 중단 복구는 loop/steps/launch-queue-cloud.spec.ts 가 본다.
import assert from "node:assert/strict"
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { cloudRow, cloudSpec, cloudWorld, waitRow, type CloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { test } from "../../../tests/helpers/lock-test.ts"
import { linkedWorktree } from "../../../tests/helpers/repo-git.ts"
import { retryLaunchWaits } from "../../loop/steps/launch-queue.ts"
import { editLaunchWaits, launchWaits } from "../launch/launch-queue.ts"
import { ensure } from "../paths.ts"
import type { RunResult } from "../proc.ts"
import { acquireQueueLock, releaseQueueLock } from "../queue/queue-lock.ts"
import { ownMark } from "../spec/common-document.ts"
import { noteActive, withCloudLock } from "./gate.ts"
import { recoverClouds, replayLock, startCloudWaits } from "./dispatch.ts"
import { cloudRecords, editCloudRecords, endCloud, runCloud, updateCloudRecord } from "./records.ts"
import { cloudClone, type CloudStart, type StartInput } from "./start.ts"

const answer = (stdout = "", code = 0): RunResult => ({ code, stdout, stderr: "", timedOut: false })
const URL = "https://claude.ai/code/session_fake01"

let world: CloudWorld
let started: number
let replayed: string[]
let during: () => Promise<void> | void
let result: CloudStart
let fetched: number

beforeEach(() => {
  world = cloudWorld()
  process.env.ORCH_CAPACITY_FORCE = "memory"
  started = 0
  replayed = []
  fetched = 0
  during = () => {}
  result = { kind: "started", url: URL }
  writeFileSync(join(world.repo, "spec-common.md"), `${ownMark()}\n\n# 공통\n\n- 작업 규칙을 지킨다.\n`)
  const clone = cloudClone("octo/app")
  mkdirSync(join(clone, ".git"), { recursive: true })
  world.extra = (argv, opts) => {
    if (argv.includes("ls-files")) return answer("src/a/x.ts\0")
    if (argv[0] !== "git" || !(argv.includes(clone) || opts.cwd === clone)) return null
    fetched++
    return answer()
  }
})
afterEach(() => world.close())

const queue = async () => {
  const row = waitRow("a", world.repo, { spec: cloudSpec(world.repo, "a"), args: ["--spec", "a.md", "--name", "a"], cloud: { key: null, issue: null } })
  await editLaunchWaits(world.repo, (rows) => void rows.push(row))
}
const start = async () => {
  started++
  await during()
  return result
}
const tick = () =>
  world.run(() =>
    retryLaunchWaits(world.repo, "run_a", {
      now: () => world.now,
      sleep: async () => {},
      coordinator: () => "term",
      notify: () => ({ ok: true, id: "sent" }),
      replay: async (row) => {
        replayed.push(row.id)
        return answer("LAUNCHED ctx_1 term /tmp/wt")
      },
      cloud: { start },
    }),
  )
const record = () => cloudRecords(world.repo)[0]
const waiting = () => launchWaits(world.repo).map((row) => row.id)

test("시작 기록을 쓴 뒤 터미널을 열기 전에 복구가 끼어들면 터미널을 열지 않고 대기 항목 하나만 맥에 남긴다", async () => {
  await queue()
  const answers = world.extra!
  let recovery: Promise<void> | null = null
  world.extra = (argv, opts) => {
    // 기록을 쓴 뒤의 첫 조회다. 터미널을 열기 직전의 시각은 아직 적지 않았다
    if (argv.includes("for-each-ref") && recovery === null && cloudRecords(world.repo).length > 0) recovery = recoverClouds(world.repo, world.now)
    return answers(argv, opts)
  }
  await tick()
  assert.ok(recovery, "복구가 끼어들었다")
  await recovery
  assert.equal(started, 0)
  assert.deepEqual([record().state, record().launchedAt, record().returning, waiting()], ["ended", null, false, ["a"]])
  assert.match(record().failure!, /터미널을 열기 전에/)
  process.env.ORCH_CAPACITY_FORCE = "open"
  await tick()
  await tick()
  assert.deepEqual([started, replayed, waiting()], [0, ["a"], []])
})

test("복구가 되돌린 항목이 맥에서 뜬 뒤에는 같은 항목을 다시 대기 목록에 넣지 않는다", async () => {
  await queue()
  const answers = world.extra!
  world.extra = (argv, opts) => {
    if (argv.includes("for-each-ref") && record()?.state === "starting") {
      // 맥이 브랜치를 만들며 이미 띄웠다. 시작하던 쪽도 브랜치를 보고 멈춘다
      updateCloudRecord(world.repo, "a", (row) => endCloud(row, "맥에서 떴다", world.now))
      world.localBranches = ["feat/a"]
    }
    return answers(argv, opts)
  }
  await tick()
  assert.deepEqual([started, record().note, record().returning, waiting()], [0, "맥에서 떴다", false, []])
})

test("터미널을 연 뒤 복구가 running 으로 넘겼으면 상태는 두고 세션 주소만 채운다", async () => {
  await queue()
  during = () => recoverClouds(world.repo, world.now)
  await tick()
  assert.deepEqual([started, record().state, record().url, record().note, record().failure, waiting()], [1, "running", URL, null, null, []])
})

test("터미널을 연 뒤 복구가 running 으로 넘겼어도 세션이 없는 것을 확인하면 대기 목록에 되돌려 맥에서 띄운다", async () => {
  await queue()
  during = () => recoverClouds(world.repo, world.now)
  result = { kind: "none", reason: "폴더를 신뢰하지 않았다" }
  await tick()
  assert.deepEqual([started, record().state, record().failure, record().returning, waiting()], [1, "ended", "폴더를 신뢰하지 않았다", false, ["a"]])
  process.env.ORCH_CAPACITY_FORCE = "open"
  await tick()
  await tick()
  assert.deepEqual([started, replayed, waiting()], [1, ["a"], []])
})

test("터미널을 연 뒤 사람이 끝낸 작업은 세션이 없다는 결과가 와도 되돌리지 않는다", async () => {
  await queue()
  during = () => void updateCloudRecord(world.repo, "a", (row) => endCloud(row, "메인이 끝냈다", world.now))
  result = { kind: "none", reason: "폴더를 신뢰하지 않았다" }
  await tick()
  assert.deepEqual([record().state, record().note, record().returning, waiting()], ["ended", "메인이 끝냈다", false, []])
})

test("running 으로 넘어가면 옛 실패 이유를 지운다", () => {
  editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("b", world.repo, { failure: "세션을 만들지 못했다" })))
  updateCloudRecord(world.repo, "b", (row) => runCloud(row, { url: URL }))
  assert.deepEqual([record().state, record().failure, record().url], ["running", null, URL])
})

test("재시도 잠금을 쥐지 않고 부르면 이유를 내고 시작하지 않는다", async () => {
  await queue()
  ensure("queue", world.repo)
  const call = (held: string) => world.run(() => startCloudWaits(world.repo, held, { now: () => world.now, start }))
  await assert.rejects(call(""), /재시도 잠금을 쥐지 않아/)
  const held = acquireQueueLock(replayLock(world.repo))!
  await assert.rejects(call("다른 실행의 값"), /재시도 잠금을 쥐지 않아/)
  assert.deepEqual([started, cloudRecords(world.repo), waiting()], [0, [], ["a"]])
  await call(held)
  assert.deepEqual([started, waiting()], [1, []])
  releaseQueueLock(replayLock(world.repo), held)
  await assert.rejects(call(held), /재시도 잠금을 쥐지 않아/)
})

test("클라우드에서만 시작하는 항목을 복구가 새 id 로 되돌리면, 먼저 시작하던 쪽은 터미널을 열지 않고 다음 틱이 한 번만 시작한다", async () => {
  process.env.ORCH_CAPACITY_FORCE = "open"
  await queue()
  cloudSpec(world.repo, "a", { lines: ["cloud: only"] })
  await editLaunchWaits(world.repo, (rows) => void (rows[0].cloudOnly = true))
  const answers = world.extra!
  let recovery: Promise<void> | null = null
  world.extra = (argv, opts) => {
    if (argv.includes("for-each-ref") && recovery === null && cloudRecords(world.repo).length > 0) recovery = recoverClouds(world.repo, world.now)
    return answers(argv, opts)
  }
  await tick()
  assert.ok(recovery, "복구가 끼어들었다")
  await recovery
  assert.deepEqual([started, replayed, waiting()], [0, [], ["a-r1"]])
  await tick()
  await tick()
  assert.deepEqual([started, replayed, waiting(), cloudRecords(world.repo).map((row) => `${row.id} ${row.state}`)], [1, [], [], ["a ended", "a-r1 running"]])
})

test("시작 확인이 안 된 세션이 둘이면 항목을 남겨 두고, 확인되면 다음 틱에 시작한다", async () => {
  const other = world.addRepo("other")
  world.machine({ cloud: { account: "cloud-account", max: 9 } })
  for (const id of ["x", "y"]) editCloudRecords(other, (rows) => void rows.push(cloudRow(id, other, { state: "running", startSignal: true, launchedAt: world.now - 10 * 60_000 })))
  await withCloudLock(() => noteActive(other))
  await queue()
  await tick()
  assert.deepEqual([started, waiting()], [0, ["a"]])
  assert.match(launchWaits(world.repo)[0].cloudBlocked ?? "", /시작을 확인하지 못한 클라우드 세션이 2개/)
  updateCloudRecord(other, "x", (row) => void (row.startSeenAt = world.now))
  await tick()
  assert.deepEqual([started, waiting(), record().startSignal], [1, [], true])
})

// 대상 저장소 확인이 없던 버전이 넣은 항목과 같은 꼴이다
const queueFor = async (args: string[], cwd = world.repo, only = false) => {
  await queue()
  if (only) cloudSpec(world.repo, "a", { lines: ["cloud: only"] })
  await editLaunchWaits(world.repo, (rows) => void Object.assign(rows[0], { args: [...rows[0].args, ...args], cwd, cloudFirst: true, ...(only ? { cloudOnly: true } : {}) }))
}

for (const [name, given] of [
  ["--repo 가", (other: string) => [["--repo", other], undefined] as const],
  ["--repo 없이 띄운 폴더가", (other: string) => [[], other] as const],
] as const) {
  test(`이미 기다리던 항목도 ${name} 다른 저장소면 세션을 만들지 않고 복사본도 갱신하지 않으며, 이유를 남기고 맥에서 띄운다`, async () => {
    const [args, cwd] = given(world.addRepo("other"))
    await queueFor([...args], cwd)
    await tick()
    assert.deepEqual([started, fetched, cloudRecords(world.repo), waiting()], [0, 0, [], ["a"]])
    const [row] = launchWaits(world.repo)
    assert.match(row.cloudBlocked!, /대상 저장소\(.*other\)가 대기 목록을 가진 저장소\(.*repo\)와 달라/)
    assert.equal(row.cloudFirst, undefined)
    process.env.ORCH_CAPACITY_FORCE = "open"
    await tick()
    assert.deepEqual([started, fetched, replayed, waiting()], [0, 0, ["a"], []])
  })
}

test("클라우드에서만 시작하는 항목의 대상이 다른 저장소면 맥에서도 띄우지 않고 이유와 함께 거부로 끝낸다", async () => {
  process.env.ORCH_CAPACITY_FORCE = "open"
  await queueFor(["--repo", world.addRepo("other")], world.repo, true)
  const held = (ensure("queue", world.repo), acquireQueueLock(replayLock(world.repo))!)
  await world.run(() => startCloudWaits(world.repo, held, { now: () => world.now, start }))
  releaseQueueLock(replayLock(world.repo), held)
  assert.deepEqual([started, fetched, cloudRecords(world.repo)], [0, 0, []])
  const [row] = launchWaits(world.repo)
  assert.equal(row.outcome?.kind, "LAUNCH-WAIT-FAILED")
  assert.match(row.outcome!.text, /대상 저장소.*달라 맥에서만 띄운다.*`cloud` 줄을 지운다/)
})

for (const [name, make] of [
  ["워크트리", (path: string) => linkedWorktree(world.repo, path)],
  ["심볼릭 링크", (path: string) => symlinkSync(world.repo, path)],
] as const) {
  test(`같은 저장소를 ${name} 경로로 가리킨 항목은 클라우드에서 시작한다`, async () => {
    const path = join(world.root, "alias")
    make(path)
    await queueFor(["--repo", path], path)
    await tick()
    assert.deepEqual([started, record()?.state, waiting()], [1, "running", []])
    assert.ok(fetched > 0)
  })
}

// 기준 브랜치의 기능 문서. known 은 주 checkout 이 받아 둔 것이고 fresh 는 복사본이 새로 받은 것이다
const FEATURE = "docs/features/pay"
const DOCS = { [`${FEATURE}/spec.md`]: "# 결제\n\n확인: 2026-12-24\n", [`${FEATURE}/design.md`]: "# 설계\n" }
async function queueStage(known: Record<string, string>, fresh: Record<string, string>, only = false) {
  const answers = world.extra!
  const clone = cloudClone("octo/app")
  world.extra = (argv, opts) => {
    if (argv.includes("origin/main^{commit}")) return answer("c0\n")
    const last = argv.at(-1)!
    if (!last.startsWith("origin/main:")) return answers(argv, opts)
    const text = (argv.includes(clone) ? fresh : known)[last.slice("origin/main:".length)]
    if (text === undefined) return answer("", 128)
    return answer(argv.includes("cat-file") ? "blob\n" : text)
  }
  const spec = cloudSpec(world.repo, "a", {
    lines: [`cloud: ${only ? "only" : "true"}`, `loop: { spec: ${FEATURE}/spec.md, stages: implementation 2/3 }`, "permissions: [ push, pr-create, review-comment ]"],
  })
  const row = waitRow("a", world.repo, { spec, args: ["--spec", "a.md", "--name", "a"], cloud: { key: null, issue: null }, ...(only ? { cloudOnly: true as const } : {}) })
  await editLaunchWaits(world.repo, (rows) => void rows.push(row))
}
const dispatchOnce = async (run: (input: StartInput) => Promise<CloudStart>) => {
  const held = (ensure("queue", world.repo), acquireQueueLock(replayLock(world.repo))!)
  await world.run(() => startCloudWaits(world.repo, held, { now: () => world.now, start: run }))
  releaseQueueLock(replayLock(world.repo), held)
}

test("구현 단계 지시서는 문서가 그대로면 두 문서의 경로와 단계를 담은 본문으로 시작한다", async () => {
  await queueStage(DOCS, DOCS)
  let prompt = ""
  await dispatchOnce((input) => {
    prompt = input.prompt
    return start()
  })
  assert.deepEqual([started, record()?.state, waiting()], [1, "running", []], launchWaits(world.repo)[0]?.cloudBlocked)
  for (const part of ["`docs/features/pay/spec.md`", "`docs/features/pay/design.md`", "`implementation 2/3`"]) assert.ok(prompt.includes(part), part)
})

for (const [name, known, fresh] of [
  ["주 checkout 이 받은 기준 브랜치에서", {}, {}],
  ["새로 받은 기준 브랜치에서만", DOCS, { [`${FEATURE}/spec.md`]: DOCS[`${FEATURE}/spec.md`] }],
] as const) {
  test(`기다리는 사이 구현 지시서의 문서가 ${name} 사라졌으면 세션을 만들지 않고 이유를 남긴다`, async () => {
    await queueStage(known, fresh)
    await dispatchOnce(start)
    assert.deepEqual([started, cloudRecords(world.repo), waiting()], [0, [], ["a"]])
    assert.match(launchWaits(world.repo)[0].cloudBlocked!, /origin\/main 에 없/)
  })
}

test("클라우드에서만 시작하는 구현 지시서의 문서가 사라지면 계속 기다리지 않고 고칠 방법과 함께 끝낸다", async () => {
  await queueStage(DOCS, {}, true)
  await dispatchOnce(start)
  assert.equal(started, 0)
  assert.match(launchWaits(world.repo)[0].outcome?.text ?? "", /거부: .*스펙 .* origin\/main 에 없다\. 스펙을 main 에 머지/)
})
