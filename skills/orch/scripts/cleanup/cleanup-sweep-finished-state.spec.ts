// 끝난 일의 상태 파일 정리(cleanup/steps/finished-state.ts)를 본다. 폴더마다 치우는 경우와 남기는 경우(진행 중, 근거를 읽지 못함)를 함께 확인한다.
// 가짜 실행 파일과 도우미는 fixtures/cleanup-sweep.ts 가 소유한다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { beforeEach, describe, test } from "node:test"
import { calls, exists, fx, gone, has, lacks, runSweep, runSweepFull } from "../../tests/fixtures/cleanup-sweep.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { allocateNumber, answerRequest, listRequests, readDelivery, readRequestStrict, registerDelivery } from "../lib/coordinator/requests.ts"

const DAY = 86_400_000
const OLD_HEAD = "a".repeat(40)
const OPEN_HEAD = "b".repeat(40)
const key = (n: number) => String(n).padStart(64, "0")

let trash: string
beforeEach(() => {
  trash = join(fx.tmp, "trash")
  mkdirSync(join(fx.repo, ".orch"), { recursive: true })
})

const statePath = (rel: string) => join(fx.repo, ".orch/state", rel)

function age(target: string, days: number): void {
  const at = new Date(Date.now() - days * DAY)
  utimesSync(target, at, at)
}

function file(rel: string, value: unknown, days = 4): string {
  const target = statePath(rel)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, typeof value === "string" ? value : JSON.stringify(value))
  age(target, days)
  return target
}

function dir(rel: string, files: Record<string, unknown> = {}, days = 4): string {
  const target = statePath(rel)
  mkdirSync(target, { recursive: true })
  for (const [name, value] of Object.entries(files)) file(join(rel, name), value, days)
  age(target, days)
  return target
}

function board(items: unknown[] | string): void {
  writeFileSync(join(fx.repo, ".orch/board.json"), typeof items === "string" ? items : JSON.stringify({ items }))
}

const sweep = () => runSweep(["--apply", "--trash", trash])

function stateDays(days: number): void {
  writeFileSync(join(fx.repo, ".orch/config.json"), JSON.stringify({ cleanup: { state_days: days } }))
}

function moved(targets: string[], out: string): void {
  for (const target of targets) {
    gone(target, out)
    exists(join(trash, "state", target.slice(join(fx.repo, ".orch/state").length + 1)), out)
  }
}

function kept(targets: string[], out: string): void {
  for (const target of targets) exists(target, out)
}

describe("커밋을 적은 표시", () => {
  // 띄우기 기록 정리가 열린 PR 목록을 읽게 한다
  function readsOpenPrs(): void {
    file("launched-workers/ctx_done.json", { dispatch: "ctx_done", branch: "finished", worktree: fx.wts })
    fx.openHeads = ["open-branch"]
    fx.prs["open-branch"] = ["OPEN", OPEN_HEAD]
  }

  test("열린 PR 의 HEAD 가 아닌 리뷰 요청 표시와 검사 대기 기록만 옮긴다", async () => {
    readsOpenPrs()
    const ended = [file(`bot-review-requests/${key(1)}`, `${OLD_HEAD}\n<!-- 재시도 -->`), file(`gate-waits/${key(1)}.json`, { head: OLD_HEAD, waited: {} })]
    const stay = [
      file(`bot-review-requests/${key(2)}`, OPEN_HEAD),
      file(`gate-waits/${key(2)}.json`, { head: OPEN_HEAD, waited: {} }),
      file(`bot-review-requests/${key(3)}`, OLD_HEAD, 2),
      file(`bot-review-requests/${key(4)}`, "깨진 기록"),
      file(`gate-waits/${key(4)}.json`, "{"),
    ]
    const out = await sweep()
    moved(ended, out)
    kept(stay, out)
  })

  test("이번 정리가 열린 PR 목록을 읽지 않았으면 새로 조회하지 않고 모두 남긴다", async () => {
    const stay = [file(`bot-review-requests/${key(1)}`, OLD_HEAD), file(`gate-waits/${key(1)}.json`, { head: OLD_HEAD, waited: {} })]
    const out = await sweep()
    kept(stay, out)
    lacks(calls(), '"state":"open"')
  })

  test("열린 PR 목록 조회가 실패하면 모두 남긴다", async () => {
    readsOpenPrs()
    fx.ghFailOn = ["--state open"]
    const stay = [file(`bot-review-requests/${key(1)}`, OLD_HEAD), file(`gate-waits/${key(1)}.json`, { head: OLD_HEAD, waited: {} })]
    kept(stay, await sweep())
  })
})

describe("요청 기록", () => {
  const at = new Date(Date.now() - 4 * DAY).toISOString()
  function request(number: number, state: string, extra: Record<string, unknown> = {}): string {
    return file(`requests/R${number}.json`, {
      id: `R${number}`,
      number,
      repo: fx.repo,
      title: `요청 ${number}`,
      body: "본문",
      state,
      reason: null,
      from: { repo: "/sender", run: "run_sender", terminal: null },
      to_run: "run_main",
      created_at: at,
      updated_at: at,
      ack_notice_at: null,
      board: { to: `req-repo-${number}`, from: null },
      history: [{ at, state, reason: null, run: null }],
      ...extra,
    })
  }

  test("끝나거나 거절된 요청만 옮기고 진행 중이거나 보낼 것이 남은 요청은 남긴다", async () => {
    board([
      { id: "req-repo-1", status: "done" },
      { id: "req-repo-6", status: "doing" },
    ])
    const ended = [request(1, "done"), request(2, "rejected"), request(3, "failed")]
    const delivery = { delivery_id: "d", delivery_state: "delivered", response_version: 2 }
    const stay = [
      request(4, "accepted"),
      request(5, "held"),
      request(6, "done"),
      request(7, "done", { updated_at: new Date().toISOString() }),
      request(8, "done", { ...delivery, pending_replies: [{ at, state: "done", reason: null, run: null }] }),
      request(9, "done", { history: [] }),
      file("requests/seq.json", { next: 10 }),
    ]
    const preview = await runSweep(["--trash", trash])
    kept([...ended, ...stay], preview)
    assert.ok(!existsSync(statePath("requests/closed.json")))
    const out = await sweep()
    moved(ended, out)
    kept(stay, out)
  })

  test("기한이 0 일이어도 오늘 끝낸 일 보고가 읽도록 하루 안에 끝난 요청은 남긴다", async () => {
    board([])
    writeFileSync(join(fx.repo, ".orch/config.json"), JSON.stringify({ cleanup: { state_days: 0 } }))
    const stay = [request(1, "done", { updated_at: new Date(Date.now() - DAY / 2).toISOString() })]
    kept(stay, await sweep())
  })

  test("기한을 하루보다 길게 두면 그 기한이 지나지 않은 요청은 남긴다", async () => {
    board([])
    stateDays(10)
    const stay = [request(1, "done")]
    kept(stay, await sweep())
  })

  test("닫은 요청 목록이 깨졌으면 요청을 옮기지 않고 이유를 내며, 뒤의 정리는 계속한다", async () => {
    board([])
    const stay = [request(1, "done"), file("requests/closed.json", "{")]
    const next = file("compact/session-1.json", {})
    const out = await sweep()
    kept(stay, out)
    has(out, `보존 기한이 지난 파일을 남긴다 ${stay[0]}: `)
    moved([next], out)
  })

  test("보드를 읽지 못하면 끝난 요청도 남긴다", async () => {
    board("{")
    const stay = [request(1, "done")]
    kept(stay, await sweep())
  })

  test("옮긴 요청도 조회되고, 늦은 답은 이미 끝난 요청으로 답하고, 번호와 전송 식별자를 다시 쓰지 않는다", async () => {
    board([])
    const target = request(1, "done", { delivery_id: "same", delivery_state: "delivered", response_version: 2 })
    file("requests/seq.json", { next: 2 })
    moved([target], await sweep())
    const done = await inProcess(() => {
      assert.equal(readRequestStrict(fx.repo, 1)?.state, "done")
      assert.equal(readDelivery(fx.repo, { repo: "/sender", run: "run_sender", id: "same" })?.number, 1)
      assert.deepEqual(listRequests(fx.repo), [])
      const late = answerRequest(fx.repo, 1, "done", null, null, at, { knowledge: { mode: "auto" } })
      assert.deepEqual(late, { ok: false, code: 3, line: "REQUEST-CLOSED R1 done" })
      const again = registerDelivery({ repo: fx.repo, title: "요청 1", body: "본문", deliveryId: "same", from: { repo: "/sender", run: "run_sender", terminal: null } }, () => "run_main")
      assert.deepEqual([again.kind, again.record.number], ["existing", 1])
      assert.equal(allocateNumber(fx.repo), 2)
      return 0
    })
    assert.equal(done.code, 0, done.stderr)
  })
})

describe("worker 와 Run 의 기록", () => {
  test("끝난 dispatch 의 재개 폴더만 옮기고, 도는 worker 와 열린 터미널과 깨진 잠금은 남긴다", async () => {
    const dead = { pid: 999_999_999, terminal: "term_closed" }
    fx.allWorkers = [
      { dispatchId: "ctx_done", dispatchStatus: "completed" },
      { dispatchId: "ctx_busy", dispatchStatus: "dispatched", workerState: "ready" },
    ]
    fx.terminals = [{ handle: "term_open", worktreePath: fx.wts }]
    const ended = [dir("resume/ctx_done", { lock: dead, "request.json": {} }), dir("resume/ctx_forgotten")]
    const stay = [
      dir("resume/ctx_busy", { lock: dead }),
      dir("resume/ctx_open", { lock: { ...dead, terminal: "term_open" } }),
      dir("resume/ctx_alive", { lock: { pid: process.pid, terminal: null } }),
      dir("resume/ctx_broken", { lock: "{" }),
      dir("resume/ctx_no_pid", { lock: { terminal: null } }),
      dir("resume/ctx_recent", { lock: dead }, 2),
    ]
    const out = await sweep()
    moved(ended, out)
    kept(stay, out)
  })

  test("방금 만들어 아직 빈 재개 폴더와 안의 파일만 새로 바뀐 재개 폴더는 남긴다", async () => {
    const stay = [dir("resume/ctx_just_made", {}, 0), dir("resume/ctx_writing", { "old.json": {} })]
    file("resume/ctx_writing/request.json", {}, 0)
    age(stay[1], 4)
    const ended = [dir("resume/ctx_old", { "old.json": {} })]
    const out = await sweep()
    kept(stay, out)
    moved(ended, out)
  })

  const RUN_DIRS = ["notice-digest", "done-seen", "unanswered", "decision-pending"]
  const runFiles = (run: string) => RUN_DIRS.map((name) => file(`${name}/${run}.json`, {}))
  function runList(rows: unknown[] | null): void {
    fx.answers.set(join(fx.bin, "orca"), (args) => {
      if (args[1] !== "run-list") return null
      return rows
        ? { code: 0, stdout: JSON.stringify({ ok: true, result: { runs: rows, nextCursor: null } }), stderr: "", timedOut: false }
        : { code: 1, stdout: "", stderr: "offline", timedOut: false }
    })
  }

  test("끝난 Run 의 파일만 옮기고 등록된 Run, 코디네이터가 살아 있는 Run, worker 가 남은 Run 은 남긴다", async () => {
    runList([
      { id: "run_dead", coordinator_handle: "term_gone" },
      { id: "run_live", coordinator_handle: "term_live" },
      { id: "run_worker", coordinator_handle: "term_gone" },
    ])
    fx.terminals = [{ handle: "term_live", worktreePath: fx.repo }]
    fx.runs = { run_dead: [], run_live: [], run_worker: [{ dispatchId: "ctx_w", dispatchStatus: "dispatched", workerState: "ready" }] }
    file("loop-runs/run_main.json", "깨진 등록")
    const ended = [...runFiles("run_dead"), ...runFiles("run_forgotten"), file("notice-digest/run_dead.network.json", [])]
    const stay = [...["run_main", "run_live", "run_worker"].flatMap(runFiles), file("notice-digest/__streaks__.json", {}), file("done-seen/run_recent.json", {}, 2)]
    const out = await sweep()
    moved(ended, out)
    kept(stay, out)
  })

  test("모든 Run 의 worker 를 읽지 못하면 도는 dispatch 가 있을 수 있어 재개 폴더와 Run 파일을 남긴다", async () => {
    fx.scope = "bound"
    runList(null)
    const stay = [dir("resume/ctx_unknown"), ...runFiles("run_dead")]
    kept(stay, await sweep())
  })

  test("루프를 등록한 적이 없으면 끝난 Run 의 파일을 옮기고, 등록 목록을 읽지 못하면 남긴다", async () => {
    runList([{ id: "run_dead", coordinator_handle: "term_gone" }])
    const files = runFiles("run_dead")
    // 폴더 자리에 파일이 있어 목록을 읽을 수 없다
    const broken = file("loop-runs", "")
    kept(files, await sweep())
    rmSync(broken)
    moved(files, await sweep())
  })

  test("Run 목록을 읽지 못하면 모두 남긴다", async () => {
    runList(null)
    const stay = runFiles("run_dead")
    kept(stay, await sweep())
  })
})

describe("맥 사이 인계 기록", () => {
  const at = new Date(Date.now() - 4 * DAY).toISOString()
  const id = (n: number) => `ho-2026120101010${n}-abcd`
  function handoff(n: number, role: string, state: string, extra: Record<string, unknown> = {}): string {
    return file(`handoffs/${id(n)}.json`, { version: 1, id: id(n), role, state, issue: "", item: `item-${n}`, messages: [], updatedAt: at, ...extra })
  }
  function ledger(value: unknown): void {
    const machine = join(fx.tmp, "machine")
    fx.env.ORCH_MACHINE_DIR = machine
    mkdirSync(join(machine, "distribute"), { recursive: true })
    writeFileSync(join(machine, "distribute/ledger.json"), JSON.stringify(value))
    file("distribute.json", { ledger: "ledger" })
  }

  test("기능까지 끝난 인계만 옮기고 진행 중인 인계와 열린 질문이 있는 인계는 남긴다", async () => {
    board([
      { id: "item-3", status: "doing" },
      { id: "item-4", status: "doing" },
      { id: "item-2", status: "done" },
    ])
    ledger({ id: "ledger", rows: [{ instance: "x", repo: fx.repo, item: "item-5", handoff: id(5), recordedAt: at }] })
    file(`relay/${id(7)}-q1.json`, { version: 1, id: `${id(7)}-q1`, role: "ask", handoff: id(7), state: "open", updatedAt: at })
    const ended = [handoff(1, "send", "done"), handoff(2, "receive", "replied"), handoff(3, "receive", "replied", { pullDoneAt: at })]
    const stay = [
      handoff(4, "receive", "replied"),
      handoff(5, "send", "done"),
      handoff(6, "send", "sent"),
      handoff(7, "receive", "replied"),
      handoff(8, "send", "done", { pullRequestedAt: at }),
      handoff(9, "send", "done", { updatedAt: new Date().toISOString() }),
      file("handoffs/seen.json", []),
      file("handoffs/noticed.json", []),
    ]
    const out = await sweep()
    moved(ended, out)
    kept(stay, out)
  })

  test("가져오기를 끝낸 보낸 인계와 질문에 모두 답한 인계는 옮긴다", async () => {
    board([])
    ledger({ id: "ledger", rows: [] })
    file(`relay/${id(2)}-q1.json`, { version: 1, id: `${id(2)}-q1`, role: "relay", handoff: id(2), state: "answered", updatedAt: new Date().toISOString() })
    const ended = [handoff(1, "send", "done", { pullRequestedAt: at, pullSettledAt: at }), handoff(2, "send", "done")]
    moved(ended, await sweep())
  })

  const ISSUE = "https://github.com/o/r/issues/7"
  function issues(closed: boolean, state = "handed-off"): void {
    file("issues.json", { baseline: {}, items: { "item-1": { item: "item-1", issue: ISSUE, state } }, closures: { "o/r#7": closed ? { closed: true } : {} } })
  }

  test("되돌아온 기능의 이슈를 아직 닫지 않았으면 보낸 기록과 받은 기록을 남기고, 닫은 뒤에 옮긴다", async () => {
    board([
      { id: "item-2", status: "done" },
      { id: "item-4", status: "done" },
    ])
    ledger({ id: "ledger", rows: [{ instance: "x", repo: fx.repo, item: "item-1", handoff: id(1), recordedAt: at, endedAt: at, endReason: "returned", issue: ISSUE }] })
    issues(false)
    const records = [
      handoff(1, "send", "done", { issue: ISSUE }),
      handoff(2, "receive", "replied", { issue: ISSUE, returned: true }),
      handoff(3, "receive", "replied", { issue: ISSUE, returned: true, pullDoneAt: at }),
      handoff(4, "receive", "replied", { issue: ISSUE }),
    ]
    kept(records, await sweep())
    issues(true)
    moved(records, await sweep())
  })

  test("다른 맥에서 이슈가 닫혀 장부의 줄이 끝났으면 같은 이슈의 인계를 모두 옮긴다", async () => {
    board([])
    ledger({ id: "ledger", rows: [{ instance: "x", repo: fx.repo, item: "item-1", handoff: id(1), recordedAt: at, endedAt: at, endReason: "issue-closed", issue: ISSUE }] })
    issues(false)
    moved([handoff(1, "send", "done", { issue: ISSUE }), handoff(2, "receive", "replied", { issue: ISSUE, returned: true })], await sweep())
  })

  test("처음 받아 되돌려 보낸 인계와 이슈 연결을 보류한 인계는 이슈가 닫히기를 기다리지 않고 옮긴다", async () => {
    board([])
    ledger({ id: "ledger", rows: [] })
    issues(false)
    moved([handoff(1, "receive", "replied", { issue: ISSUE, pullDoneAt: at })], await sweep())
    issues(false, "skipped")
    moved([handoff(2, "receive", "replied", { issue: ISSUE })], await sweep())
  })

  test("이슈 기록을 읽지 못했거나, 장부를 다른 저장소가 새로 만들었으면 남긴다", async () => {
    board([])
    ledger({ id: "ledger", rows: [] })
    file("issues.json", "{")
    const stay = [handoff(1, "send", "done")]
    kept(stay, await sweep())
    rmSync(statePath("issues.json"))
    file("distribute.json", { ledger: "old-ledger" })
    kept(stay, await sweep())
  })

  test("넘김 장부가 깨졌거나 없으면 전달한 질문 기록을 남기고, 장부에 열린 줄이 없으면 옮긴다", async () => {
    board([])
    ledger({ id: "ledger", rows: [{ instance: "x", repo: fx.repo, item: "item-1", handoff: id(1), recordedAt: at }] })
    const relay = file(`relay/${id(1)}-q1.json`, { version: 1, id: `${id(1)}-q1`, role: "relay", handoff: id(1), state: "answered", updatedAt: at })
    const saved = join(fx.tmp, "machine/distribute/ledger.json")
    writeFileSync(saved, readFileSync(saved, "utf8").slice(0, -3))
    kept([relay], await sweep())
    rmSync(saved)
    kept([relay], await sweep())
    ledger({ id: "ledger", rows: [] })
    moved([relay], await sweep())
  })

  test("받은 쪽이 물은 질문 기록은 그 항목이 끝났거나 인계를 가져갔을 때만 옮기고, 보낸 쪽이 전달한 기록은 장부의 줄이 열려 있으면 남긴다", async () => {
    board([
      { id: "item-1", status: "doing" },
      { id: "item-2", status: "done" },
      { id: "item-4", status: "doing" },
    ])
    ledger({ id: "ledger", rows: [{ instance: "x", repo: fx.repo, item: "item-5", handoff: id(5), recordedAt: at }] })
    const relay = (n: number, role: string, extra: Record<string, unknown> = {}) =>
      file(`relay/${id(n)}-q1.json`, { version: 1, id: `${id(n)}-q1`, role, handoff: id(n), state: "answered", updatedAt: at, ...extra })
    handoff(1, "receive", "replied")
    handoff(4, "receive", "replied", { pullDoneAt: at })
    const ended = [relay(2, "ask", { item: "item-2" }), relay(3, "ask", { item: "item-3" }), relay(4, "ask", { item: "item-4" })]
    const stay = [relay(1, "ask", { item: "item-1" }), relay(5, "relay")]
    const out = await sweep()
    moved(ended, out)
    kept(stay, out)
  })

  test("넘김 장부나 보드를 읽지 못하면 남긴다", async () => {
    board("{")
    ledger({ rows: [] })
    const stay = [handoff(1, "send", "done"), handoff(2, "receive", "replied")]
    kept(stay, await sweep())
  })
})

describe("기한만 보는 파일과 빈 폴더", () => {
  test("압축 표시, 실행권 묘비, 지난 보존 표시를 옮기고 쥔 실행권과 기한 안의 것은 남긴다", async () => {
    const ended = [
      file("compact/session-1.json", {}),
      dir("pr-claims/finish-1.dead-abc", { owner: "{}" }),
      dir("requests/closing/R1.dead-abc", { owner: "{}" }),
      file("relaunch-hold/ctx_old.json", {}),
    ]
    const stay = [file("compact/session-2.json", {}, 2), dir("pr-claims/finish-2", { owner: "{}" }), dir("pr-claims/queue-3.dead-abc", { owner: "{}" }, 2), file("relaunch-hold/ctx_new.json", {}, 0.5)]
    const out = await sweep()
    moved(ended, out)
    kept(stay, out)
  })

  test("기한이 0 일이어도 한 시간 안의 묘비와 하루 안의 보존 표시는 남긴다", async () => {
    writeFileSync(join(fx.repo, ".orch/config.json"), JSON.stringify({ cleanup: { state_days: 0 } }))
    const stay = [dir("pr-claims/finish-1.dead-abc", { owner: "{}" }, 0.01), file("relaunch-hold/ctx_new.json", {}, 0.5)]
    kept(stay, await sweep())
  })

  test("기한을 하루보다 길게 두면 그 기한이 지나지 않은 보존 표시와 묘비는 남긴다", async () => {
    stateDays(10)
    const stay = [file("relaunch-hold/ctx_new.json", {}), dir("pr-claims/finish-1.dead-abc", { owner: "{}" })]
    kept(stay, await sweep())
  })

  test("요청을 닫는 실행권은 오래 쥐고 있어도 옮기지 않는다", async () => {
    const stay = [dir("requests/closing/R2", { owner: "{}" })]
    kept(stay, await sweep())
  })

  test("휴지통으로 옮기지 못한 파일은 이유와 함께 남기고 나머지를 계속 옮긴다", async () => {
    mkdirSync(join(trash, "state"), { recursive: true })
    // 휴지통의 compact 폴더 자리에 파일이 있어 옮길 수 없다
    writeFileSync(join(trash, "state/compact"), "")
    const stay = [file("compact/session-1.json", {})]
    const next = [dir("pr-claims/finish-1.dead-abc", { owner: "{}" })]
    const out = await sweep()
    kept(stay, out)
    has(out, `보존 기한이 지난 파일을 남긴다 ${stay[0]}: `)
    moved(next, out)
  })

  test("오래된 빈 폴더를 지우고, 잠금과 다시 돌기 폴더와 방금 바뀐 폴더와 파일이 든 폴더는 남긴다", async () => {
    const empty = ["relaunch-hold", "queue-turn", "loop-events", "hooks"].map((name) => dir(name))
    const stay = [dir("relaunch-lock"), dir("finish-rerun"), dir("queue-join", { "1.json": {} })]
    fx.env.ORCH_OUTPUT = "short"
    const preview = (await runSweepFull(["--trash", trash])).stdout
    delete fx.env.ORCH_OUTPUT
    for (const target of empty) {
      has(preview, `WOULD-REMOVE ${target}`)
      exists(target, preview)
    }
    lacks(preview, statePath("queue-join"))
    const out = await sweep()
    for (const target of empty) gone(target, out)
    kept(stay, out)
    rmSync(join(statePath("queue-join"), "1.json"))
    const fresh = await sweep()
    exists(statePath("queue-join"), fresh)
  })

  test("집계 기록은 치우지 않는다", async () => {
    const stay = ["routing-log.jsonl", "launch-history.jsonl", "test-times.jsonl", "remote-runs.jsonl"].map((name) => file(name, "{}\n", 400))
    const out = await sweep()
    kept(stay, out)
    assert.equal(readFileSync(stay[0], "utf8"), "{}\n")
    assert.ok(!existsSync(join(trash, "state")) || !readdirSync(join(trash, "state")).some((name) => name.endsWith(".jsonl")))
  })
})
