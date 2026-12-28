// 이미 기다리던 항목이 시작할 때의 출근 모드를 따르는지 상주 루프의 대기열 단계로 본다. 세션 시작과 다시 띄우기는 가짜 함수로 답한다.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { accountList, CLOUD_ACCOUNT } from "../../../tests/fixtures/cloud-accounts.ts"
import { cloudSpec, cloudWorld, openCodex, waitRow, type CloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { test } from "../../../tests/helpers/lock-test.ts"
import { remoteAnswer, sshAnswer } from "../../../tests/helpers/ssh-answer.ts"
import { cloudLine, cloudRecords, editCloudRecords } from "../../lib/cloud/records.ts"
import { cloudClone } from "../../lib/cloud/start.ts"
import { editLaunchWaits, launchWaits, queueCloudFirst, REPLAY_ID, waitsForMac, type LaunchWait } from "../../lib/launch/launch-queue.ts"
import { changeWorkMode } from "../../lib/machine/work-mode.ts"
import { withRepoReads } from "../../lib/machine/work-repo.ts"
import type { RunResult } from "../../lib/proc.ts"
import { ownMark } from "../../lib/spec/common-document.ts"
import { cloudDispatch } from "../../lib/usage/routing-cloud.ts"
import { main as waitCommand } from "../../worker/launch-wait.ts"
import { retryLaunchWaits } from "./launch-queue.ts"

const HOUR = 3_600_000
const answer = (stdout = "", code = 0): RunResult => ({ code, stdout, stderr: "", timedOut: false })
const issue = { key: null, issue: null }

let world: CloudWorld
let remote: string
let started: string[]
let told: string[]
let texts: string[]
let replayed: string[]

beforeEach(() => {
  world = cloudWorld()
  process.env.ORCH_CAPACITY_FORCE = "memory"
  remote = "git@github.com:octo/app.git"
  started = []
  told = []
  texts = []
  replayed = []
  writeFileSync(join(world.repo, "spec-common.md"), `${ownMark()}\n\n# 공통\n\n- 작업 규칙을 지킨다.\n`)
  const clone = cloudClone("octo/app")
  mkdirSync(join(clone, ".git"), { recursive: true })
  world.extra = (argv, opts) => {
    const other = sshAnswer(argv)
    if (other) return other
    if (argv.includes("ls-files")) return answer("src/a/x.ts\0")
    if (argv.includes("remote")) return remoteAnswer(argv, { origin: remote })
    if (argv[0] === "git" && (argv.includes(clone) || opts.cwd === clone)) return answer()
    return null
  }
  world.machine({ cloud: { account: CLOUD_ACCOUNT }, work: { hosts: ["git.example.com"] } })
})
afterEach(() => world.close())

const turnOn = (at = world.now) => changeWorkMode(() => ({ mode: { at, until: at + HOUR, repo: world.repo }, result: null }))
const turnOff = () => changeWorkMode(() => ({ mode: null, result: null }))
const queue = (...rows: LaunchWait[]) => editLaunchWaits(world.repo, (all) => void all.push(...rows))

const plain = (name: string, extra: Partial<LaunchWait> = {}, lines: string[] = []) =>
  waitRow(name, world.repo, { spec: cloudSpec(world.repo, name, { lines }), args: ["--spec", `${name}.md`, "--name", name], ...extra })

const tick = (cloud: false | object = {}) =>
  world.run(() =>
    retryLaunchWaits(world.repo, "run_a", {
      now: () => world.now,
      sleep: async () => {},
      coordinator: () => "term",
      notify: (_run: string, kind: string, text: string) => (told.push(kind), texts.push(text), { ok: true, id: "sent" }),
      // 띄우기가 이슈와 맡음을 확인한 뒤 클라우드의 차례를 얻는 것을 흉내 낸다
      replay: async (row) => {
        replayed.push(row.id)
        process.env[REPLAY_ID] = row.id
        const queued = await queueCloudFirst(world.repo, { command: "launch", spec: row.spec, args: row.args, cwd: row.cwd, cloud: issue, workAt: row.workAt })
        return answer(`LAUNCH-QUEUED ${queued?.id ?? row.id} 클라우드에서 먼저 시작한다`)
      },
      cloud: cloud === false ? false : { start: async (input: { id: string }) => (started.push(input.id), { kind: "started", url: "https://claude.ai/code/session_fake01" }), ...cloud },
    }),
  )

const flags = () => launchWaits(world.repo).map(({ id, cloud, cloudPending, cloudFirst, cloudBlocked }) => [id, Boolean(cloud), cloudPending ?? false, cloudFirst ?? false, cloudBlocked ?? null])

test("켜지 않았으면 표시 없는 항목은 그대로 맥의 차례를 기다린다", async () => {
  await queue(plain("a"))
  const before = launchWaits(world.repo)
  await tick()
  assert.deepEqual([started, replayed], [[], []])
  assert.deepEqual(
    launchWaits(world.repo).map(({ lastTry: _try, ...row }) => row),
    before,
  )
})

test("켜면 이미 기다리던 항목도 띄우기의 확인을 다시 거쳐 클라우드에서 시작한다. cloud: false 와 이어 쓰는 항목은 맥에 남는다", async () => {
  await queue(plain("a"), plain("mac", {}, ["cloud: false"]), plain("tree", { worktree: join(world.repo, "wt") }), plain("back", { cloudReturned: "세션을 만들지 못했다" }))
  turnOn()
  await tick()
  assert.deepEqual([started, replayed], [["a"], ["a"]])
  assert.deepEqual(
    cloudRecords(world.repo).map((row) => row.id),
    ["a"],
  )
  assert.deepEqual(
    flags().map(([id, cloud]) => [id, cloud]),
    [
      ["mac", false],
      ["tree", false],
      ["back", false],
    ],
  )
})

test("클라우드의 한도에 걸리면 이유를 적고 맥의 차례를 기다리며, 띄우기를 틱마다 다시 거치지 않는다", async () => {
  world.accounts = accountList(join(world.root, "account"), { now: world.now, weekly: 95 })
  await queue(plain("a"))
  turnOn()
  await tick()
  await tick()
  assert.deepEqual([started, replayed], [[], ["a"]])
  const [[, cloud, , first, blocked]] = flags()
  assert.deepEqual([cloud, first], [true, false])
  assert.match(String(blocked), /95%/)
})

test("시작하기 전에 꺼지면 맥의 차례로 돌아가고, 지시서가 직접 cloud: true 를 적은 항목은 그대로 클라우드다", async () => {
  await queue(plain("auto", { cloud: issue, cloudFirst: true, workAt: world.now }), plain("own", { cloud: issue, cloudFirst: true }, ["cloud: true"]))
  await tick()
  assert.deepEqual(started, ["own"])
  assert.deepEqual(flags(), [["auto", false, false, false, null]])
  assert.equal(launchWaits(world.repo)[0].workAt, undefined, "다음에 켜면 다시 클라우드에서 시작해 본다")
  turnOn()
  await tick()
  assert.deepEqual(started, ["own", "auto"])
})

test("꺼질 시각이 지나면 파일이 남아 있어도 꺼진 것과 같다", async () => {
  await queue(plain("a", { cloud: issue, cloudFirst: true, workAt: world.now }))
  turnOn()
  world.now += HOUR
  await tick()
  assert.deepEqual([started, flags()], [[], [["a", false, false, false, null]]])
})

test("시작 직전에 꺼졌거나 지시서를 고쳤으면 시작하지 않는다", async () => {
  await queue(plain("a", { cloud: issue, cloudFirst: true, workAt: world.now }))
  turnOn()
  await tick({ gate: async () => null, now: () => (turnOff(), world.now) })
  assert.deepEqual(started, [])
  assert.match(String(flags()[0][4]), /cloud 표시가 없거나/)
})

// 지금까지의 git 답에 앞서 한 번씩 부른다
const during = (when: (argv: string[]) => boolean, change: () => void) => {
  const answers = world.extra!
  world.extra = (argv, opts) => {
    if (when(argv)) change()
    return answers(argv, opts)
  }
}

const starting = () => cloudRecords(world.repo).some((row) => row.state === "starting")

test("고른 뒤 복사본을 받는 사이 출근 모드가 끝나거나 cloud: false 로 고치면 자리를 잡지 않고 맥의 차례로 돌린다", async () => {
  for (const [change, reason] of [
    [() => void turnOff(), /출근 모드가 꺼졌다/],
    [() => void (world.now += HOUR), /출근 모드가 꺼졌다/],
    [() => void cloudSpec(world.repo, "a", { lines: ["cloud: false"] }), /cloud: false/],
  ] as const) {
    turnOn()
    await editLaunchWaits(world.repo, (rows) => void rows.splice(0))
    await queue(plain("a", { cloud: issue, cloudFirst: true, workAt: world.now }))
    let done = false
    during(
      (argv) => !done && argv.includes("fetch") && argv.some((arg) => arg.includes("octo__app")),
      () => ((done = true), change()),
    )
    await tick()
    assert.ok(done, "복사본을 받는 명령을 봤다")
    assert.deepEqual([started, cloudRecords(world.repo)], [[], []])
    assert.match(String(flags()[0][4]), reason)
    assert.equal(flags()[0][3], false, "맥의 차례를 기다린다")
  }
})

test("자리를 잡은 뒤 보내기 전에 출근 모드가 끝나면 자리를 풀고 맥의 차례로 돌린다. 직접 표시한 작업은 그대로 보낸다", async () => {
  await queue(plain("auto", { cloud: issue, cloudFirst: true, workAt: world.now }), plain("own", { cloud: issue, cloudFirst: true }, ["cloud: true"]))
  turnOn()
  during(starting, turnOff)
  await tick()
  assert.deepEqual(started, ["own"])
  const [row] = launchWaits(world.repo)
  assert.deepEqual([row.id, row.cloud, row.cloudFirst], ["auto", undefined, undefined])
  assert.match(row.cloudReturned ?? "", /출근 모드가 꺼졌다/)
  assert.deepEqual(
    cloudRecords(world.repo).map(({ id, state }) => [id, state]),
    [
      ["auto", "ended"],
      ["own", "running"],
    ],
  )
})

test("직접 표시한 작업도 준비하는 사이 지시서가 바뀌면 옛 본문을 보내지 않는다. 맥 전용이 되면 cloud: only 였어도 맥에서 기다린다", async () => {
  for (const mark of ["cloud: true", "cloud: only"]) {
    for (const when of ["fetch", "starting"]) {
      await editLaunchWaits(world.repo, (rows) => void rows.splice(0))
      editCloudRecords(world.repo, (rows) => void rows.splice(0))
      started = []
      const only = mark === "cloud: only" ? { cloudOnly: true as const } : {}
      await queue(plain("a", { cloud: issue, cloudFirst: true, ...only }, [mark]))
      let done = false
      during(
        (argv) => !done && (when === "starting" ? starting() : argv.includes("fetch") && argv.some((arg) => arg.includes("octo__app"))),
        () => ((done = true), void cloudSpec(world.repo, "a", { lines: ["cloud: false"] })),
      )
      await tick()
      const label = `${mark} ${when}`
      assert.ok(done, label)
      assert.deepEqual(started, [], label)
      assert.deepEqual(
        cloudRecords(world.repo).map((row) => row.state),
        when === "starting" ? ["ended"] : [],
        label,
      )
      const [row] = launchWaits(world.repo)
      assert.deepEqual([row.id, waitsForMac(row, world.now), row.cloudOnly], ["a", true, undefined], label)
    }
  }
})

test("확인하는 사이 cloud: only 를 맥 전용으로 바꾸면, 설정을 고쳐야 하는 이유로 막혀도 끝내지 않고 맥에서 기다린다", async () => {
  for (const changed of [false, true]) {
    await editLaunchWaits(world.repo, (rows) => void rows.splice(0))
    await queue(plain("a", { cloud: issue, cloudFirst: true, cloudOnly: true }, ["cloud: only"]))
    world.machine({ work: { hosts: ["git.example.com"] } })
    let done = false
    // 지시서를 읽고 저장소를 확인한 뒤에 바꾼다
    let checking = false
    if (changed)
      during(
        (argv) => ((checking ||= argv.includes("--is-inside-work-tree")), !done && checking && argv.includes("remote")),
        () => ((done = true), void cloudSpec(world.repo, "a", { lines: ["cloud: false"] })),
      )
    await tick()
    assert.equal(done, changed)
    assert.deepEqual(
      launchWaits(world.repo).map((row) => [row.id, row.cloudOnly, row.outcome]),
      changed ? [["a", undefined, undefined]] : [],
    )
  }
})

test("회사 저장소인지 확인하는 사이 cloud: only 를 맥 전용으로 바꾸면 끝내지 않고 맥에서 기다린다", async () => {
  for (const changed of [false, true]) {
    await editLaunchWaits(world.repo, (rows) => void rows.splice(0))
    await queue(plain("a", { cloud: issue, cloudFirst: true, cloudOnly: true }, ["cloud: only"]))
    world.config({ cloud: { enabled: false } })
    let done = false
    if (changed)
      during(
        (argv) => !done && argv.includes("get-url"),
        () => ((done = true), void cloudSpec(world.repo, "a", { lines: ["cloud: false"] })),
      )
    await tick()
    assert.equal(done, changed)
    assert.deepEqual(
      launchWaits(world.repo).map((row) => [row.id, row.cloudOnly, row.outcome]),
      changed ? [["a", undefined, undefined]] : [],
    )
  }
})

test("확인하는 사이 저장하는 중이라 해석할 수 없는 지시서는 끝내지 않는다. 깨진 채로 있으면 한 번 알리고, 다시 읽히면 그 값을 따른다", async () => {
  for (const [after, waits] of [
    ["cloud: false", true],
    ["cloud: only", false],
  ] as const) {
    await editLaunchWaits(world.repo, (rows) => void rows.splice(0))
    world.config({ cloud: { enabled: true } })
    const row = plain("a", { cloud: issue, cloudFirst: true, cloudOnly: true }, ["cloud: only"])
    await queue(row)
    world.config({ cloud: { enabled: false } })
    let done = false
    during(
      (argv) => !done && argv.includes("get-url"),
      () => ((done = true), writeFileSync(row.spec!, "---\nboard:")),
    )
    told = []
    for (let i = 0; i < 3; i++) await tick()
    assert.ok(done)
    assert.deepEqual([launchWaits(world.repo).map((one) => one.id), told], [["a"], ["LAUNCH-WAIT-SPEC"]])
    cloudSpec(world.repo, "a", { lines: [after] })
    await tick()
    assert.deepEqual(
      launchWaits(world.repo).map((one) => [one.id, one.cloudOnly]),
      waits ? [["a", undefined]] : [],
    )
  }
})

test("확인하는 사이 지시서를 지웠으면 전처럼 끝내고, 다른 이유로 읽지 못하면 남긴다", async () => {
  for (const [change, left] of [
    [() => {}, []],
    [(file: string) => mkdirSync(file), ["a"]],
  ] as const) {
    await editLaunchWaits(world.repo, (rows) => void rows.splice(0))
    world.config({ cloud: { enabled: true } })
    const row = plain("a", { cloud: issue, cloudFirst: true, cloudOnly: true }, ["cloud: only"])
    await queue(row)
    world.config({ cloud: { enabled: false } })
    let done = false
    during(
      (argv) => !done && argv.includes("get-url"),
      () => ((done = true), rmSync(row.spec!), change(row.spec!)),
    )
    told = []
    for (let i = 0; i < 2; i++) await tick()
    assert.ok(done)
    assert.deepEqual([launchWaits(world.repo).map((one) => one.id), told], [left, [left.length ? "LAUNCH-WAIT-SPEC" : "LAUNCH-WAIT-FAILED"]])
  }
})

test("원격이 github.com 이 아닌 저장소에서 기다리던 cloud: only 는 이유와 함께 끝내고, 원격을 읽지 못했으면 기다린다", async () => {
  for (const [url, waits] of [
    ["https://gitlab.com/team/app.git", false],
    ["", true],
  ] as const) {
    await editLaunchWaits(world.repo, (rows) => void rows.splice(0))
    remote = "git@github.com:octo/app.git"
    await queue(plain("a", { cloud: issue, cloudFirst: true, cloudOnly: true }, ["cloud: only"]))
    remote = url
    await tick()
    assert.deepEqual(started, [])
    assert.deepEqual(
      launchWaits(world.repo).map((row) => row.id),
      waits ? ["a"] : [],
    )
  }
})

test("직접 표시한 작업의 본문만 바뀌어도 옛 본문을 보내지 않고, 다음 틱에 새 본문을 보낸다", async () => {
  await queue(plain("a", { cloud: issue, cloudFirst: true, cloudOnly: true }, ["cloud: only"]))
  let done = false
  during(
    (argv) => !done && argv.includes("fetch") && argv.some((arg) => arg.includes("octo__app")),
    () => ((done = true), void cloudSpec(world.repo, "a", { lines: ["cloud: only"], body: "- 새 줄이다.\n" })),
  )
  await tick()
  assert.deepEqual(started, [])
  const prompts: string[] = []
  await tick({ start: async (input: { prompt: string }) => (prompts.push(input.prompt), { kind: "started", url: "https://claude.ai/code/session_fake01" }) })
  assert.match(prompts.join(""), /새 줄이다/)
})

test("고른 뒤 공통 지시서에 홈 폴더의 경로가 들어오면 보내지 않는다", async () => {
  await queue(plain("a", { cloud: issue, cloudFirst: true, workAt: world.now }))
  turnOn()
  writeFileSync(join(world.repo, "spec-common.md"), `${ownMark()}\n\n# 공통\n\n- 검사는 \`~/tools/check.sh\` 로 한다.\n`)
  await tick()
  assert.deepEqual(started, [])
  assert.match(String(flags()[0][4]), /없는 경로 ~\/tools\/check\.sh/)
})

test("회사 저장소에서는 기다리던 항목에 어떤 표시가 있어도 클라우드에서 시작하지 않는다", async () => {
  await queue(plain("a"), plain("t", { cloud: issue, cloudFirst: true }, ["cloud: true"]), plain("o", { cloud: issue, cloudFirst: true, cloudOnly: true }, ["cloud: only"]))
  remote = "https://git.example.com/team/app.git"
  turnOn()
  await tick()
  assert.deepEqual(started, [])
  assert.deepEqual(
    launchWaits(world.repo).map((row) => row.id),
    ["a", "t"],
    "cloud: only 는 이유를 알리고 뺀다",
  )
  assert.deepEqual(
    flags().map((row) => row[3]),
    [false, false],
  )
})

test("클라우드에서 시작할 루프가 없는 저장소의 항목에는 새로 표시하지 않는다", async () => {
  await queue(plain("a"))
  turnOn()
  await tick(false)
  assert.deepEqual([started, replayed, flags()], [[], [], [["a", false, false, false, null]]])
})

test("한 틱에서 앞서 개인 저장소로 읽었어도, 자리를 잡거나 보내기 직전에 원격이 회사로 바뀌었으면 보내지 않는다", async () => {
  for (const when of ["fetch", "starting"]) {
    for (const lines of [[], ["cloud: true"]]) {
      await editLaunchWaits(world.repo, (rows) => void rows.splice(0))
      editCloudRecords(world.repo, (rows) => void rows.splice(0))
      remote = "git@github.com:octo/app.git"
      started = []
      turnOn()
      await queue(plain("a", { cloud: issue, cloudFirst: true, ...(lines.length ? {} : { workAt: world.now }) }, lines))
      let done = false
      during(
        (argv) => !done && (when === "starting" ? starting() : argv.includes("fetch") && argv.some((arg) => arg.includes("octo__app"))),
        () => ((done = true), (remote = "https://git.example.com/team/app.git")),
      )
      await withRepoReads(() => tick())
      const label = `${when} ${lines}`
      assert.ok(done, label)
      assert.deepEqual(started, [], label)
      const [row] = launchWaits(world.repo)
      assert.match(String(row.cloudReturned ?? row.cloudBlocked), /회사 저장소라 클라우드로 보내지 않는다/, label)
    }
  }
})

test("한 틱의 구간에서는 저장소의 원격을 처음 한 번과 보내기 직전의 확인 두 번만 읽는다", async () => {
  await queue(plain("a"))
  turnOn()
  let asked = 0
  during(
    (argv) => argv.at(-1) === "remote",
    () => void asked++,
  )
  await withRepoReads(() => tick())
  assert.deepEqual([started, asked], [["a"], 3])
})

// Codex 클라우드를 켜지 않은 저장소의 Codex 지시서
const CODEX = "worker: { agent: codex, model: gpt-6.2-sol, effort: low, row: small-fix, reason: 작은 변경 }"
const swapped = {
  from: { agent: "codex", model: "gpt-6.2-sol", effort: "low" },
  to: { agent: "claude", model: "claude-sonnet-5-6", effort: "high" },
  reason: "이 저장소의 cloud.codex.enabled 가 꺼져 있다. 할 일이 1개다",
}
type Started = { model: string; effort: string | null; prompt: string }
const seeing = (seen: Started[]) => ({ start: async (input: Started) => (seen.push(input), { kind: "started", url: "https://claude.ai/code/session_fake01" }) })

const waitList = async (t: { mock: { method: typeof import("node:test").mock.method } }) => {
  const lines: string[] = []
  const log = t.mock.method(console, "log", (line: string) => void lines.push(line))
  await world.run(() => waitCommand(["list", "--repo", world.repo]))
  log.mock.restore()
  return lines.join("\n")
}

test("기다리던 Codex 지시서를 Claude 로 바꿔 시작하면, 띄운 모델이 클라우드 기록과 모델별 결과에 그대로 남는다", async () => {
  await queue(plain("small", {}, [CODEX]), plain("big", {}, [CODEX]))
  cloudSpec(world.repo, "big", { lines: [CODEX], body: "- 고친다.\n".repeat(6) })
  turnOn()
  const seen: Started[] = []
  await tick(seeing(seen))
  assert.deepEqual(
    seen.map(({ model, effort }) => [model, effort]),
    [
      ["claude-sonnet-5-6", "high"],
      ["claude-opus-5-6", "high"],
    ],
  )
  assert.ok(seen.every(({ prompt }) => prompt.includes("사람이 지켜보지 않는 클라우드 세션의 작업이다")))
  const records = cloudRecords(world.repo)
  for (const [at, record] of records.entries()) {
    const dispatch = cloudDispatch(record, {}, true, false)
    assert.deepEqual([record.provider, record.model, record.effort], [undefined, seen[at].model, seen[at].effort])
    assert.deepEqual([dispatch.agent, dispatch.model, dispatch.effort, dispatch.row], ["claude", seen[at].model, seen[at].effort, "small-fix"])
  }
  assert.deepEqual(records[0].row.cloudSwap, swapped)
  assert.match(cloudLine(records[0]), / 모델 바꿈 codex gpt-6\.2-sol low 대신 claude claude-sonnet-5-6 high\(이 저장소의 .*할 일이 1개다\) /)
})

test("Claude 로 바꿔 기다리던 Codex 지시서는 출근 모드가 꺼지면 바꾼 모델을 지우고 맥에서 원래 Codex 로 뜬다", async (t) => {
  await queue(plain("a", { cloud: issue, cloudFirst: true, workAt: world.now, cloudSwap: swapped }, [CODEX]))
  assert.match(await waitList(t), /클라우드에서 시작할 모델: codex gpt-6\.2-sol low 대신 claude claude-sonnet-5-6 high/)
  await tick()
  const [row] = launchWaits(world.repo)
  assert.deepEqual([started, row.cloud, row.cloudFirst, row.cloudSwap, waitsForMac(row, world.now)], [[], undefined, undefined, undefined, true])
  assert.doesNotMatch(await waitList(t), /클라우드에서 시작할 모델/)
  assert.match(readFileSync(row.spec!, "utf8"), /agent: codex, model: gpt-6\.2-sol, effort: low/)
})

test("자리를 잡은 뒤 모드가 꺼져 되돌아온 항목에도 바꾼 모델이 남지 않는다", async () => {
  await queue(plain("a", { cloud: issue, cloudFirst: true, workAt: world.now, cloudSwap: swapped }, [CODEX]))
  turnOn()
  during(starting, turnOff)
  await tick()
  const [row] = launchWaits(world.repo)
  assert.deepEqual([started, row.cloudSwap, waitsForMac(row, world.now)], [[], undefined, true])
})

test("기다리는 사이 할 일이 늘거나 맥에 둘 이유가 생기면 대기 목록의 모델도 지금 지시서를 따른다", async () => {
  world.accounts = accountList(join(world.root, "account"), { now: world.now, weekly: 95 })
  await queue(plain("a", { cloud: issue, cloudFirst: true, workAt: world.now, cloudSwap: swapped }, [CODEX]))
  turnOn()
  cloudSpec(world.repo, "a", { lines: [CODEX], body: "- 고친다.\n".repeat(6) })
  await tick()
  assert.equal(launchWaits(world.repo)[0].cloudSwap?.to.model, "claude-opus-5-6")
  assert.match(String(flags()[0][4]), /95%/)
  cloudSpec(world.repo, "a", { lines: [CODEX.replace(" }", ", outside: 사용자가 정했다 }")] })
  await tick()
  assert.equal(launchWaits(world.repo)[0].cloudSwap, undefined)
  assert.match(String(flags()[0][4]), /worker\.outside/)
})

// Codex 클라우드를 켜고, 원격의 기준 커밋을 답하게 한다
function turnOnCodex() {
  openCodex(world)
  world.machine({
    cloud: { account: CLOUD_ACCOUNT, codex: { max: 3, repos: { "octo/app": { env: "fixture", account: "system-default" } } } },
    limits: { codex_weekly: 70 },
    work: { hosts: ["git.example.com"] },
  })
  const base = "a".repeat(40)
  const extra = world.extra!
  world.extra = (argv, opts) => {
    if (argv.includes("fetch")) return answer()
    if (argv.includes("FETCH_HEAD^{commit}")) return answer(base)
    if (argv.includes("refs/heads/main")) return answer(`${base}\trefs/heads/main`)
    return extra(argv, opts)
  }
}

// Codex 실행기를 대신해 받은 모델을 모은다. 시작한 Claude 세션은 started 에 남는다
const codexTick = async () => {
  const jobs: string[] = []
  await tick({
    start: async (input: { id: string }) => (started.push(input.id), { kind: "started", url: "https://claude.ai/code/session_fake01" }),
    codex: async (job: { model: string }) => (jobs.push(job.model), true),
  })
  return jobs
}

const lastRecord = () => {
  const record = cloudRecords(world.repo).at(-1)
  return [record?.provider, record?.model, record?.row.cloudSwap]
}

test("Claude 로 바꿔 기다리는 사이 Codex 클라우드를 켜면 원래 Codex 로 클라우드에서 시작한다. cloud: only 를 더해도 대기열에서 빠지지 않는다", async () => {
  for (const lines of [[CODEX], [CODEX, "cloud: only"]]) {
    await editLaunchWaits(world.repo, (rows) => void rows.splice(0))
    editCloudRecords(world.repo, (rows) => void rows.splice(0))
    world.config({ cloud: { enabled: true } })
    world.accounts = accountList(join(world.root, "account"), { now: world.now, weekly: 95 })
    await queue(plain("a", {}, [CODEX]))
    turnOn()
    await tick()
    assert.equal(launchWaits(world.repo)[0].cloudSwap?.to.agent, "claude")
    cloudSpec(world.repo, "a", { lines })
    turnOnCodex()
    const label = lines.join(" ")
    assert.deepEqual([await codexTick(), started], [["gpt-6.2-sol"], []], label)
    assert.deepEqual([launchWaits(world.repo), ...lastRecord()], [[], "codex", "gpt-6.2-sol", undefined], label)
  }
})

test("Codex 클라우드가 꺼진 채로 Claude 로 기다리던 항목에 cloud: only 를 더하면, 처음부터 cloud: only 인 것처럼 Codex 설정을 이유로 알리고 끝낸다", async () => {
  await queue(plain("a", { cloud: issue, cloudFirst: true, workAt: world.now, cloudSwap: swapped }, [CODEX, "cloud: only"]))
  turnOn()
  await tick()
  assert.deepEqual([started, told], [[], ["LAUNCH-WAIT-FAILED"]])
  assert.match(texts.join(), /cloud\.codex\.enabled/)
})

test("준비하는 사이 Codex 클라우드를 켜면 고른 Claude 로 시작하지 않고 클라우드의 차례에 남아, 다음 틱에 Codex 로 시작한다. 맥에 자리가 있어도 같다", async () => {
  process.env.ORCH_CAPACITY_FORCE = "open"
  for (const [when, waiting] of [
    ["fetch", { cloudFirst: true }],
    ["starting", { cloudFirst: true }],
    // 앞서 한도로 막혀 맥의 차례도 함께 기다리던 항목
    ["starting", { cloudBlocked: "한도" }],
  ] as const) {
    await editLaunchWaits(world.repo, (rows) => void rows.splice(0))
    editCloudRecords(world.repo, (rows) => void rows.splice(0))
    world.config({ cloud: { enabled: true } })
    world.accounts = accountList(join(world.root, "account"), { now: world.now })
    await queue(plain("a", { cloud: issue, ...waiting, workAt: world.now, cloudSwap: swapped }, [CODEX]))
    turnOn()
    let done = false
    during(
      (argv) => !done && (when === "starting" ? starting() : argv.includes("fetch") && argv.some((arg) => arg.includes("octo__app"))),
      () => ((done = true), turnOnCodex()),
    )
    await tick()
    assert.ok(done, when)
    assert.deepEqual([started, told, replayed], [[], [], []], when)
    const [row] = launchWaits(world.repo)
    assert.deepEqual([launchWaits(world.repo).length, Boolean(row.cloud), row.cloudFirst, row.cloudReturned], [1, true, true, undefined], when)
    assert.deepEqual(
      cloudRecords(world.repo).map((record) => record.state),
      when === "starting" ? ["ended"] : [],
      when,
    )
    assert.deepEqual([await codexTick(), started], [["gpt-6.2-sol"], []], when)
    assert.deepEqual([launchWaits(world.repo), ...lastRecord()], [[], "codex", "gpt-6.2-sol", undefined], when)
  }
})

test("준비하는 사이 routing.pins 로 Codex 를 고정하면 고른 Claude 로 시작하지 않는다", async () => {
  await queue(plain("a", { cloud: issue, cloudFirst: true, workAt: world.now, cloudSwap: swapped }, [CODEX]))
  turnOn()
  let done = false
  during(
    (argv) => !done && argv.includes("fetch") && argv.some((arg) => arg.includes("octo__app")),
    () => ((done = true), world.config({ cloud: { enabled: true }, routing: { pins: { "small-fix": { agent: "codex", model: "gpt-6.2-sol", effort: "low" } } } })),
  )
  await tick()
  assert.ok(done)
  assert.deepEqual([started, cloudRecords(world.repo)], [[], []])
  assert.match(String(flags()[0][4]), /routing\.pins/)
})

test("Codex 로 클라우드의 차례를 기다리는 사이 Codex 클라우드를 끄면 Claude 로 바꿔 시작한다", async () => {
  await queue(plain("a", { cloud: { ...issue, provider: "codex" }, cloudFirst: true, workAt: world.now }, [CODEX]))
  turnOn()
  const seen: Started[] = []
  await tick(seeing(seen))
  const [record] = cloudRecords(world.repo)
  assert.deepEqual([seen.map(({ model }) => model), record?.provider, record?.model, record?.row.cloudSwap], [["claude-sonnet-5-6"], undefined, "claude-sonnet-5-6", swapped])
})
