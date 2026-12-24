// 지시서의 pr_base 로 시작하는 클라우드 작업: 원격 확인, 시작 브랜치, 세션에 보내는 지시, 맥으로 돌아갈 때의 인자.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { cloudSpec, cloudWorld, waitRow, type CloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { test } from "../../../tests/helpers/lock-test.ts"
import { editLaunchWaits, launchWaits } from "../launch/launch-queue.ts"
import { ensure } from "../paths.ts"
import type { RunResult } from "../proc.ts"
import { acquireQueueLock, releaseQueueLock } from "../queue/queue-lock.ts"
import { ownMark } from "../spec/common-document.ts"
import { readSpecFrontmatter } from "../spec/spec-frontmatter.ts"
import { recoverClouds, replayLock, startCloudWaits } from "./dispatch.ts"
import { cloudOnlyProblem, startBase } from "./gate.ts"
import { cloudRecords } from "./records.ts"
import { cloudClone, type CloudStart, type StartInput } from "./start.ts"

const answer = (stdout = "", code = 0): RunResult => ({ code, stdout, stderr: "", timedOut: false })
const BASE = "feat/pay"
let world: CloudWorld
let started: StartInput[]
let result: CloudStart
let clone: string[][]

beforeEach(() => {
  world = cloudWorld()
  started = []
  clone = []
  result = { kind: "started", url: "https://claude.ai/code/session_fake01" }
  writeFileSync(join(world.repo, "spec-common.md"), `${ownMark()}\n\n# 공통\n\n- 작업 규칙을 지킨다.\n`)
  const dir = cloudClone("octo/app")
  mkdirSync(join(dir, ".git"), { recursive: true })
  world.extra = (argv, opts) => {
    if (argv.includes("ls-files")) return answer("src/a/x.ts\0")
    if (argv[0] !== "git" || !(argv.includes(dir) || opts.cwd === dir)) return null
    clone.push(argv)
    return answer()
  }
})
afterEach(() => world.close())

const spec = (...lines: string[]) => cloudSpec(world.repo, "a", { lines: ["cloud: true", ...lines] })
const metaOf = (file: string) => {
  const read = readSpecFrontmatter(readFileSync(file, "utf8"))
  assert.ok(read.format === "frontmatter")
  return read.meta
}
const dispatch = async (file: string) => {
  await editLaunchWaits(world.repo, (rows) => void rows.push(waitRow("a", world.repo, { spec: file, args: ["--spec", "a.md", "--name", "a"], cloud: { key: null, issue: null } })))
  await again()
}
const again = async () => {
  const held = (ensure("queue", world.repo), acquireQueueLock(replayLock(world.repo))!)
  await world.run(() => startCloudWaits(world.repo, held, { now: () => world.now, start: async (input) => (started.push(input), result) }))
  releaseQueueLock(replayLock(world.repo), held)
}
const waiting = () => launchWaits(world.repo)[0]

test("pr_base 가 원격에 있으면 그 브랜치에서 시작하고, 세션에 가는 지시와 기록에 그 값을 적는다", async () => {
  world.remoteBranches = [BASE]
  await dispatch(spec(`pr_base: origin/${BASE}`))
  assert.equal(started.length, 1, waiting()?.cloudBlocked)
  const { prompt } = started[0]
  assert.match(prompt, /^- 다른 일을 하기 전에 먼저 `git fetch origin feat\/pay` 로 받은 `origin\/feat\/pay` 최신에서 `feat\/a` 브랜치를 만들고/m)
  assert.match(prompt, /PR 하나를 `feat\/pay` 를 base 로 연다/)
  assert.match(prompt, /base 가 `main` 라거나 `origin\/main` 를 쓰라는 문장이 있어도 `feat\/pay`/)
  assert.doesNotMatch(prompt, /기본 브랜치 `|`main` 를 base 로/)
  assert.ok(clone.some((argv) => argv.includes("fetch") && argv.some((arg) => arg.startsWith(`+refs/heads/${BASE}:`))))
  assert.ok(clone.some((argv) => argv.includes("checkout") && argv.includes(`origin/${BASE}`)))
  assert.equal(cloudRecords(world.repo)[0].base, BASE)
})

test("pr_base 가 원격에 없으면 막고, 원격을 읽지 못한 것과 다른 이유를 적는다", async () => {
  await dispatch(spec(`pr_base: ${BASE}`))
  assert.deepEqual([started, clone], [[], []])
  assert.match(waiting().cloudBlocked!, /pr_base `feat\/pay` 가 원격에 없다/)
  world.remoteBranches = null
  await again()
  assert.match(waiting().cloudBlocked!, /원격을 읽지 못해 pr_base `feat\/pay` 가 있는지 확인하지 못했다/)
  world.remoteBranches = [BASE]
  await again()
  assert.equal(started.length, 1)
})

test("없는 pr_base 만 고칠 이유로 보고, 읽지 못한 것은 기다리면 풀릴 이유로 본다", () => {
  const meta = metaOf(spec(`pr_base: ${BASE}`))
  const look = () => world.run(() => ({ base: startBase(world.repo, "main", meta), only: cloudOnlyProblem(world.repo, meta) }))
  const missing = look()
  assert.ok(!missing.base.ok && missing.base.fix)
  assert.match(missing.only ?? "", /원격에 없다\. 그 브랜치를 push 하거나/)
  world.remoteBranches = null
  const unread = look()
  assert.ok(!unread.base.ok)
  assert.deepEqual([unread.base.fix, unread.only], [undefined, null])
})

test("pr_base 가 없거나 기본 브랜치면 원격을 묻지 않고 지금처럼 기본 브랜치에서 시작한다", async () => {
  for (const lines of [[], ["pr_base: main"]]) {
    const meta = metaOf(spec(...lines))
    assert.deepEqual(startBase(world.repo, "main", meta), { ok: true, base: "main" })
  }
  await dispatch(spec())
  assert.match(started[0].prompt, /저장소의 기본 브랜치 `main` 최신에서/)
  assert.doesNotMatch(started[0].prompt, /시작 브랜치와 PR base/)
  assert.deepEqual([cloudRecords(world.repo)[0].base, cloudRecords(world.repo)[0].row.args], [undefined, ["--spec", "a.md", "--name", "a"]])
})

test("클라우드에서 막혔거나 세션 없이 끝나 맥에서 띄울 항목은 같은 base 로 띄운다", async () => {
  const args = ["--base", BASE, "--spec", "a.md", "--name", "a"]
  world.remoteBranches = null
  await dispatch(spec(`pr_base: ${BASE}`))
  await again()
  assert.deepEqual(waiting().args, args)
  world.remoteBranches = [BASE]
  result = { kind: "none", reason: "폴더를 신뢰하지 않았다" }
  await again()
  await world.run(() => recoverClouds(world.repo, world.now))
  assert.deepEqual([started.length, waiting().cloudReturned, waiting().args], [1, "폴더를 신뢰하지 않았다", args])
})

test("기다리는 사이 pr_base 를 지우면 맥에서 띄울 인자에서도 뺀다", async () => {
  await dispatch(spec(`pr_base: ${BASE}`))
  spec()
  result = { kind: "none", reason: "실패" }
  await again()
  assert.deepEqual(waiting().args, ["--spec", "a.md", "--name", "a"])
})
