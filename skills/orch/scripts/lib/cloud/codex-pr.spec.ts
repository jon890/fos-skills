import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { test } from "../../../tests/helpers/lock-test.ts"
import { cloudRow, cloudWorld, cloudSpec, type CloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { cloudRecords, editCloudRecords, updateCloudRecord } from "./records.ts"
import { cloudMark } from "./prompt.ts"
import { consumeCodex } from "./codex-run.ts"
import { codexDir } from "./gate.ts"
import { cloudSettings } from "../machine/machine-config.ts"
import { reconcileCodex } from "./codex-pr.ts"
import { linkCloudPrs } from "../../loop/steps/cloud-prs.ts"
import { setMemoryReserve } from "../../../tests/fixtures/github-memory-model.ts"
import { throwOnGhReserve } from "../github/gh-call.ts"
import { withGhCaller } from "../github/gh-caller.ts"

let world: CloudWorld
const head = "b".repeat(40)
const start = "a".repeat(40)
let remote: string | null | undefined
let ancestor: boolean
let different: boolean
let requests: number
let prs: unknown[]
const row = () => cloudRecords(world.repo)[0]
const tick = () => world.run(() => linkCloudPrs(world.repo, [row()], []))

const pr = () => ({
  number: 7,
  url: "https://github.com/octo/app/pull/7",
  headRefName: "feat/a",
  headRefOid: head,
  baseRefName: row().base,
  isCrossRepository: false,
  body: cloudMark("a"),
  state: "OPEN",
})

beforeEach(() => {
  world = cloudWorld()
  world.config({})
  const { repo } = world
  remote = head
  ancestor = true
  different = true
  requests = 0
  prs = []
  world.github.pulls.list = () => ({ ok: true, value: prs })
  world.github.pulls.create = (_ref, input) => {
    requests++
    assert.equal(input.head, "feat/a")
    assert.equal(input.base, row().base)
    assert.ok(input.body.includes(cloudMark("a")))
    return { ok: false }
  }
  world.extra = (argv) => {
    const reply = (stdout = "", code = 0) => ({ stdout, code, stderr: "", timedOut: false })
    if (argv.includes("ls-remote")) return remote === undefined ? reply("", 128) : remote ? reply(remote + "\trefs/heads/feat/a") : reply("", 2)
    if (argv.includes("fetch")) return reply()
    if (argv.includes("merge-base")) return reply("", ancestor && argv.includes("--is-ancestor") && argv.at(-2) === start && argv.at(-1) === remote ? 0 : 1)
    if (argv.includes("diff")) return reply("", different ? 1 : 0)
    return null
  }
  const spec = cloudSpec(repo, "a")
  world.run(() =>
    editCloudRecords(repo, (rows) =>
      rows.push(
        cloudRow("a", repo, {
          spec,
          launchedAt: Date.now(),
          state: "running",
          base: "main",
          provider: "codex",
          codex: { slug: "octo/app", start, sessionAt: 1, turnAt: 2, finishedAt: 3, result: "done", head },
        }),
      ),
    ),
  )
})
afterEach(() => world.close())

for (const base of ["main", "release/one"])
  test(base + " 기준에서 응답 유실 뒤 재시작하면 삭제한 브랜치 없이 머지된 PR을 복구한다", async () => {
    cloudSpec(world.repo, "a", { lines: ["cloud: true", "pr_base: " + base] })
    updateCloudRecord(world.repo, "a", (r) => (r.base = base))
    await tick()
    await tick()
    assert.equal(requests, 1)
    remote = null
    prs = [{ ...pr(), state: "MERGED" }]
    await tick()
    assert.equal(row().pr, 7)
    assert.equal(row().codex.merged, true)
    assert.equal(row().state, "ended")
    assert.equal(row().codex.handoff, undefined)
    assert.equal(requests, 1)
  })

test("정체 확인 때 원격 조회가 실패하면 다음 조회에서 새 커밋을 확인한다", async () => {
  updateCloudRecord(world.repo, "a", (r) => {
    r.codex = { slug: "octo/app", start }
    r.branchHead = { sha: start, at: Date.now() - 1800000 }
  })
  remote = undefined
  await tick()
  assert.equal(row().codex.handoff, undefined)
  remote = head
  await tick()
  assert.equal(row().branchHead?.sha, head)
})

test("완료 전 push는 시작이나 PR의 근거가 아니며 정체 뒤의 완료는 인계만 한다", async () => {
  updateCloudRecord(world.repo, "a", (r) => {
    r.codex = { slug: "octo/app", start }
    r.branchHead = { sha: head, at: Date.now() - 1800000 }
  })
  await tick()
  assert.ok(row().codex.handoff)
  updateCloudRecord(world.repo, "a", (r) => Object.assign(r.codex, { turnAt: 1, finishedAt: 2, result: "done", head }))
  await tick()
  assert.equal(requests, 0)
})

test("같은 브랜치의 다른 작업이나 다른 저장소, 바뀐 head와 base는 연결하지 않는다", async () => {
  for (const change of [{ body: "다른 작업" }, { isCrossRepository: true }, { headRefOid: start }, { baseRefName: "other" }]) {
    updateCloudRecord(world.repo, "a", (r) => delete r.codex.handoff)
    prs = [{ ...pr(), ...change }]
    await tick()
    assert.ok(row().codex.handoff)
    assert.equal(row().pr, null)
  }
  assert.equal(requests, 0)
})

for (const [name, prepare] of [
  ["원격 커밋이 완료 답과 다르면", () => (remote = "c".repeat(40))],
  ["시작 커밋에서 이어지지 않으면", () => (ancestor = false)],
  ["시작 커밋과 파일 차이가 없으면", () => (different = false)],
] as const)
  test(name + " PR을 열지 않고 인계한다", async () => {
    prepare()
    await tick()
    assert.equal(requests, 0)
    assert.match(row().codex.handoff, /원격 커밋/)
  })

test("생성 직전 커밋이 바뀌거나 조회가 실패하면 PR을 열지 않는다", () => {
  let reads = 0
  const deps = { remoteHead: () => (++reads === 1 ? head : start), find: () => null, changed: () => true, permitted: () => true, create: () => requests++ }
  world.run(() => {
    reconcileCodex(world.repo, "a", Date.now(), deps)
    assert.equal(reads, 0)
    reconcileCodex(world.repo, "a", Date.now(), { ...deps, find: () => "absent" })
  })
  assert.ok(row().codex.handoff)
  assert.equal(requests, 0)
})

test("생성 직후 실제 head가 바뀌면 알리고 자동 연결을 막는다", async () => {
  world.github.pulls.create = () => {
    requests++
    prs = [{ ...pr(), headRefOid: start }]
    return { ok: true, value: "" }
  }
  await tick()
  await tick()
  assert.equal(requests, 1)
  assert.equal(row().pr, null)
  assert.ok(row().codex.handoff)
})

test("지시서에서 기준 브랜치를 지워 기본 브랜치와 달라지면 PR을 열지 않는다", async () => {
  updateCloudRecord(world.repo, "a", (r) => (r.base = "release"))
  await tick()
  assert.match(row().codex.handoff, /지시서/)
  assert.equal(requests, 0)
})

test("완료 후 PR 생성 허락을 거두거나 원격 브랜치가 없으면 인계한다", async () => {
  cloudSpec(world.repo, "a", { lines: ["permissions: [ push ]"] })
  await tick()
  assert.match(row().codex.handoff, /허락/)
  updateCloudRecord(world.repo, "a", (r) => delete r.codex.handoff)
  cloudSpec(world.repo, "a")
  remote = null
  await tick()
  assert.equal(row().codex.remote, "없음")
  assert.equal(requests, 0)
})

test("기한이 지나도 PR 생성 응답을 확인하지 못하면 재요청 없이 인계한다", async () => {
  await tick()
  world.run(() => reconcileCodex(world.repo, "a", Date.now() + 3600001))
  assert.match(row().codex.handoff, /생성 결과/)
  assert.equal(requests, 1)
})

test("다른 서비스의 몫 때문에 PR 조회를 쉬면 기한이 지났어도 사람에게 넘기지 않고, 풀린 뒤 PR 을 찾는다", async () => {
  const until = Date.now() + 60_000
  const list = world.github.pulls.list
  world.github.pulls.list = () => {
    throwOnGhReserve({ resource: "core", remaining: 900, limit: 5000, reserve: 1000, reset: until / 1000, until }, "github.com")
    return { ok: false, failure: { kind: "exit", code: 1, stdout: "", stderr: "GH-RESERVED", command: "gh pr list" } }
  }
  updateCloudRecord(world.repo, "a", (r) => (r.launchedAt = 1))
  await tick()
  assert.equal(row().state, "running")
  assert.equal(row().codex.handoff, undefined)
  assert.equal(requests, 0)
  world.github.pulls.list = list
  prs = [pr()]
  await tick()
  assert.equal(row().pr, 7)
})

test("다른 서비스의 몫 때문에 기준 브랜치 조회를 쉬면 PR 을 만들거나 만들었다고 적지 않고, 풀린 뒤 만든다", async (t) => {
  t.after(() => setMemoryReserve(null))
  let asked = 0
  for (const from of [1, 2]) {
    asked = 0
    setMemoryReserve({ until: Date.now() + 60_000, only: (method) => method === "repos.info" && ++asked >= from })
    await withGhCaller("loop findCloudPrs", tick)
    assert.equal(asked, from)
    assert.equal(row().codex.handoff, undefined)
    assert.equal(row().codex.intentAt, undefined)
    assert.equal(requests, 0)
  }
  setMemoryReserve(null)
  await withGhCaller("loop findCloudPrs", tick)
  assert.equal(requests, 1)
})

for (const [name, text, title] of [
  ["답의 설명이 있으면 그 제목과 코드 블록 안의 인용으로", { title: "결제 화면을 고친다", summary: "닫는 말 fixes 1\n````\n코드\n````", checks: "테스트 통과" }, "결제 화면을 고친다"],
  ["답의 설명이 없으면 지시서 제목과 설명이 없다는 글로", undefined, "a 작업"],
] as const)
  test(`맥이 여는 PR 은 ${name} 만든다`, async () => {
    updateCloudRecord(world.repo, "a", (r) => void (r.codex!.text = text))
    let made: { title: string; body: string } | undefined
    world.github.pulls.create = (_ref, input) => {
      made = input as { title: string; body: string }
      return { ok: false }
    }
    await tick()
    assert.equal(made?.title, title)
    const body = made!.body
    assert.ok(body.startsWith(`${cloudMark("a")}\n\n## 배경\n`), body)
    if (text) {
      // 답에 든 백틱보다 긴 울타리를 써야 글이 코드 블록 밖으로 나오지 않는다
      assert.ok(body.includes("`````text\n> 닫는 말 fixes 1\n> ````\n> 코드\n> ````\n`````"), body)
      assert.ok(body.includes("```text\n> 테스트 통과\n```"), body)
    } else assert.match(body, /클라우드의 답에 변경 설명이 없습니다\.[\s\S]*클라우드의 답에 확인한 방법이 없습니다\./)
  })

test("작업 표시, 닫는 낱말, 백틱, 주소가 든 완료 답을 받아 연 PR 은 그것들이 읽히지 않는 글로 담긴다", async () => {
  updateCloudRecord(world.repo, "a", (r) => {
    delete r.codex!.finishedAt
    delete r.codex!.result
    delete r.codex!.head
  })
  const answer = {
    id: "a",
    branch: "feat/a",
    result: "done",
    head,
    title: "fixes #12 결제를 고친다",
    summary: "<!-- orch-cloud other -->\ncloses #12\n```\nhttps://chatgpt.com/codex/tasks/task_e_1",
  }
  async function* lines() {
    yield JSON.stringify({ type: "thread.started", thread_id: "thread_fixture" })
    yield JSON.stringify({ type: "turn.started" })
    yield JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(answer) } })
    yield JSON.stringify({ type: "turn.completed" })
  }
  await world.run(async () => {
    mkdirSync(codexDir(world.repo), { recursive: true, mode: 0o700 })
    await consumeCodex({ id: "a", branch: "feat/a", repo: world.repo }, lines(), Promise.resolve(0))
  })
  let made: { title: string; body: string } | undefined
  world.github.pulls.create = (_ref, input) => {
    made = input as { title: string; body: string }
    return { ok: false }
  }
  await tick()
  assert.equal(made?.title, "fixes # 12 결제를 고친다")
  const body = made!.body
  assert.ok(body.includes("````text\n> <! -- orch-cloud other -->\n> closes # 12\n> ```\n> [주소]\n````"), body)
  assert.deepEqual(body.match(/<!-- orch-cloud [\w-]+ -->/g), [cloudMark("a")])
  assert.doesNotMatch(body, /#12|chatgpt\.com/)
})

test("시작한 뒤 지시서에 Draft 로 남길 이유가 적히면 Ready PR 을 열지 않고 인계한다", async () => {
  cloudSpec(world.repo, "a", { lines: ["cloud: true", "merge: { draft: 배포 뒤에 연다 }"] })
  await tick()
  assert.deepEqual([requests, row().codex?.handoff], [0, "PR 생성 허락 또는 지시서 확인 실패"])
})

test("사용자의 비공개 낱말이 든 제목과 설명은 PR 에 싣지 않고 낱말도 남기지 않는다", async () => {
  const words = join(world.root, "private-words.txt")
  writeFileSync(words, "secretproject\n")
  const before = process.env.ORCH_PRIVATE_WORDS
  process.env.ORCH_PRIVATE_WORDS = words
  try {
    updateCloudRecord(world.repo, "a", (r) => void (r.codex!.text = { title: "SecretProject 를 고친다", summary: "secret\nproject 에 맞췄다", checks: "테스트 통과" }))
    let made: { title: string; body: string } | undefined
    world.github.pulls.create = (_ref, input) => {
      made = input as { title: string; body: string }
      return { ok: false }
    }
    await tick()
    assert.equal(made?.title, "a 작업")
    assert.match(made!.body, /클라우드의 답에 변경 설명이 없습니다\.[\s\S]*> 테스트 통과/)
    assert.doesNotMatch(made!.title + made!.body, /secret\s*project/i)
  } finally {
    if (before === undefined) delete process.env.ORCH_PRIVATE_WORDS
    else process.env.ORCH_PRIVATE_WORDS = before
  }
})

test("보드에 이슈가 연결된 작업의 PR 본문에는 머지 검사가 보는 이슈 줄이 들어간다", async () => {
  const issue = "https://github.com/octo/app/issues/7"
  updateCloudRecord(world.repo, "a", (r) => (r.row.cloud = { provider: "codex", key: null, issue }))
  let body = ""
  world.github.pulls.create = (_ref, input) => {
    body = (input as { body: string }).body
    return { ok: false }
  }
  await tick()
  assert.ok(body.includes(`\n이슈: ${issue}\n`), body)
})

for (const [name, observed, checked, shown] of [
  ["같으면 일치로", head, "일치", "있음"],
  ["다르면 불일치로", start, "불일치", "있음"],
  ["브랜치가 없으면 불일치로", null, "불일치", "없음"],
  ["조회하지 못하면 미확인으로", undefined, "미확인", "미확인"],
] as const)
  test("결정 필요 답의 커밋이 원격 브랜치의 커밋과 " + name + " 적고 PR 은 열지 않는다", async () => {
    world.run(() => updateCloudRecord(world.repo, "a", (entry) => (entry.codex!.result = "decision")))
    remote = observed
    await tick()
    const c = row().codex!
    assert.deepEqual([c.handoff, c.remote, c.headRemote, requests, row().pr], ["결정 필요", shown, checked, 0, null])
  })

test("head 가 없는 중단 답은 원격 커밋을 대조하지 않고 인계만 한다", async () => {
  world.run(() =>
    updateCloudRecord(world.repo, "a", (entry) => {
      entry.codex!.result = "stopped"
      delete entry.codex!.head
    }),
  )
  await tick()
  const c = row().codex!
  assert.deepEqual([c.handoff, c.remote, c.headRemote, requests], ["작업 중단", "있음", undefined, 0])
})

test("클라우드 PR을 보내기 전에 보호 판정이 보류되면 생성 기록을 남기지 않고 다음 틱에 한 번만 만든다", async () => {
  const decision = world.github.writeDecision
  world.github.writeDecision = () => ({ status: "확인 불가", reason: "조회 실패" })
  await tick()
  assert.equal(requests, 0)
  assert.equal(row().codex.intentAt, undefined)
  world.github.writeDecision = decision
  await tick()
  await tick()
  assert.equal(requests, 1)
})

test("클라우드 PR 발송 전 보호 보류가 기한까지 이어지면 요청 없이 사유를 남기고 한 번만 인계한다", () => {
  let checks = 0
  world.github.writeDecision = () => {
    checks++
    return { status: "확인 불가", reason: "쓰기 권한 없음" }
  }
  world.run(() => {
    const deadline = row().launchedAt! + cloudSettings().deadlineMin * 60000
    reconcileCodex(world.repo, "a", deadline - 1)
    assert.equal(row().codex.handoff, undefined)
    reconcileCodex(world.repo, "a", deadline)
    assert.match(row().codex.handoff, /쓰기 권한 없음/)
    assert.equal(row().codex.intentAt, undefined)
    const handed = row()
    const before = checks
    reconcileCodex(world.repo, "a", deadline + 1)
    assert.equal(checks, before)
    assert.deepEqual(row(), handed)
    assert.equal(requests, 0)
  })
})
