// 시작하는 도중 다른 쪽이 기록을 바꿔도 두 번 시작하지 않는지 본다. 틱 전체의 순서와 중단 복구는 loop/steps/launch-queue-cloud.spec.ts 가 본다.
import { machineProblems } from "../../core/machine-config.ts"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { codexArgs, executeCodex, type CodexJob } from "./codex-run.ts"
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { POLICY } from "../../../tests/fixtures/multi-mac.ts"
import { claimMarker, ME, PEER } from "../../../tests/helpers/claims-data.ts"
import { cloudRow, cloudSpec, cloudWorld, CODEX_WORKER, openCodex, waitRow, type CloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { test } from "../../../tests/helpers/lock-test.ts"
import { memoryLock } from "../../../tests/helpers/heavy-slot-world.ts"
import { linkedWorktree } from "../../../tests/helpers/repo-git.ts"
import { retryLaunchWaits } from "../../loop/steps/launch-queue.ts"
import { boardPath, boardWriteSeam } from "../board/board-file.ts"
import { readBoard } from "../board/board.ts"
import { writeIssues } from "../board/issues.ts"
import type { IssueRecord } from "../board/issues.schema.ts"
import { editLaunchWaits, launchWaits, raiseCloudWaits, type LaunchWait } from "../launch/launch-queue.ts"
import { writeRecord } from "../distribution/handoff-records.ts"
import { ensure, pathOf } from "../paths.ts"
import { withLocker, type Locker } from "../flock.ts"
import type { RunResult } from "../proc.ts"
import { acquireQueueLock, releaseQueueLock } from "../queue/queue-lock.ts"
import { ownMark } from "../spec/common-document.ts"
import { codexDir, noteActive, withCloudLock } from "./gate.ts"
import { needsRecovery, recoverClouds, replayLock, startCloudWaits } from "./dispatch.ts"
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
afterEach(() => {
  delete boardWriteSeam.before
  world.close()
})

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

test("터미널을 연 뒤 복구가 running 으로 넘겼고 세션이 생겼는지도 모르면 그 이유를 남긴다", async () => {
  await queue()
  during = () => recoverClouds(world.repo, world.now)
  result = { kind: "unknown", reason: "시간 초과" }
  await tick()
  assert.deepEqual([started, record().state, record().url, record().note, waiting()], [1, "running", null, "시간 초과", []])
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
  // PR 이 끝날 때까지 지시서가 바뀔 수 있어 처리 기록에 쓸 값은 시작할 때 남긴다
  assert.deepEqual([record().work?.task_row, record().work?.model, record().work?.input_size.todo_count !== null], ["small-fix", "claude-opus-5-6", true])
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

// 복사본에 git 명령을 보내기 직전에 한 번 끼어든다. 앞의 확인은 끝났고 기록은 아직 쓰지 않았다
const whileCloning = (change: () => void) => {
  const answers = world.extra!
  const clone = cloudClone("octo/app")
  let done = false
  world.extra = (argv, opts) => {
    if (!done && argv[0] === "git" && (argv.includes(clone) || opts.cwd === clone)) {
      done = true
      change()
    }
    return answers(argv, opts)
  }
  return () => done
}

for (const [name, change] of [
  ["다른 실행이 대기 항목을 띄우려고 가져가면", { claimedAt: 1_800_000_000_000 }],
  ["후속 지시가 갔는지 몰라 대기 항목을 붙잡으면", { held: { at: 1, reason: "모른다" } }],
  ["대기 항목의 결과가 정해지면", { outcome: { kind: "LAUNCH-WAIT-HANDOFF", text: "넘겼다" } }],
  ["대기 항목의 클라우드 표시를 지우면", { cloud: undefined }],
] as const) {
  test(`복사본을 받는 사이 ${name} 기록을 쓰지 않고 항목도 빼지 않으며 세션을 만들지 않는다`, async () => {
    await queue()
    const cut = whileCloning(() => writeFileSync(join(pathOf("queue", world.repo), "launch-wait.json"), JSON.stringify([{ ...launchWaits(world.repo)[0], ...change }])))
    await dispatchOnce(start)
    assert.deepEqual([cut(), started, cloudRecords(world.repo), waiting()], [true, 0, [], ["a"]])
    const [row] = launchWaits(world.repo) as Record<string, unknown>[]
    for (const [key, value] of Object.entries(change)) assert.deepEqual(row[key], value, key)
    if (!("claimedAt" in change)) assert.equal(row.cloudBlocked, undefined, "더 볼 일이 없는 항목에 막힌 이유를 적지 않는다")
  })
}

test("복사본을 기준 브랜치의 지금 커밋에 맞추지 못하면 옛 커밋에서 시작하지 않고 이유를 남긴다", async () => {
  await queue()
  const answers = world.extra!
  world.extra = (argv, opts) => (argv.includes("fetch") ? { ...answer("", 128), stderr: "연결하지 못했다" } : answers(argv, opts))
  await dispatchOnce(start)
  assert.deepEqual([started, cloudRecords(world.repo), waiting()], [0, [], ["a"]])
  assert.match(launchWaits(world.repo)[0].cloudBlocked!, /복사본을 main 에 맞추지 못했다\(git fetch\): 연결하지 못했다/)
})

test("공통 지시서를 읽을 수 없으면 공통 규칙이 빠진 본문으로 시작하지 않고 이유를 남긴다", async () => {
  await queue()
  writeFileSync(join(world.repo, "spec-common.md"), "# 정리하지 않은 공통 지시서\n")
  await dispatchOnce(start)
  assert.deepEqual([started, cloudRecords(world.repo), waiting()], [0, [], ["a"]])
  assert.match(launchWaits(world.repo)[0].cloudBlocked!, /공통 지시서: 정리하지 않은 공통 지시서 사본이다/)
})

test("제목 줄이 없는 지시서는 브랜치 이름을 제목으로 기록하고, 그 기록을 다시 읽을 수 있다", async () => {
  await queue()
  const file = join(world.repo, "a.md")
  writeFileSync(file, readFileSync(file, "utf8").replace("# a 작업\n", ""))
  await dispatchOnce(start)
  assert.deepEqual([started, record()?.title], [1, "feat/a"], launchWaits(world.repo)[0]?.cloudBlocked)
})

test("맥에서 도는 작업과 경로가 겹치는 지시서는 막고, 검사 확인을 적은 요청은 시작한다", async () => {
  world.live = [cloudSpec(world.repo, "b", { lines: ['paths: [ "src/a/" ]'] })]
  await queue()
  await dispatchOnce(start)
  assert.deepEqual([started, waiting()], [0, ["a"]])
  assert.match(launchWaits(world.repo)[0].cloudBlocked!, /지시서 검사가 막았다/)
  await editLaunchWaits(world.repo, (rows) => void rows[0].args.push("--lint-ack", "나눠 고치기로 했다"))
  await dispatchOnce(start)
  assert.deepEqual([started, waiting()], [1, []])
})

const ISSUE = "https://github.com/octo/app/issues/7"

const board = (...items: Record<string, unknown>[]) =>
  writeFileSync(
    world.run(() => boardPath(world.repo)),
    JSON.stringify({ items }),
  )

for (const [name, lines, extra] of [
  ["대기 항목에 적힌 보드 항목", ["cloud: true"], { item: "one" }],
  ["지시서가 적은 보드 항목", ["cloud: true", "board: { id: one }"], {}],
  ["요청이 준비한 이슈를 연결한 보드 항목", ["cloud: true"], { cloud: { key: null, issue: ISSUE } }],
] as const) {
  test(`${name}의 이슈를 상대가 맡았으면 시작하지 않고, 이 인스턴스가 맡으면 시작한다`, async () => {
    writeFileSync(join(world.root, "policy.json"), JSON.stringify({ ...POLICY, self: ME }))
    world.github.state.user = "jon890"
    world.github.state.permissions = { jon890: "admin" }
    const holder = (side: typeof ME) => (world.github.state.issues["octo/app#7"] = { title: "이슈", comments: [{ id: 1, ...claimMarker("jon890", side) }], assignees: [] })
    board({ id: "other", title: "다른 일", status: "doing", issue: "https://github.com/octo/app/issues/8" }, { id: "one", title: "a", status: "doing", branch: "feat/a", issue: ISSUE })
    await queue()
    cloudSpec(world.repo, "a", { lines: [...lines] })
    await editLaunchWaits(world.repo, (rows) => void Object.assign(rows[0], extra))
    holder(PEER)
    await dispatchOnce(start)
    assert.deepEqual([started, cloudRecords(world.repo), waiting()], [0, [], ["a"]])
    assert.match(launchWaits(world.repo)[0].cloudBlocked!, /맡지 않았다/)
    holder(ME)
    await dispatchOnce(start)
    assert.deepEqual([started, waiting()], [1, []], launchWaits(world.repo)[0]?.cloudBlocked)
  })
}

test("복구할 것은 시작하다 끊긴 작업과 대기 목록에 되돌리지 않은 작업뿐이다", () => {
  const needed = (edit: object) => {
    editCloudRecords(world.repo, (rows) => void rows.splice(0, rows.length, cloudRow("a", world.repo, edit)))
    return needsRecovery(world.repo)
  }
  for (const state of ["running", "overdue", "pr-open", "ended"] as const) assert.equal(needed({ state }), false, state)
  assert.deepEqual([needed({ state: "starting" }), needed({ state: "ended", returning: true })], [true, true])
})

test("복구는 시작하다 끊긴 작업의 상태만 바꾸고 PR 이 열렸거나 끝난 작업은 그대로 둔다", async () => {
  const kept = [
    cloudRow("overdue", world.repo, { state: "overdue", launchedAt: 1 }),
    cloudRow("open", world.repo, { state: "pr-open", launchedAt: 1, pr: 3, prAt: 2 }),
    cloudRow("done", world.repo, { state: "ended", launchedAt: 1, endedAt: 2, note: "메인이 끝냈다" }),
    cloudRow("failed", world.repo, { state: "ended", endedAt: 2, failure: "실패" }),
  ]
  editCloudRecords(world.repo, (rows) => void rows.push(...kept, cloudRow("cut", world.repo, { launchedAt: 1 })))
  await world.run(() => recoverClouds(world.repo, world.now))
  const after = cloudRecords(world.repo)
  assert.deepEqual([after.slice(0, 4), after[4].state, waiting()], [kept, "running", []])
})

for (const [name, at, expected] of [
  ["가장 먼저 등록한 항목은 맨 앞으로", 1, ["a", "x", "y"]],
  ["같은 시각에 등록한 항목은 있던 항목의 뒤로", 2, ["x", "a", "y"]],
  ["가장 늦게 등록한 항목은 맨 뒤로", 9, ["x", "y", "a"]],
] as const) {
  test(`되돌린 항목 가운데 ${name} 돌아간다`, async () => {
    await editLaunchWaits(world.repo, (rows) => void rows.push(waitRow("x", world.repo, { registeredAt: 2 }), waitRow("y", world.repo, { registeredAt: 3 })))
    editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("a", world.repo, { row: waitRow("a", world.repo, { registeredAt: at }) })))
    await world.run(() => recoverClouds(world.repo, world.now))
    assert.deepEqual(waiting(), expected)
  })
}

const gate = (count: number) => async () => ({ limit: 1, open: { count, branches: new Set<string>() }, recorded: new Set<string>(), live: new Set<string>() })

const dispatchWith = async (deps: Parameters<typeof startCloudWaits>[2]) => {
  const held = (ensure("queue", world.repo), acquireQueueLock(replayLock(world.repo))!)
  await world.run(() => startCloudWaits(world.repo, held, { now: () => world.now, start, ...deps }))
  releaseQueueLock(replayLock(world.repo), held)
}

const queueAlso = async (id: string, extra: Partial<LaunchWait> = {}) => {
  const row = waitRow(id, world.repo, { spec: cloudSpec(world.repo, id), args: ["--name", id], cloud: { key: null, issue: null }, registeredAt: 1_799_999_000_001, ...extra })
  await editLaunchWaits(world.repo, (rows) => void rows.push(row))
}

test("앞 항목의 세션을 시작하는 사이 재시도 잠금을 잃으면 뒤 항목은 시작하지 않고 멈춘다", async () => {
  await queue()
  await queueAlso("b")
  const held = (ensure("queue", world.repo), acquireQueueLock(replayLock(world.repo))!)
  during = () => void releaseQueueLock(replayLock(world.repo), held)
  await assert.rejects(
    world.run(() => startCloudWaits(world.repo, held, { now: () => world.now, start })),
    /재시도 잠금을 쥐지 않아/,
  )
  assert.deepEqual([started, cloudRecords(world.repo).map((row) => row.id), waiting()], [1, ["a"], ["b"]])
  assert.equal(launchWaits(world.repo)[0].cloudBlocked, undefined)
})

test("자리를 잡다 오류가 나면 그 항목에만 이유를 남기고 뒤 항목은 시작한다", async () => {
  await queue()
  await queueAlso("b")
  editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("c", world.repo, { state: "running", launchedAt: 1 })))
  const answers = world.extra!
  let reads = 0
  world.extra = (argv, opts) => {
    // 시작 확인에서 한 번, 자리를 잡을 때 다시 한 번 읽는다
    if (argv.includes("for-each-ref") && ++reads === 2) throw new Error("읽다가 끊겼다")
    return answers(argv, opts)
  }
  await dispatchOnce(start)
  assert.deepEqual([started, cloudRecords(world.repo).map((row) => row.id), waiting()], [1, ["c", "b"], ["a"]])
  assert.match(launchWaits(world.repo)[0].cloudBlocked!, /자리를 잡다 오류가 났다: 읽다가 끊겼다/)
})

test("기록을 쓴 뒤 대기 목록을 한 번 고치지 못하면 맥의 차례로 넘기지 않고 멈춰, 다음 복구가 정하게 한다", async () => {
  await queue()
  const file = join(pathOf("queue", world.repo), "launch-wait.json")
  // 원자적 쓰기의 임시 파일 자리를 폴더로 막았다가, 그 쓰기가 실패하면 바로 비켜 준다
  const block = `${file}.${process.pid}.tmp`
  whileCloning(() => mkdirSync(block))
  const { lock } = memoryLock()
  let failed = 0
  const once: Locker = async (name, fn, stop) => {
    try {
      return await lock(name, fn, stop)
    } catch (error) {
      if (name.endsWith("launch-wait.lock") && ++failed === 1) renameSync(block, join(world.root, "moved"))
      throw error
    }
  }
  await withLocker(once, () => assert.rejects(dispatchOnce(start), /EISDIR/))
  assert.deepEqual([failed, started, record().state, launchWaits(world.repo)[0].cloudBlocked], [1, 0, "starting", undefined])
})

test("여러 항목이 막히면 이유를 저마다의 항목에 남긴다", async () => {
  await queue()
  await queueAlso("b")
  world.remoteBranches = ["feat/a", "feat/b"]
  await dispatchOnce(start)
  const [a, b] = launchWaits(world.repo)
  assert.match(a.cloudBlocked!, /feat\/a/)
  assert.match(b.cloudBlocked!, /feat\/b/)
})

test("앞 항목이 열린 PR 상한에 걸려 기다려도 다른 이유로 막힌 뒤 항목은 이유를 적고 맥의 차례로 넘긴다", async () => {
  await queue()
  await editLaunchWaits(world.repo, (rows) => void Object.assign(rows[0], { newWork: "pr", cloudFirst: true }))
  await queueAlso("b", { cloudFirst: true })
  world.remoteBranches = ["feat/b"]
  await dispatchWith({ gate: gate(1) })
  const [a, b] = launchWaits(world.repo)
  assert.deepEqual([a.prHold, a.cloudFirst, b.prHold, b.cloudFirst], ["열린 PR 1개, 상한 1개", true, undefined, undefined])
  assert.match(b.cloudBlocked!, /feat\/b/)
})

test("앞서 막힌 것과 같은 이유로 다시 막혀도 클라우드 먼저 표시를 지워 맥의 차례를 준다", async () => {
  await queue()
  world.remoteBranches = ["feat/a"]
  await dispatchOnce(start)
  const blocked = launchWaits(world.repo)[0].cloudBlocked
  assert.ok(blocked)
  await editLaunchWaits(world.repo, (rows) => void (rows[0].cloudFirst = true))
  await dispatchOnce(start)
  assert.deepEqual([launchWaits(world.repo)[0].cloudBlocked, launchWaits(world.repo)[0].cloudFirst], [blocked, undefined])
})

test("클라우드에서만 시작하는 작업은 계정 목록을 읽지 못한 동안 기다리고, 목록을 읽어 계정이 없는 것을 알면 같은 이유여도 거부로 끝낸다", async () => {
  await queue()
  cloudSpec(world.repo, "a", { lines: ["cloud: only"] })
  await editLaunchWaits(world.repo, (rows) => void (rows[0].cloudOnly = true))
  world.accounts = null
  await dispatchOnce(start)
  const [row] = launchWaits(world.repo)
  assert.match(row.cloudBlocked!, /Claude 계정을 Orca 에서 찾지 못했다/)
  assert.equal(row.outcome, undefined)
  world.accounts = {}
  await dispatchOnce(start)
  assert.deepEqual([started, launchWaits(world.repo)[0].outcome?.kind], [0, "LAUNCH-WAIT-FAILED"])
})

test("클라우드를 끈 저장소에서는 아직 준비 중인 클라우드 전용 항목도 거부로 끝내고, 붙잡은 항목과 결과가 정해진 항목은 그대로 둔다", async () => {
  const only = { cloud: undefined, cloudPending: true, cloudOnly: true } as const
  const outcome = { kind: "LAUNCH-WAIT-HANDOFF", text: "넘겼다" } as const
  await queueAlso("a", only)
  await queueAlso("b", { ...only, held: { at: 1, reason: "모른다" } })
  await queueAlso("c", { ...only, outcome })
  for (const id of ["a", "b", "c"]) cloudSpec(world.repo, id, { lines: ["cloud: only"] })
  world.config({})
  await dispatchOnce(start)
  const [a, b, c] = launchWaits(world.repo)
  assert.equal(a.outcome?.kind, "LAUNCH-WAIT-FAILED")
  assert.match(a.outcome!.text, /cloud\.enabled 가 꺼져 있다/)
  assert.deepEqual([b.outcome, c.outcome, started], [undefined, outcome, 0])
})

test("열린 PR 상한에 걸린 항목은 복사본을 받지 않고 기다리며, 상한을 끄면 남은 표시를 지우고 시작한다", async () => {
  await queue()
  await editLaunchWaits(world.repo, (rows) => void Object.assign(rows[0], { newWork: "pr", cloudFirst: true }))
  await dispatchWith({ gate: gate(1) })
  const [row] = launchWaits(world.repo)
  assert.deepEqual([started, fetched, row.prHold, row.cloudFirst, row.cloudBlocked], [0, 0, "열린 PR 1개, 상한 1개", true, undefined])
  // 시작하지 못할 다른 이유가 있어도 상한 때문이라는 옛 표시는 남지 않는다
  world.remoteBranches = ["feat/a"]
  await dispatchWith({ gate: async () => null })
  const [again] = launchWaits(world.repo)
  assert.deepEqual([again.prHold, again.cloudFirst], [undefined, undefined])
  assert.match(again.cloudBlocked!, /feat\/a/)
  world.remoteBranches = []
  await dispatchWith({ gate: async () => null })
  assert.deepEqual([started, waiting()], [1, []])
})

test("복사본을 받는 사이 마지막 자리를 다른 작업이 쓰면 맥으로 넘기지 않고 클라우드 차례를 지킨 채 기다린다", async () => {
  await queue()
  await editLaunchWaits(world.repo, (rows) => void Object.assign(rows[0], { newWork: "pr", cloudFirst: true }))
  const cut = whileCloning(() => editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("b", world.repo, { state: "running", launchedAt: 1 }))))
  await dispatchWith({ gate: gate(0) })
  const [row] = launchWaits(world.repo)
  assert.deepEqual([cut(), started, cloudRecords(world.repo).map((one) => one.id)], [true, 0, ["b"]])
  assert.deepEqual([row.prHold, row.cloudFirst, row.cloudBlocked], ["열린 PR 0개, 시작했지만 PR 이 없는 작업 1개, 상한 1개", true, undefined])
})

for (const [name, line, known, item] of [
  ["찾아 둔 항목은 기록에 남기고", "id: one", "one", "one"],
  ["찾아 둔 항목이 없으면 기록을 비워 두고", "id: one", undefined, null],
  ["새 항목을 적은 지시서면 같은 브랜치의 다른 항목을 기록하지 않고", "new: true", "one", null],
] as const) {
  test(`보드에 쓰지 못해도 시작하고, ${name} 다음에 다시 쓰게 한다`, async () => {
    board({ id: "one", title: "앞선 일", status: "wait", branch: "feat/a" })
    await queue()
    cloudSpec(world.repo, "a", { lines: ["cloud: true", `board: { ${line} }`] })
    await editLaunchWaits(world.repo, (rows) => void (rows[0].item = known))
    boardWriteSeam.before = () => {
      throw new Error("보드를 쓰지 못했다")
    }
    await dispatchOnce(start)
    assert.deepEqual([started, record()?.item, record()?.itemPending], [1, item, true], launchWaits(world.repo)[0]?.cloudBlocked)
  })
}

const PREPARED = { state: "prepared", issue: ISSUE } as IssueRecord
for (const [name, others, left] of [
  ["연결하면 이어 할 이슈를 지운다", {}, null],
  ["연결하지 못하면 이어 할 이슈를 남긴다", { a: { state: "linked", issue: "https://github.com/octo/app/issues/8" } as IssueRecord }, "issue:repo#7"],
] as const) {
  test(`준비한 이슈를 보드 항목에 ${name}. 세션을 시작한 계정과 effort 도 적는다`, async () => {
    const key = "issue:repo#7"
    board()
    writeIssues(world.repo, { baseline: {}, closures: {}, items: { [key]: PREPARED, ...others } })
    await queue()
    cloudSpec(world.repo, "a", { lines: ["cloud: true", "board: { new: true }"] })
    await editLaunchWaits(world.repo, (rows) => void (rows[0].cloud = { key, issue: ISSUE }))
    await dispatchOnce(start)
    const { state, item, itemPending, issueKey, account, effort } = record()
    assert.deepEqual([state, item, itemPending, issueKey, account, effort], ["running", "a", false, left, "cloud-account", "medium"])
  })
}

const handoff = (edit: object) =>
  writeRecord(world.repo, { id: "ho-20261207000000-abcd", role: "send", state: "done", item: "one", branch: "feat/a", ...edit } as unknown as Parameters<typeof writeRecord>[1])

test("다른 쪽에 넘겼다가 되돌아와 보드에 다시 있는 항목은 넘긴 기록이 남아 있어도 시작한다", async () => {
  board({ id: "one", title: "a", status: "doing", branch: "feat/a" })
  handoff({})
  await queue()
  await editLaunchWaits(world.repo, (rows) => void (rows[0].item = "one"))
  await dispatchOnce(start)
  assert.deepEqual([started, waiting()], [1, []], launchWaits(world.repo)[0]?.cloudBlocked)
})

test("이슈를 아는 요청은 넘긴 기록이 아니라 이슈에서 지금 맡은 쪽을 보고 시작한다", async () => {
  writeFileSync(join(world.root, "policy.json"), JSON.stringify({ ...POLICY, self: ME }))
  world.github.state.user = "jon890"
  world.github.state.permissions = { jon890: "admin" }
  world.github.state.issues["octo/app#7"] = { title: "이슈", comments: [{ id: 1, ...claimMarker("jon890", ME) }], assignees: [] }
  board()
  handoff({ issue: ISSUE })
  await queue()
  await editLaunchWaits(world.repo, (rows) => void Object.assign(rows[0], { item: "one", cloud: { key: null, issue: ISSUE } }))
  await dispatchOnce(start)
  assert.deepEqual([started, waiting()], [1, []], launchWaits(world.repo)[0]?.cloudBlocked)
})

test("새 항목을 적지 않은 지시서는 넘긴 항목의 브랜치가 달라도 같은 기능으로 보고 시작하지 않는다", async () => {
  board()
  handoff({ branch: "feat/old" })
  await queue()
  await editLaunchWaits(world.repo, (rows) => void Object.assign(rows[0], { item: "one", args: ["--name", "one"] }))
  await dispatchOnce(start)
  assert.deepEqual([started, waiting()], [0, ["a"]])
  assert.match(launchWaits(world.repo)[0].cloudBlocked!, /one 은 다른 맥에 넘겼다/)
})

test("상대가 넘겨주는 중인 기능은 시작하지 않되 클라우드 표시를 남겨, 인계가 끝나면 시작한다", async () => {
  board({ id: "one", title: "a", status: "doing", branch: "feat/a" })
  handoff({ id: "ho-20261207000000-aaaa", item: "past", branch: "feat/past" })
  handoff({ role: "receive", state: "claimed" })
  await queue()
  await editLaunchWaits(world.repo, (rows) => void (rows[0].item = "one"))
  await dispatchOnce(start)
  const [row] = launchWaits(world.repo)
  assert.deepEqual([started, row.cloud, row.cloudReturned], [0, { key: null, issue: null }, undefined])
  assert.match(row.cloudBlocked!, /인계 준비 중이다/)
  handoff({ role: "receive", state: "replied" })
  await dispatchOnce(start)
  assert.deepEqual([started, waiting()], [1, []], launchWaits(world.repo)[0]?.cloudBlocked)
})

for (const [name, run, asked] of [
  ["Run 을 아는 요청은 그 Run 의", "run_a", "run_a"],
  ["Run 을 모르는 요청은 모든 Run 의", undefined, null],
] as const) {
  test(`자리를 잡을 때 ${name} worker 를 다시 본다`, async () => {
    const runs: (string | null)[] = []
    const cut = whileCloning(() => void runs.splice(0))
    const cloned = world.extra!
    world.extra = (argv, opts) => {
      if (argv.includes("worker-list")) runs.push(argv.includes("--run") ? argv[argv.indexOf("--run") + 1] : null)
      return cloned(argv, opts)
    }
    await queue()
    await editLaunchWaits(world.repo, (rows) => void (rows[0].run = run))
    await dispatchOnce(start)
    assert.deepEqual([cut(), started, [...new Set(runs)]], [true, 1, [asked]])
  })
}

test("기다리는 동안 보드에 올린 새 항목이 있어도 같은 브랜치의 기존 항목을 넘기는 중이면 시작하지 않는다", async () => {
  board({ id: "old", title: "앞선 일", status: "doing", branch: "feat/a" })
  await queue()
  cloudSpec(world.repo, "a", { lines: ["cloud: true", "board: { new: true }"] })
  await editLaunchWaits(world.repo, (rows) => void (rows[0].item = "a"))
  world.remoteBranches = ["feat/a"]
  await dispatchOnce(start)
  assert.equal(launchWaits(world.repo)[0].waitBoard?.item, "a", "먼저 막혀 기다리는 동안 새 항목을 올렸다")
  world.remoteBranches = []
  handoff({ item: "old", state: "sent" })
  await dispatchOnce(start)
  assert.deepEqual([started, cloudRecords(world.repo), waiting()], [0, [], ["a"]])
  assert.match(launchWaits(world.repo)[0].cloudReturned!, /다른 맥에 넘기기로/)
})

test("넘기는 중인 기능의 새 항목 요청은 보드에 새 항목을 올리지 않는다", async () => {
  board({ id: "old", title: "앞선 일", status: "doing", branch: "feat/a" })
  handoff({ item: "old", state: "sent" })
  await queue()
  cloudSpec(world.repo, "a", { lines: ["cloud: true", "board: { new: true }"] })
  await dispatchOnce(start)
  assert.deepEqual([started, world.run(() => readBoard(boardPath(world.repo))).map((row) => row.id)], [0, ["old"]])
})

test("이미 넘긴 기능을 새 항목으로 다시 요청하면, 등록하면서 보드에 올린 항목이 있어도 시작하지 않는다", async () => {
  board()
  await queue()
  cloudSpec(world.repo, "a", { lines: ["cloud: true", "board: { new: true }"] })
  await editLaunchWaits(world.repo, (rows) => void (rows[0].item = "a"))
  handoff({ item: "a" })
  await world.run(() => raiseCloudWaits(world.repo, () => {}, { id: "a" }))
  assert.equal(launchWaits(world.repo)[0].waitBoard?.item, "a")
  await dispatchOnce(start)
  assert.deepEqual([started, waiting()], [0, ["a"]])
  assert.match(launchWaits(world.repo)[0].cloudBlocked!, /a 은 다른 맥에 넘겼다/)
})

test("받아서 끝낸 인계 기록만 있는 기능은 넘긴 것으로 보지 않고 시작한다", async () => {
  board()
  handoff({ role: "receive", state: "replied" })
  await queue()
  await editLaunchWaits(world.repo, (rows) => void (rows[0].item = "one"))
  await dispatchOnce(start)
  assert.deepEqual([started, waiting()], [1, []], launchWaits(world.repo)[0]?.cloudBlocked)
})

const fixtureEnv = "00000000-0000-0000-0000-000000000000~asenvcfg_fixture"

test("Codex 맥 설정은 환경 값 가운데 물결표만 허용하고 계정과 잘못된 환경 값은 거부한다", () => {
  const problems = (env: string, account = "system-default") => machineProblems({ cloud: { codex: { repos: { "octo/app": { env, account } } } } })
  assert.deepEqual(problems(fixtureEnv), [])
  assert.deepEqual(problems("cloud-env"), [])
  assert.ok(problems(fixtureEnv, "a~b").length)
  for (const env of ["a b", "a/b", "a'b", 'a"b', "~b", "a~", "a~b~c", "-x", "--help"]) assert.ok(problems(env).length, env)
})

test("작은 고침에서 물결표가 든 환경 값을 Codex 실행 인자에 그대로 전하고 연결이 끊겨도 다시 시작하지 않는다", async () => {
  const { repo, now } = world
  world.config({ cloud: { enabled: true, codex: { enabled: true } } })
  world.machine({ cloud: { codex: { repos: { "octo/app": { env: fixtureEnv, account: "system-default" } } } } })
  process.env.ORCH_SYSTEM_CODEX_HOME = world.root
  world.accounts = {
    codex: { activeAccountId: null, systemDefault: { providerAccountId: "sample" } },
    rateLimits: {
      codex: { status: "ok", updatedAt: now, usageMetadata: { readingAccount: { runtime: "host", accountId: null } }, weekly: { windowMinutes: 10080, usedPercent: 1, resetsAt: now + 60_000 } },
    },
  }
  const extra = world.extra
  const sha = "a".repeat(40)
  world.extra = (argv, opts) =>
    argv.includes("fetch") ? answer() : argv.includes("FETCH_HEAD^{commit}") ? answer(sha) : argv.includes("refs/heads/main") ? answer(sha + "\trefs/heads/main") : extra(argv, opts)
  const spec = cloudSpec(repo, "a", { lines: ["cloud: true", "worker: { agent: codex, model: gpt-5.6, effort: medium, row: small-fix, reason: 작은 변경, outside: 테스트용 모델 }"] })
  await editLaunchWaits(repo, (rows) => rows.push(waitRow("a", repo, { spec, args: ["--spec", "a.md", "--name", "a"], cloud: { provider: "codex", key: null, issue: null } })))
  const jobs = []
  const run = () =>
    world.run(() =>
      retryLaunchWaits(repo, "run_a", {
        now: () => now,
        cloud: {
          start,
          codex: async (job) => {
            assert.equal(statSync(codexDir(repo)).mode & 0o777, 0o700)
            jobs.push(job)
            return true
          },
        },
        replay: async (row) => {
          replayed.push(row.cloudBlocked)
          return answer()
        },
      }),
    )
  await run()
  await run()
  assert.deepEqual(replayed, [])
  assert.equal(jobs.length, 1, JSON.stringify(launchWaits(repo)))
  assert.ok(jobs[0].prompt.includes(sha))
  assert.deepEqual(codexArgs(jobs[0]).slice(0, 5), ["exec", "--cloud", "--env", fixtureEnv, "--json"])
  assert.deepEqual(codexArgs(jobs[0]).slice(5, -1), ["--model", "gpt-5.6", "--effort", "medium"])
  assert.deepEqual(codexArgs({ ...jobs[0], effort: "기본" }).slice(5, -1), ["--model", "gpt-5.6"])
  assert.equal(record().provider, "codex")
  assert.equal(record().state, "running")
  assert.equal(started, 0)
})

// ---- Codex 클라우드의 전용 작업 ----

const BASE_SHA = "a".repeat(40)

// 원격 기준 커밋이 BASE_SHA 인 저장소. files 는 그 커밋의 파일이다
function codexRemote(files: Record<string, string> = {}) {
  const extra = world.extra!
  world.extra = (argv, opts) => {
    if (argv.includes("fetch")) return answer()
    if (argv.includes("FETCH_HEAD^{commit}") || argv.includes(`${BASE_SHA}^{commit}`)) return answer(BASE_SHA)
    if (argv.includes("refs/heads/main")) return answer(BASE_SHA + "\trefs/heads/main")
    const last = argv.at(-1)!
    if (last.startsWith(`${BASE_SHA}:`)) {
      const text = files[last.slice(BASE_SHA.length + 1)]
      return text === undefined ? answer("", 128) : answer(argv.includes("cat-file") ? "blob\n" : text)
    }
    return extra(argv, opts)
  }
}

async function queueCodex(lines: string[] = ["cloud: only"], repo = world.repo) {
  const spec = cloudSpec(repo, "a", { lines: [CODEX_WORKER, ...lines] })
  const only = lines.includes("cloud: only")
  await editLaunchWaits(
    repo,
    (rows) =>
      void rows.push(waitRow("a", repo, { spec, args: ["--spec", "a.md", "--name", "a"], cloud: { provider: "codex", key: null, issue: null }, ...(only ? { cloudOnly: true as const } : {}) })),
  )
}

// 대기열 한 틱. run 은 Codex 실행기를 대신하고, 맥에서 다시 띄운 것과 알림을 모은다
function codexTicks(run: (job: CodexJob) => Promise<boolean> = async () => true) {
  const jobs: CodexJob[] = []
  const notices: string[] = []
  const tick = () =>
    world.run(() =>
      retryLaunchWaits(world.repo, "run_a", {
        now: () => world.now,
        sleep: async () => {},
        coordinator: () => "term",
        notify: (_run, kind, text) => {
          notices.push(`${kind} ${text}`)
          return { ok: true, id: "sent" }
        },
        replay: async (row) => {
          replayed.push(row.id)
          return answer("LAUNCHED ctx_1 term /tmp/wt")
        },
        cloud: {
          start,
          codex: async (job) => {
            jobs.push(job)
            return run(job)
          },
        },
      }),
    )
  return { jobs, notices, tick }
}

test("Codex 전용 작업은 주간 상한에 이른 동안 이유를 보이며 기다리고, 맥에서 띄우지 않고 여유가 생기면 클라우드에서 시작한다", async () => {
  const weekly = openCodex(world, { used: 70, cap: 70 })
  codexRemote()
  await queueCodex()
  const { jobs, tick } = codexTicks()
  await tick()
  await tick()
  const [row] = launchWaits(world.repo)
  assert.deepEqual([jobs.length, replayed, row.outcome], [0, [], undefined])
  assert.match(row.cloudBlocked!, /맥에서는 띄우지 않고 기다린다\. Codex 주간 사용량 70% \(상한 70%\)/)
  weekly.usedPercent = 10
  await tick()
  assert.deepEqual([jobs.length, waiting(), record().provider, started], [1, [], "codex", 0])
})

test("Codex 전용 작업의 환경 설정이 빠졌으면 기다리지 않고 고칠 방법과 함께 거절하며 맥에서도 띄우지 않는다", async () => {
  openCodex(world, { repos: {} })
  codexRemote()
  await queueCodex()
  const { jobs, notices, tick } = codexTicks()
  await tick()
  assert.deepEqual([jobs.length, replayed, waiting()], [0, [], []])
  assert.match(notices.join("\n"), /거부: .*환경과 계정이 없다.*cloud\.codex/)
})

test("Codex 전용 작업이 세션 없이 실패하면 정한 횟수까지만 다시 시작하고 한 번 알린다", async () => {
  openCodex(world)
  codexRemote()
  await queueCodex()
  const { jobs, notices, tick } = codexTicks(async () => false)
  for (let i = 0; i < 6; i++) await tick()
  assert.deepEqual([jobs.length, replayed, waiting()], [3, [], []])
  assert.equal(notices.filter((line) => line.includes("3번 시작하지 못해")).length, 1, notices.join("\n"))
})

// Codex 실행 파일을 대신한다. 표준 출력 없이 stderr 를 쓰고 code 로 끝난다
function fakeCodex(code: number, stderr: string) {
  return () => {
    const child = Object.assign(new EventEmitter(), { pid: 1, stdout: new PassThrough(), stderr: new PassThrough() })
    process.nextTick(() => {
      child.stdout.end()
      child.stderr.end(stderr)
      process.nextTick(() => child.emit("close", code))
    })
    return child
  }
}

for (const [name, code, stderr, attempts] of [
  ["CLI 가 모르는 인자라고 거절하면 세션이 없어 다시 시작하고", 2, "error: unexpected argument '--effort' found\n\nUsage: codex exec\n", 3],
  ["같은 글이어도 종료 코드가 1 이면 요청 전 거절로 보지 않아 다시 시작하지 않고", 1, "error: unexpected argument '--effort' found\n", 1],
  ["서버가 요청을 받았는지 모르면 다시 시작하지 않고", 1, "Error: thread/start failed: gRPC failed; request outcome may be unknown: fixture\n", 1],
] as const)
  test(`Codex 전용 작업에서 ${name} 자리를 두 번 잡지 않는다`, async () => {
    openCodex(world)
    codexRemote()
    await queueCodex()
    const { jobs, tick } = codexTicks(async (job) => {
      await executeCodex(job, fakeCodex(code, stderr))
      return true
    })
    for (let i = 0; i < 5; i++) await tick()
    assert.deepEqual([jobs.length, replayed], [attempts, []])
  })

const STAGE_LINES = ["cloud: only", `loop: { spec: ${FEATURE}/spec.md, stages: implementation 2/3 }`, "permissions: [ push, pr-create, review-comment ]"]

// 주 checkout 이 받아 둔 origin/main 에는 두 문서가 있고, 세션이 시작할 커밋의 파일은 fresh 다
async function queueCodexStage(fresh: Record<string, string>, lines = STAGE_LINES) {
  await queueStage(DOCS, DOCS)
  await editLaunchWaits(world.repo, (rows) => void rows.splice(0))
  codexRemote(fresh)
  await queueCodex(lines)
}

test("Codex 구현 단계는 시작 커밋의 스펙과 설계를 확인하고 맡은 단계를 담은 본문으로 시작한다", async () => {
  openCodex(world)
  await queueCodexStage(DOCS)
  const { jobs, tick } = codexTicks()
  await tick()
  assert.deepEqual([jobs.length, waiting(), record().provider], [1, [], "codex"], launchWaits(world.repo)[0]?.cloudBlocked)
  for (const part of ["`docs/features/pay/spec.md`", "`docs/features/pay/design.md`", "`implementation 2/3`", "`decision`"]) assert.ok(jobs[0].prompt.includes(part), part)
})

for (const [name, fresh, reason] of [
  ["스펙이 없으면", {}, /스펙 `docs\/features\/pay\/spec\.md` 이 origin\/main 에 없다/],
  ["스펙에 확인 줄이 없으면", { ...DOCS, [`${FEATURE}/spec.md`]: "# 결제\n" }, /`확인: YYYY-MM-DD` 줄이 없다/],
  ["기술 설계가 없으면", { [`${FEATURE}/spec.md`]: DOCS[`${FEATURE}/spec.md`] }, /기술 설계 .* origin\/main 에 없고/],
] as const)
  test(`Codex 구현 단계는 받아 둔 문서가 있어도 시작 커밋에 ${name} 시작하지 않고 이유를 알린다`, async () => {
    openCodex(world)
    await queueCodexStage(fresh)
    const { jobs, notices, tick } = codexTicks()
    await tick()
    assert.deepEqual([jobs.length, replayed, cloudRecords(world.repo), waiting()], [0, [], [], []])
    assert.match(notices.join("\n"), reason)
  })

test("Codex 전용 작업이 시작 커밋을 받는 사이 다른 저장소가 마지막 자리를 잡으면 시작하지 않고 기다린다", async () => {
  openCodex(world, { max: 1 })
  codexRemote()
  await queueCodex()
  const other = world.addRepo("other")
  await world.run(() => withCloudLock(() => noteActive(other)))
  const answers = world.extra!
  let taken = false
  world.extra = (argv, opts) => {
    if (!taken && argv.includes("fetch")) {
      taken = true
      editCloudRecords(other, (rows) => void rows.push(cloudRow("b", other, { state: "running", launchedAt: 1, provider: "codex", base: "main", codex: { slug: "octo/other", start: BASE_SHA } })))
    }
    return answers(argv, opts)
  }
  const { jobs, tick } = codexTicks()
  await tick()
  const [row] = launchWaits(world.repo)
  assert.deepEqual([taken, jobs.length, replayed, cloudRecords(world.repo), row.outcome], [true, 0, [], [], undefined])
  assert.match(row.cloudBlocked!, /맥에서는 띄우지 않고 기다린다\. Codex 클라우드 동시 수 1\/1/)
})

test("Codex 구현 단계를 시작하면 맥에서 띄운 것처럼 보드의 단계와 PR 줄을 맡는다", async () => {
  openCodex(world)
  const prRow = (number: number) => ({ id: `r${number}`, number, name: `${number}번`, requirements: ["REQ1"], after: [], status: "계획 전", prs: [] })
  board({ id: "pay", title: "결제", status: "doing", feature: FEATURE, "feature-repo": world.repo, "pr-rows-design": "c0", "pr-rows": [prRow(1), prRow(2)], details: ["1. 기능 technical-design"] })
  await queueCodexStage(DOCS, [...STAGE_LINES, "board: { id: pay, pr_row: 2 }"])
  const { jobs, tick } = codexTicks()
  await tick()
  assert.equal(jobs.length, 1, launchWaits(world.repo)[0]?.cloudBlocked)
  const [item] = world.run(() => readBoard(boardPath(world.repo))) as unknown as { workers: Record<string, unknown>[] }[]
  assert.deepEqual(
    item.workers.map((one) => [one["pr-row"], one.branch, one.status]),
    [["r2", "feat/a", "done"]],
  )
  assert.equal(record().item, "pay")
})
