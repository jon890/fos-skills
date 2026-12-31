// 정기 정리의 상태 단계(state.ts)가 근거를 읽지 못했거나 아직 쓰는 파일을 남기는 조건을 본다.
// 기한이 지나 옮기는 기본 경우는 ../cleanup-sweep-launched.spec.ts 와 ../cleanup-sweep-state.spec.ts 에 있다.
// 가짜 실행 파일, 상태와 공통 도우미는 tests/fixtures/cleanup-sweep.ts 가 소유한다.

import assert from "node:assert/strict"
import { mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { beforeEach, describe, test, type TestContext } from "node:test"
import type { VerificationEvent } from "../../core/verifications.schema.ts"
import { CleanupGitHub } from "../../../tests/fixtures/cleanup-github.ts"
import { exists, fx, gone, has, lacks, runSweep, worktree } from "../../../tests/fixtures/cleanup-sweep.ts"
import { merge, pass, putRecord, request } from "../../../tests/fixtures/verification-events.ts"

const DAY = 86_400_000

let trash: string
beforeEach(() => {
  trash = join(fx.tmp, "trash")
  mkdirSync(join(fx.repo, ".orch"), { recursive: true })
})

const orch = (rel: string) => join(fx.repo, ".orch", rel)
const preview = () => runSweep(["--trash", trash])
const sweep = () => runSweep(["--apply", "--trash", trash])

function age(target: string, days: number): void {
  const at = new Date(Date.now() - days * DAY)
  utimesSync(target, at, at)
}

function put(target: string, value: unknown, days = 4): string {
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, typeof value === "string" ? value : JSON.stringify(value))
  age(target, days)
  return target
}

const file = (rel: string, value: unknown, days = 4): string => put(orch(rel), value, days)
const config = (value: unknown): string => file("config.json", value)

// 파일 하나가 든 오래된 폴더. 폴더 경로를 돌려준다
function folder(rel: string, days = 4): string {
  const target = dirname(file(join(rel, "body.md"), "본문", days))
  age(target, days)
  return target
}

function moved(rels: string[], out: string): void {
  for (const rel of rels) {
    gone(orch(rel), out)
    exists(join(trash, rel), out)
  }
}

describe("자동 머지 큐의 로그", () => {
  const LOG = "state/auto-merge/20261001T100000Z.log"
  beforeEach(() => {
    fx.prViews["41"] = { state: "MERGED" }
    file(LOG, "MERGED 41\nQUEUE-DONE\n")
  })

  test("자동 머지 상태가 깨졌으면 지금 큐의 로그를 알 수 없어 모두 남기고, 고친 뒤에 옮긴다", async () => {
    file("state/auto-merge.json", "{")
    exists(orch(LOG), await sweep())
    file("state/auto-merge.json", { queue: null })
    moved([LOG], await sweep())
  })

  test("자동 머지 상태 파일이 없으면 도는 큐가 없는 것이라 끝난 로그를 옮긴다", async () => {
    moved([LOG], await sweep())
  })

  test("프로세스가 열어 둔 머지 큐 로그는 PR 이 모두 끝났어도 남기고, 닫은 뒤에 옮긴다", async () => {
    let opened = true
    fx.answers.set(join(fx.bin, "lsof"), (args) => (args[0] === "-t" ? { code: opened ? 0 : 1, stdout: opened ? "4242\n" : "", stderr: "", timedOut: false } : null))
    exists(orch(LOG), await sweep())
    opened = false
    moved([LOG], await sweep())
  })
})

describe("띄우기 기록과 마무리 표시", () => {
  const LAUNCH = "state/launched-workers/ctx_done.json"
  const launch = () => file(LAUNCH, { dispatch: "ctx_done", branch: "finished", worktree: join(fx.wts, "finished") })

  test("열린 PR 목록을 읽지 못하면 띄우기 기록을 남기고, 읽으면 옮긴다", async () => {
    launch()
    fx.ghFailOn = ["--state open"]
    exists(orch(LAUNCH), await sweep())
    fx.ghFailOn = []
    moved([LAUNCH], await sweep())
  })

  test("모든 Run 의 worker 를 읽지 못하면 도는 dispatch 일 수 있어 띄우기 기록을 남긴다", async () => {
    launch()
    fx.scope = "bound"
    fx.answers.set(join(fx.bin, "orca"), (args) => (args[1] === "run-list" ? { code: 1, stdout: "", stderr: "offline", timedOut: false } : null))
    exists(orch(LAUNCH), await sweep())
  })

  test("깨진 띄우기 기록은 워크트리가 남았는지 몰라 남기고, 옆의 끝난 기록은 옮긴다", async () => {
    launch()
    const broken = file("state/launched-workers/ctx_broken.json", "{")
    const out = await sweep()
    exists(broken, out)
    moved([LAUNCH], out)
  })

  test("상태를 읽지 못한 PR 의 마무리 표시는 남기고 머지된 PR 의 표시만 옮긴다", async () => {
    fx.prViews["41"] = { state: "MERGED" }
    Object.assign(fx.prViews["41"], { mergedAt: "2026-10-01T11:00:00Z" })
    const done = "state/finish-started/41"
    file(done, "2026-10-01T10:00:00Z\n")
    const failed = "state/finish-wait/41"
    file(failed, "2026-10-01T10:00:00Z\n")
    file("state/pr-claims/finish-41/owner", { pid: 2147483647, identity: "gone", token: "old", note: "finish", at: "2026-10-01T10:00:00Z" })
    const held = file("state/finish-wait/42", "2026-10-01T10:00:00Z\n")
    const unknown = file("state/finish-started/42", "2026-10-01T10:00:00Z\n")
    const out = await sweep()
    exists(unknown, out)
    exists(held, out)
    moved([done, failed], out)
  })
})

describe("마무리 회차 보관", () => {
  test("보관 기간이 0일이어도 최근 시작과 최근 머지, 시각 미확인은 연속 정리에서 모두 보호한다", async () => {
    config({ cleanup: { state_days: 0 } })
    const old = new Date(Date.now() - DAY).toISOString()
    const recent = new Date(Date.now() - 30 * 60_000).toISOString()
    const kept: string[] = []
    for (const [n, start, merge] of [
      [71, recent, old],
      [72, old, recent],
      [73, "?", old],
      [74, old, "?"],
      [75, old, old],
    ] as const) {
      const merged = { state: "MERGED", mergedAt: merge }
      fx.prViews[n] = merged
      for (const rel of [`state/finish-started/${n}`, `state/finish-wait/${n}`, `state/routing-retry/${n}.json`]) {
        const target = file(rel, rel.endsWith(".json") ? { pr: n, startedAt: start } : old)
        if (n !== 75) kept.push(target)
      }
    }
    const first = await sweep()
    moved(["state/finish-started/75", "state/finish-wait/75", "state/routing-retry/75.json"], first)
    for (const out of [first, await sweep()]) for (const target of kept) exists(target, out)
  })

  test("대기 파일이 없으면 죽은 실행권도 보존하고 대기 중 죽은 소유자의 파일은 함께 정리한다", async () => {
    const owner = { pid: 2147483647, identity: "gone", token: "old", note: "finish", at: "2026-10-01T10:00:00Z" }
    for (const n of [78, 79]) {
      fx.prViews[n] = { state: "CLOSED" }
      file(`state/pr-claims/finish-${n}/owner`, owner)
      file(`state/routing-retry/${n}.json`, "{")
    }
    file("state/finish-wait/79", "대기")
    const out = await sweep()
    moved(["state/routing-retry/79.json", "state/finish-wait/79"], out)
    exists(orch("state/routing-retry/78.json"), out)
  })
})

describe("worker 가 돌려준 산출물", () => {
  test("워크트리가 남은 worker 의 대기 산출물은 기한이 지나도 남긴다", async () => {
    worktree("live-worker", { push: false })
    const live = folder("from-workers/pending/live-worker")
    folder("from-workers/pending/gone-worker")
    const out = await sweep()
    exists(join(live, "body.md"), out)
    moved(["from-workers/pending/gone-worker"], out)
  })

  test("옛 handoff 에 남은 산출물도 그 워크트리가 있으면 휴지통이 아니라 from-workers 로 옮긴다", async () => {
    worktree("live-worker", { push: false })
    folder("handoff/pending/live-worker")
    folder("handoff/pending/gone-worker")
    const out = await sweep()
    exists(orch("from-workers/pending/live-worker/body.md"), out)
    exists(join(trash, "handoff/pending/gone-worker/body.md"), out)
  })

  test("미리 보기는 옮긴 자리의 기록을 고치지 않고, --apply 가 없어진 자리의 기록만 지운다", async () => {
    const left = file("from-workers/note.md", "메모", 0)
    const at = "2026-10-01T00:00:00Z"
    const kept = { from: orch("handoff/note.md"), to: left, at }
    const saved = file("state/from-workers-moves.json", { migratedAt: at, moves: [kept, { from: orch("handoff/old.md"), to: join(fx.tmp, "없는 파일.md"), at }] })
    const before = readFileSync(saved, "utf8")
    await preview()
    assert.equal(readFileSync(saved, "utf8"), before)
    await sweep()
    assert.deepEqual(JSON.parse(readFileSync(saved, "utf8")), { migratedAt: at, moves: [kept] })
  })
})

describe("미리보기와 승인 카드", () => {
  // 누른 지 days 일이 지난 승인 카드
  function pressed(version: number, id: string, path: string, days: number): Record<string, unknown> {
    const at = new Date(Date.now() - days * DAY).toISOString()
    return {
      id,
      version,
      kind: "post",
      title: id,
      state: "approved",
      run: "run-1",
      terminal: null,
      preview: { path, sha256: "x" },
      item: null,
      step: null,
      then: null,
      real: null,
      command: null,
      createdAt: at,
      closedAt: at,
      press: { action: "approve", terminal: null, origin: "human", at, nonce: "n" },
      note: null,
      reason: null,
    }
  }
  const approvals = (root: string, entries: Record<string, unknown>[]) => put(join(root, ".orch/state/approvals.json"), { seq: entries.length, entries }, 0)
  const states = (saved: string) => (JSON.parse(readFileSync(saved, "utf8")) as { entries: { id: string; state: string }[] }).entries.map(({ id, state }) => `${id}:${state}`)

  test("승인 파일이 깨졌으면 열린 카드가 쓰는지 몰라 기한이 지난 미리보기도 남긴다", async () => {
    const target = folder("previews/item-old", 9)
    const saved = file("state/approvals.json", "{")
    const out = await sweep()
    exists(target, out)
    has(out, "미리보기는 남긴다: 승인 파일을 읽지 못했다")
    rmSync(saved)
    moved(["previews/item-old"], await sweep())
  })

  test("previews/.keep 에 적은 이름만 기한이 지나도 남긴다", async () => {
    const target = folder("previews/item-keep", 9)
    folder("previews/item-old", 9)
    file("previews/.keep", "item-keep\n")
    const out = await sweep()
    exists(target, out)
    moved(["previews/item-old"], out)
  })

  test("previews/.keep 을 읽지 못하면 남기라고 적은 이름을 몰라 미리보기를 모두 남긴다", async () => {
    const target = folder("previews/item-old", 9)
    // 파일 자리에 폴더가 있어 읽을 수 없다
    mkdirSync(orch("previews/.keep"))
    const out = await sweep()
    exists(target, out)
    has(out, "미리보기는 남긴다: .keep 을 읽지 못했다")
  })

  test("미리보기를 휴지통으로 옮기지 못하면 이유를 내고 그 승인 카드를 닫지 않으며, 다음 정리가 다시 옮긴다", async () => {
    const target = folder("previews/item-used", 0)
    const saved = approvals(fx.repo, [pressed(1, "item-used", join(target, "body.md"), 4)])
    // 휴지통의 previews 폴더 자리에 파일이 있어 옮길 수 없다
    const blocked = put(join(trash, "previews"), "")
    const out = await sweep()
    exists(target, out)
    has(out, `미리보기를 남긴다 ${target}: `)
    lacks(out, "APPROVAL-EXPIRED")
    assert.deepEqual(states(saved), ["item-used:approved"])
    rmSync(blocked)
    moved(["previews/item-used"], await sweep())
    assert.deepEqual(states(saved), ["item-used:cancelled"])
  })

  test("보드 항목에 상태가 없으면 끝났다고 보지 않아 그 미리보기를 남긴다", async () => {
    file("board.json", { items: [{ id: "item-blank" }, { id: "item-done", status: "done" }] })
    const target = folder("previews/item-blank", 9)
    folder("previews/item-done", 9)
    const out = await sweep()
    exists(target, out)
    has(out, `미리보기를 남긴다 ${target}: 보드 항목 item-blank 가 아직 끝나지 않았다(상태 없음)`)
    moved(["previews/item-done"], out)
  })

  test("승인 파일을 다른 저장소와 함께 쓰면 그 저장소의 미리보기를 가진 카드는 기한이 지나도 닫지 않는다", async () => {
    const other = join(fx.tmp, "other")
    put(join(other, ".orch/board.json"), { items: [] })
    config({ finish: { board: join(other, ".orch/board.json") } })
    const mine = folder("previews/item-mine", 0)
    const theirs = put(join(other, ".orch/previews/item-theirs/body.md"), "본문", 0)
    const saved = approvals(other, [pressed(1, "item-mine", join(mine, "body.md"), 4), pressed(2, "item-theirs", theirs, 4)])
    const out = await sweep()
    moved(["previews/item-mine"], out)
    lacks(out, "APPROVAL-EXPIRED item-theirs")
    assert.deepEqual(states(saved), ["item-mine:cancelled", "item-theirs:approved"])
  })
})

test("보드를 읽지 못하면 받은 쪽이 물은 질문 기록을 남기고, 읽으면 끝난 항목의 기록을 옮긴다", async () => {
  const handoff = "ho-20261201010101-abcd"
  const rel = `state/relay/${handoff}-q1.json`
  file(rel, { version: 1, id: `${handoff}-q1`, role: "ask", handoff, item: "item-1", state: "answered", updatedAt: new Date(Date.now() - 4 * DAY).toISOString() })
  const board = file("board.json", "{")
  exists(orch(rel), await sweep())
  writeFileSync(board, JSON.stringify({ items: [{ id: "item-1", status: "done" }] }))
  moved([rel], await sweep())
})

describe("독립 검증 기록", () => {
  function record(branch: string, events: VerificationEvent[], days = 31): string {
    const saved = putRecord(orch(""), branch, events)
    age(saved, days)
    return saved
  }

  // 옮길 기록을 고른 뒤 잠그기 전인 PR 상태 조회 때 change 를 한 번 부른다
  function whileAsking(t: TestContext, change: () => void): void {
    const model = CleanupGitHub.prototype as unknown as { failureOf: (method: string, call: unknown) => unknown }
    const original = model.failureOf
    let done = false
    t.mock.method(model, "failureOf", function (this: unknown, method: string, call: unknown) {
      if (method === "pulls.byNumbers" && !done) {
        done = true
        change()
      }
      return original.call(this, method, call)
    })
  }

  beforeEach(() => {
    fx.prViews = { "41": { state: "MERGED" }, "42": { state: "MERGED" } }
  })

  test("PR 상태를 묻는 사이 같은 브랜치에 새 검증이 등록되면 그 기록을 옮기지 않는다", async (t) => {
    const events = [request(41), merge(41, "done")]
    const raced = record("feat/raced", events)
    const next = record("feat/next", [request(42)])
    whileAsking(t, () => putRecord(orch(""), "feat/raced", [...events, request(null, "r2")]))
    const out = await sweep()
    gone(next, out)
    exists(raced, out)
    assert.equal((JSON.parse(readFileSync(raced, "utf8")) as { events: unknown[] }).events.length, 3)
  })

  test("PR 상태를 묻는 사이 기록 하나가 깨지면 이유와 함께 남기고 나머지를 계속 옮긴다", async (t) => {
    // 정리는 파일 이름 차례로 돈다. 깨진 기록 뒤의 것도 옮기는지 보려고 이름이 앞선 쪽을 깨뜨린다
    const [first, second] = [record("feat/a", [request(41)]), record("feat/b", [request(42)])].toSorted()
    whileAsking(t, () => writeFileSync(first, "{"))
    const out = await sweep()
    exists(first, out)
    has(out, `독립 검증 기록을 남긴다 ${first}: `)
    gone(second, out)
  })

  test("state_days 를 30일보다 길게 두면 머지 기록만 그 기한까지 남기고, 검증 기록은 30일 뒤 옮긴다", async () => {
    config({ cleanup: { state_days: 60 } })
    const merged = record("feat/merged", [merge(41, "done")])
    const verified = record("feat/verified", [pass(42, "a".repeat(40)), merge(42, "done")])
    const out = await sweep()
    exists(merged, out)
    gone(verified, out)
  })
})

for (const [name, old, recent] of [
  ["night-log-hook", "session-old", "session-new"],
  ["board-tidy-hook", "session-old", "session-new"],
  ["merged-at", "41", "42"],
] as const) {
  test(`${name} 의 표시는 기한이 지난 것만 옮긴다`, async () => {
    const stay = file(`state/${name}/${recent}`, "", 2)
    file(`state/${name}/${old}`, "")
    const out = await sweep()
    exists(stay, out)
    moved([`state/${name}/${old}`], out)
  })
}

describe("다른 항목에 합친 항목", () => {
  const handoff = "ho-20261201010101-abcd"
  const relay = `state/relay/${handoff}-q1.json`
  const kept = ["previews/item-old-report", "data/item-old", relay]
  beforeEach(() => {
    for (const rel of ["previews/item-old-report", "data/item-old"]) folder(rel, 9)
    file(relay, { version: 1, id: `${handoff}-q1`, role: "ask", handoff, item: "item-old", state: "answered", updatedAt: new Date(Date.now() - 4 * DAY).toISOString() })
  })

  test("합친 항목이 끝날 때까지 옛 id 의 미리보기, 자료, 질문 기록을 남기고, 끝나면 옮긴다", async () => {
    const board = (status: string) => file("board.json", { items: [{ id: "item-y", status, absorbed: ["item-old"] }] })
    board("doing")
    const out = await sweep()
    for (const rel of kept) exists(orch(rel), out)
    board("done")
    moved(kept, await sweep())
  })

  test("어느 항목에도 합치지 않은 옛 id 의 것은 지금처럼 옮긴다", async () => {
    file("board.json", { items: [{ id: "item-y", status: "doing" }] })
    moved(kept, await sweep())
  })
})

for (const [name, id, item] of [
  ["숫자로 적은", 326, "326"],
  ["한글 정규형이 다른", "정리".normalize("NFC"), "정리".normalize("NFD")],
] as const)
  test(`보드에 ${name} id 의 항목이 끝날 때까지 그 항목의 질문 기록을 남긴다`, async () => {
    const handoff = "ho-20261201010101-abcd"
    const rel = `state/relay/${handoff}-q1.json`
    file(rel, { version: 1, id: `${handoff}-q1`, role: "ask", handoff, item, state: "answered", updatedAt: new Date(Date.now() - 4 * DAY).toISOString() })
    file("board.json", { items: [{ id, status: "doing" }] })
    exists(orch(rel), await sweep())
    file("board.json", { items: [{ id, status: "done" }] })
    moved([rel], await sweep())
  })

test("보드 항목 id 와 한글 정규형이 다른 미리보기와 자료도 그 항목이 끝날 때까지 남긴다", async () => {
  const [id, name] = [`정리`.normalize("NFC"), `정리`.normalize("NFD")]
  const rels = [`previews/${name}`, `data/${name}`]
  for (const rel of rels) folder(rel, 9)
  file("board.json", { items: [{ id, status: "doing" }] })
  const out = await sweep()
  for (const rel of rels) exists(orch(rel), out)
  file("board.json", { items: [{ id, status: "done" }] })
  moved(rels, await sweep())
})
