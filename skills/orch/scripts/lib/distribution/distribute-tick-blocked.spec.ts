// 분배가 상한, 동시 예약, 장부 잠금, 넘길 수 없는 기능, 커밋하지 않은 변경 때문에 넘기지 않거나 기다리는 경우를 본다. 준비 도구는 distribute-tick-world.ts 에 있다.

import assert from "node:assert/strict"
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { claimMarker, ISSUE, KEY } from "../../../tests/helpers/claims-fixture.ts"
import {
  A,
  B,
  MIN,
  T0,
  ghState,
  handoff,
  onMac,
  reserve,
  world,
  gitA,
  tick,
  waitFile,
  waits,
  enqueue,
  items,
  setItems,
  box,
  patchGh,
  ledger,
  kinds,
} from "../../../tests/helpers/distribute-tick-world.ts"
import type { World } from "../../../tests/helpers/distribute-tick-world.ts"
import { claimBody } from "./claims.ts"
import { github, withGitHub } from "../github/port.ts"
import { closeLedgerRows, distributeTick, reserveInstance } from "./distribute.ts"
import { acquireQueueLock, releaseQueueLock } from "../queue/queue-lock.ts"
import { editLedger, endByHandoff, recordSend } from "./handoff-ledger.ts"
import { readRecords, writeRecord, type HandoffRecord } from "./handoff-records.ts"

// 그 글이 든 git 명령만 실패하는 맥 A 의 git
function failingGit(w: World, failing: string): World["a"]["git"] {
  const real = w.a.git
  const run: typeof real.run = (args, call) => (args.join(" ").includes(failing) ? { code: 128, stdout: "", stderr: "fatal: 읽지 못했다\n", timedOut: false } : real.run(args, call))
  return Object.assign(Object.create(real) as typeof real, { run, exec: run })
}

describe("기다린 기능을 다른 인스턴스로 넘긴다", () => {
  test("인스턴스가 상한에 차면 넘기지 않고 기다리다가, 넘긴 기능의 이슈가 닫히면 다음 기능을 넘긴다", async () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, max: 1 }] } }))
    setItems(w.a, [...items(w.a), { id: "feat-b", title: "둘째 기능", status: "wait" }])
    enqueue(w.a, "w1", "feat-a", 0)
    enqueue(w.a, "w2", "feat-b", 1)
    assert.match((await tick(w.a, 20)).notices[0].text, /^feat-a env-b /, "한 틱에 한 기능만, 먼저 등록한 기능부터 넘긴다")
    assert.equal(waits(w.a).length, 1)
    const full = await tick(w.a, 21)
    assert.deepEqual(kinds(full), ["DISTRIBUTE-HELD"])
    assert.match(full.notices[0].text, /^feat-b full .*env-b 1\/1/)
    assert.equal(waits(w.a)[0].distributeNote?.split(" ")[0], "full")
    assert.deepEqual((await tick(w.a, 22)).notices, [], "상한에 찬 동안 같은 이유를 다시 알리지 않는다")
    assert.equal(box(w).length, 1)

    patchGh(w, (state) => {
      state.issues[KEY].state = "closed"
    })
    const next = await tick(w.a, 30)
    assert.deepEqual(kinds(next), ["DISTRIBUTED"])
    assert.match(next.notices[0].text, /^feat-b env-b /)
    assert.equal(ledger(w.a).find((row) => row.item === "feat-a")?.endReason, "issue-closed")
    assert.equal(ledger(w.a).filter((row) => !row.endedAt).length, 1)
  })

  test("여러 저장소가 같은 인스턴스에 예약을 요청하면 장부에 상한만큼만 남긴다", async () => {
    const w = world()
    const picks = []
    for (const repo of ["repo-1", "repo-2", "repo-3", "repo-4", "repo-5", "repo-6"]) {
      const picked = await reserve(w.a, repo, "feat-a", 2)
      picks.push("instance" in picked ? picked.instance.id : picked.reason)
    }
    assert.deepEqual(picks, ["env-b", "env-b", "full", "full", "full", "full"])
    assert.equal(ledger(w.a).length, 2)
  })

  test("다른 저장소가 넘긴 기능의 장부 줄은 이 저장소의 인계 기록에 없어도 끝내지 않는다", async () => {
    const w = world()
    mkdirSync(join(w.a.machine, "distribute"), { recursive: true })
    const at = new Date(T0 - 60 * MIN).toISOString()
    writeFileSync(
      join(w.a.machine, "distribute", "ledger.json"),
      JSON.stringify({
        id: "g1",
        rows: [
          { instance: B.id, repo: w.b.repo, item: "other-a", handoff: "ho-other", recordedAt: at },
          { instance: B.id, repo: w.b.repo, item: "other-b", recordedAt: at },
        ],
      }),
    )
    await tick(w.a, 15)
    assert.deepEqual(
      ledger(w.a).map((row) => [row.item, row.endedAt ?? null]),
      [
        ["other-a", null],
        ["other-b", null],
      ],
    )
  })

  test("이 저장소의 장부 줄은 인계 기록이 없거나 보낸 뒤 되돌아왔을 때 끝내고, 인계가 없는 오래된 예약은 지운다", async () => {
    const w = world()
    const sent = await handoff(w.a, "feat-a", "--on", B.environment, "--summary", "넘긴다.")
    assert.equal(sent.status, 0, sent.stdout + sent.stderr)
    const [base] = readRecords(w.a.repo)
    const at = (minutes: number) => new Date(T0 + minutes * MIN).toISOString()
    // 줄마다 이슈를 따로 둔다. 줄은 0 분에 적었다
    type Back = { returned?: boolean; issue?: number; minutes?: number; role?: "send" }
    const cases: Array<[string, { record: boolean; back?: Back }, string | null]> = [
      ["기록이 사라진 인계", { record: false }, "record-gone"],
      ["아직 돌아오지 않은 인계", { record: true }, null],
      ["되돌아온 인계", { record: true, back: {} }, "returned"],
      ["넘기기 전에 되돌아왔던 인계", { record: true, back: { minutes: -5 } }, null],
      ["다른 이슈가 되돌아온 인계", { record: true, back: { issue: 9000 } }, null],
      ["넘겨받기만 한 이슈의 인계", { record: true, back: { returned: undefined } }, null],
      ["다시 넘긴 기록만 있는 인계", { record: true, back: { role: "send" } }, null],
    ]
    const id = (kind: string, n: number) => `ho-20260101000000-${kind}${n}`
    const url = (n: number) => ISSUE.replace(/7$/, String(n))
    const reserved: Array<[string, Partial<HandoffRecord> | null, number, boolean]> = [
      ["보내는 중인 인계가 있는 예약", { state: "recorded" }, 0, true],
      ["앞 인계가 끝난 예약", { state: "done" }, 0, false],
      ["받은 기록만 있는 예약", { role: "receive" }, 0, false],
      ["10분이 되지 않은 예약", null, 0.01, true],
      ["10분이 된 예약", null, 0, false],
    ]
    await onMac(w.a, () => {
      cases.forEach(([name, { record, back }], n) => {
        const row = { ...base, item: name, issue: url(500 + n), auto: undefined }
        if (record) writeRecord(w.a.repo, { ...row, id: id("s", n), recordedAt: at(0) })
        if (back) writeRecord(w.a.repo, { ...row, id: id("r", n), role: "receive", returned: true, ...back, issue: url(back.issue ?? 500 + n), recordedAt: at(back.minutes ?? 5) })
      })
      reserved.forEach(([name, record], n) => record && writeRecord(w.a.repo, { ...base, item: name, issue: url(600 + n), id: id("v", n), ...record }))
      editLedger((ledger) => {
        ledger.rows = [
          ...cases.map(([name], n) => ({ instance: B.id, repo: w.a.repo, item: name, handoff: id("s", n), recordedAt: at(0) })),
          ...reserved.map(([name, , minutes]) => ({ instance: B.id, repo: w.a.repo, item: name, recordedAt: at(minutes) })),
        ]
      })
      closeLedgerRows(T0 + 10 * MIN, w.a.repo)
    })
    const after = new Map(ledger(w.a).map((row) => [row.item, row]))
    for (const [name, , reason] of cases) assert.equal(after.get(name)?.endReason ?? null, reason, name)
    for (const [name, , , kept] of reserved) assert.equal(after.has(name), kept, name)
  })

  test("이슈가 닫혀도 인계 번호가 없는 예약은 끝내지 않고, 맥 전체에서 1분에 한 번만 이슈를 조회한다", async () => {
    const w = world()
    patchGh(w, (state) => {
      state.issues[KEY].state = "closed"
    })
    const at = new Date(T0).toISOString()
    const row = { instance: B.id, repo: join(w.root, "gone"), recordedAt: at }
    await onMac(w.a, () =>
      editLedger((ledger) => {
        ledger.rows = [
          { ...row, item: "예약", issue: ISSUE },
          { ...row, item: "이슈를 모르는 인계", handoff: "ho-x" },
          { ...row, item: "이슈 주소가 아닌 인계", handoff: "ho-z", issue: "업무 7" },
          { ...row, item: "열린 이슈", handoff: "ho-y", issue: ISSUE.replace(/7$/, "404") },
        ]
      }),
    )
    const asked: number[] = []
    for (const seconds of [0, 59, 60, 61]) {
      const before = ghState(w).calls.length
      await onMac(w.a, () => closeLedgerRows(T0 + seconds * 1000, w.a.repo))
      asked.push(ghState(w).calls.length - before)
    }
    assert.deepEqual(asked, [1, 0, 1, 0])
    assert.deepEqual(
      ledger(w.a).map((r) => [r.item, r.endedAt]),
      [
        ["예약", undefined],
        ["이슈를 모르는 인계", undefined],
        ["이슈 주소가 아닌 인계", undefined],
        ["열린 이슈", undefined],
      ],
    )
  })

  test("오래된 예약을 지우기 전 이슈를 조회하는 사이 그 예약을 이어 쓰거나 인계가 채워지면 지우지 않고, 지울 때도 그 예약만 지운다", async () => {
    const w = world()
    const at = new Date(T0 - 20 * MIN).toISOString()
    const row = { instance: B.id, recordedAt: at }
    const sent = await handoff(w.a, "feat-a", "--on", B.environment, "--summary", "넘긴다.")
    assert.equal(sent.status, 0, sent.stdout + sent.stderr)
    await onMac(w.a, () => {
      editLedger((ledger) => {
        ledger.rows = [
          { ...row, repo: "/other", item: "stale" },
          { ...row, repo: w.a.repo, item: "feat-a" },
          { ...row, repo: w.a.repo, item: "stale" },
          { ...row, repo: w.a.repo, item: "renewed" },
          { ...row, repo: w.a.repo, item: "filled" },
          { ...row, repo: "/other", item: "asked", issue: ISSUE, handoff: "ho-x" },
          { ...row, repo: w.b.repo, item: "asked", issue: ISSUE, handoff: "ho-y" },
        ]
      })
      const folders: Array<string | undefined> = []
      const port = github()
      const issues = Object.assign(Object.create(port.issues) as typeof port.issues, {
        view: (...args: Parameters<typeof port.issues.view>) => {
          folders.push(args[2]?.cwd)
          reserveInstance([{ id: B.id, max: 9 }], w.a.repo, "renewed", T0)
          recordSend({ instance: B.id, repo: w.a.repo, item: "filled", issue: ISSUE, handoff: "ho-z" })
          return port.issues.view(...args)
        },
      })
      withGitHub(Object.assign(Object.create(port) as typeof port, { issues }), () => closeLedgerRows(T0, w.a.repo))
      assert.deepEqual(folders, [w.a.repo, w.b.repo], "없어진 저장소의 이슈는 이 저장소에서 조회한다")
    })
    assert.deepEqual(
      ledger(w.a).map((r) => [r.repo === w.a.repo ? "이 저장소" : "다른 저장소", r.item, r.recordedAt]),
      [
        ["다른 저장소", "stale", at],
        ["이 저장소", "feat-a", at],
        ["이 저장소", "renewed", new Date(T0).toISOString()],
        ["이 저장소", "filled", at],
        ["다른 저장소", "asked", at],
        ["다른 저장소", "asked", at],
      ],
    )
  })

  test("없어진 저장소가 넘긴 기능의 장부 줄은 이슈가 닫혔을 때만 끝내고, 열려 있거나 읽지 못하면 남긴다", async () => {
    const w = world()
    mkdirSync(join(w.a.machine, "distribute"), { recursive: true })
    const at = new Date(T0 - 60 * MIN).toISOString()
    const gone = join(w.root, "gone")
    writeFileSync(
      join(w.a.machine, "distribute", "ledger.json"),
      JSON.stringify({
        id: "g1",
        rows: [
          { instance: B.id, repo: gone, item: "gone-a", issue: ISSUE, handoff: "ho-gone-a", recordedAt: at },
          { instance: B.id, repo: gone, item: "gone-b", issue: ISSUE.replace(/7$/, "404"), handoff: "ho-gone-b", recordedAt: at },
        ],
      }),
    )
    const ends = () => ledger(w.a).map((row) => [row.item, row.endReason ?? null])
    await tick(w.a, 15)
    assert.deepEqual(ends(), [
      ["gone-a", null],
      ["gone-b", null],
    ])
    patchGh(w, (state) => {
      state.issues[KEY].state = "closed"
    })
    await tick(w.a, 30)
    assert.deepEqual(ends(), [
      ["gone-a", "issue-closed"],
      ["gone-b", null],
    ])
  })

  test("죽은 프로세스가 오래전에 남긴 장부 잠금은 회수하고 예약한다", async () => {
    const w = world()
    const dir = join(String(w.a.env.ORCH_MACHINE_DIR), "distribute")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "lock"), JSON.stringify({ pid: 999_999, identity: "gone", token: "t" }))
    const old = (Date.now() - 60_000) / 1000
    utimesSync(join(dir, "lock"), old, old)
    const picked = await reserve(w.a, "repo-1", "feat-a", 2)
    assert.deepEqual(picked, { instance: { id: B.id, max: 2 } })
    assert.equal(ledger(w.a).length, 1)
  })

  const refusals: Array<[string, (w: World) => void | Promise<void>, RegExp]> = [
    ["이 맥에서 일하는 worker 가 있는 기능", (w) => setItems(w.a, [{ ...items(w.a)[0], workers: [{ worktree: join(w.root, "none"), role: "impl", status: "working" }] }]), /^feat-a working /],
    [
      "push 하지 않은 로컬 브랜치가 있는 기능",
      (w) => {
        gitA(w, w.a.repo, "branch", "feat/local")
        setItems(w.a, [{ ...items(w.a)[0], branch: "feat/local" }])
      },
      /^feat-a unpushed GitHub 에 feat\/local 브랜치가 없다/,
    ],
    [
      "다른 인스턴스가 이슈를 맡은 기능",
      (w) =>
        patchGh(w, (state) => {
          state.issues[KEY].comments = [{ id: 1, ...claimMarker("jon890", B) }] as never
        }),
      /^feat-a not-ours /,
    ],
    [
      "이 맥이 넘기는 중인 이슈의 기능",
      (w) =>
        patchGh(w, (state) => {
          state.issues[KEY].comments.push({ id: 2, login: "jon890", body: claimBody({ kind: "handoff", mac: A.id, name: A.name, to: B.id, toName: B.name, handoff: "ho-x" }, "jon890") } as never)
        }),
      /^feat-a not-ours /,
    ],
    [
      "같은 이슈를 다른 이름의 항목으로 넘긴 기능",
      async (w) => {
        const sent = await handoff(w.a, "feat-a", "--on", B.environment, "--summary", "넘긴다.")
        assert.equal(sent.status, 0, sent.stdout + sent.stderr)
        await onMac(w.a, () => writeRecord(w.a.repo, { ...readRecords(w.a.repo)[0], item: "old-name" }))
        patchGh(w, (state) => void state.issues[KEY].comments.pop())
        setItems(w.a, [{ id: "feat-a", title: "두 맥 인계", status: "wait", issue: ISSUE }])
        writeFileSync(w.box, JSON.stringify({ next: 9, messages: [] }))
        // 직접 보낸 인계가 그 항목의 대기를 지웠다
        enqueue(w.a, "w1", "feat-a")
      },
      /^feat-a handoff /,
    ],
    [
      "이어 띄우는 요청",
      (w) => {
        writeFileSync(waitFile(w.a), JSON.stringify(waits(w.a).map((row) => ({ ...row, command: "resume", resumeDispatch: "ctx_1" }))))
      },
      /^feat-a not-new /,
    ],
    [
      "보드 항목을 찾지 못한 띄우기",
      (w) => {
        writeFileSync(waitFile(w.a), JSON.stringify(waits(w.a).map(({ item: _item, ...row }) => row)))
      },
      /^w1 no-item /,
    ],
    [
      "인계 준비 표시가 있는 기능",
      async (w) => {
        const prepared = await handoff(w.a, "feat-a", "--on", B.environment, "--prepare")
        assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr)
      },
      /^feat-a handoff /,
    ],
    ["보드에서 없어진 항목의 띄우기", (w) => setItems(w.a, []), /^feat-a no-item /],
    [
      "대기열 단계가 지시서를 잃었다고 알렸지만 다른 이유로 막힌 기능",
      (w) => writeFileSync(waitFile(w.a), JSON.stringify(waits(w.a).map((row) => ({ ...row, cloudSpecLost: true, args: ["--terminal", "t"] })))),
      /^feat-a not-new /,
    ],
    ["기능 폴더가 다른 저장소에 있는 기능", (w) => setItems(w.a, [{ ...items(w.a)[0], "feature-repo": w.b.repo }]), /^feat-a other-repo /],
  ]
  for (const [name, arrange, expected] of refusals) {
    test(`넘길 수 없는 기능은 넘기지 않고 이유를 한 번 알린다: ${name}`, async () => {
      const w = world()
      enqueue(w.a, "w1", "feat-a")
      await arrange(w)
      const held = await tick(w.a, 15)
      assert.deepEqual(kinds(held), ["DISTRIBUTE-HELD"])
      assert.match(held.notices[0].text, expected)
      assert.equal(box(w).length, 0)
      assert.equal(waits(w.a).length, 1)
      assert.deepEqual((await tick(w.a, 16)).notices, [])
    })
  }

  test("GitHub 의 브랜치를 확인하지 못하면 push 하지 않았다고 하지 않고 확인하지 못했다고 알린다", async () => {
    const w = world()
    setItems(w.a, [{ ...items(w.a)[0], branch: "feat/a" }])
    enqueue(w.a, "w1", "feat-a")
    const done = await tick({ ...w.a, git: failingGit(w, "ls-remote") }, 15)
    assert.match(done.notices[0].text, /^feat-a remote /)
    assert.equal(box(w).length, 0)
  })

  test("넘기지 못한 이유는 그 기능의 대기 항목에만 적는다", async () => {
    const w = world()
    setItems(w.a, [...items(w.a), { id: "feat-b", title: "둘째 기능", status: "wait" }])
    enqueue(w.a, "w1", "feat-a", 0, { args: ["--terminal", "t"] })
    enqueue(w.a, "w2", "feat-b", 12)
    await tick(w.a, 15)
    assert.deepEqual(
      waits(w.a).map((row) => [row.id, row.distributeNote?.split(" ")[0]]),
      [
        ["w1", "not-new"],
        ["w2", undefined],
      ],
    )
  })

  test("대기 목록을 다시 시도하는 단계가 잠금을 쥔 틱에는 넘기지 않고, 풀리면 넘긴다", async () => {
    const w = world()
    enqueue(w.a, "w1", "feat-a")
    const lock = join(w.a.repo, ".orch", "queue", "launch-wait-replay.lock")
    const token = await onMac(w.a, () => acquireQueueLock(lock))
    assert.ok(token)
    assert.deepEqual([(await tick(w.a, 15)).notices, box(w).length], [[], 0], "두 단계가 같은 기능을 함께 시작하지 않는다")
    await onMac(w.a, () => releaseQueueLock(lock, token))
    assert.deepEqual(kinds(await tick(w.a, 16)), ["DISTRIBUTED"])
  })

  test("넘기는 도중 GitHub 조회가 실패하면 예약을 지우고 대기 항목을 두며, 인계 기록이 남은 뒤면 예약을 두고 대기 항목을 지운다", async () => {
    // 이슈 댓글을 몇 번째로 읽을 때 실패하는가: 자격 확인, 이슈 준비, 보내기 전 맡음 확인, 넘김 댓글 전 확인
    const seen = []
    for (const nth of [1, 2, 3, 4]) {
      const w = world()
      enqueue(w.a, "w1", "feat-a")
      let calls = 0
      const notices = await onMac(w.a, () => {
        const port = github()
        const issues = Object.assign(Object.create(port.issues) as typeof port.issues, {
          comments: (...args: Parameters<typeof port.issues.comments>) =>
            ++calls === nth ? { ok: false, failure: { kind: "timeout", command: "gh api comments", stdout: "", stderr: "" } } : port.issues.comments(...args),
        })
        return withGitHub(Object.assign(Object.create(port) as typeof port, { issues }), () => distributeTick(w.a.repo, "run_main", { now: () => T0 + 15 * MIN }))
      })
      seen.push([notices.map((n) => n.kind).join(), box(w).length, ledger(w.a).length, waits(w.a).length])
    }
    assert.deepEqual(seen, [
      ["DISTRIBUTE-HELD", 0, 0, 1],
      ["DISTRIBUTE-HELD", 0, 0, 1],
      ["DISTRIBUTE-HELD", 0, 0, 1],
      ["DISTRIBUTED", 0, 1, 0],
    ])
  })

  test("비공개 낱말 목록이 없는 사람 없는 인스턴스는 보내지 않고, 예약을 지우고 대기 항목을 둔다", async () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ machine: { unattended: true }, distribute: { instances: [{ id: B.id }] } }))
    writeFileSync(w.a.env.ORCH_PRIVATE_WORDS!, "")
    enqueue(w.a, "w1", "feat-a")
    const held = await tick(w.a, 15)
    assert.deepEqual(kinds(held), ["DISTRIBUTE-HELD"])
    assert.match(held.notices[0].text, /^feat-a handoff .*비공개 낱말 목록이 없어/)
    assert.deepEqual([box(w).length, ledger(w.a), waits(w.a).length], [0, [], 1])
  })

  test("남은 예약은 같은 인스턴스로 시각만 새로 적어 이어 쓰고, 고를 수 없게 된 인스턴스의 예약은 지우고 다시 고른다. 넘긴 기능은 다시 예약하지 않는다", async () => {
    const w = world()
    const at = new Date(T0 - 5 * MIN).toISOString()
    const now = new Date(T0).toISOString()
    const pick = async (rows: Array<Record<string, unknown>>) => {
      await onMac(w.a, () => editLedger((book) => (book.rows = rows.map((row) => ({ instance: B.id, repo: "repo-1", item: "feat-a", recordedAt: at, ...row })))))
      const picked = await onMac(w.a, () =>
        reserveInstance(
          [
            { id: "env-c", max: 1 },
            { id: B.id, max: 1 },
          ],
          "repo-1",
          "feat-a",
          T0,
        ),
      )
      return ["instance" in picked ? picked.instance.id : picked.reason, ledger(w.a).map((row) => [row.instance, row.recordedAt])]
    }
    assert.deepEqual(await pick([{}]), [B.id, [[B.id, now]]], "앞 순서의 인스턴스가 비어 있어도 이어 쓴다")
    assert.deepEqual(await pick([{ instance: "env-old" }]), ["env-c", [["env-c", now]]])
    assert.deepEqual(await pick([{ handoff: "ho-x" }]), ["handoff", [[B.id, at]]])
  })

  // 이 맥에 커밋하지 않은 변경이 든 워크트리(폴더 wt-a, 브랜치 feat/a)가 있다. 기능과 이어진 것만 넘기지 않는 이유가 된다
  const linked: Array<[string, (w: World, dir: string) => { item?: Record<string, unknown>; wait?: Record<string, unknown> }, boolean]> = [
    ["대기 항목이 적은 경로의", (_w, worktree) => ({ wait: { worktree } }), true],
    ["대기 항목이 적은 폴더 이름의", () => ({ wait: { worktree: "wt-a" } }), true],
    [
      "이 저장소의 워크트리 목록에 없는 경로의",
      (w) => {
        const clone = join(w.root, "clone")
        gitA(w, w.a.repo, "init", "-q", clone)
        writeFileSync(join(clone, "dirty.txt"), "x")
        return { wait: { worktree: clone } }
      },
      true,
    ],
    ["보드 항목의 브랜치인", (w) => (gitA(w, w.a.repo, "push", "-q", "origin", "feat/a"), { item: { branch: "feat/a" } }), true],
    ["끝난 worker 의 폴더인", () => ({ item: { workers: [{ worktree: "/elsewhere/wt-a", role: "impl", status: "done" }] } }), true],
    ["끝난 worker 의 브랜치인", () => ({ item: { workers: [{ worktree: "wt-gone", branch: "feat/a", role: "impl", status: "done" }] } }), true],
    ["이 기능과 관계없는", () => ({ item: { workers: [{ worktree: "wt-gone", role: "impl", status: "done" }] } }), false],
    ["폴더를 이미 지운", (_w, dir) => (rmSync(dir, { recursive: true }), { wait: { worktree: "wt-a" } }), false],
  ]
  for (const [name, arrange, held] of linked)
    test(`커밋하지 않은 변경이 ${name} 워크트리에 있으면 ${held ? "넘기지 않는다" : "그대로 넘긴다"}`, async () => {
      const w = world()
      const worktree = join(w.root, "wt-a")
      gitA(w, w.a.repo, "worktree", "add", "-q", "-b", "feat/a", worktree)
      writeFileSync(join(worktree, "dirty.txt"), "x")
      const { item, wait } = arrange(w, worktree)
      setItems(w.a, [{ ...items(w.a)[0], ...item }])
      enqueue(w.a, "w1", "feat-a", 0, wait)
      assert.match((await tick(w.a, 15)).notices[0].text, held ? /^feat-a dirty / : /^feat-a env-b /)
    })

  for (const [name, item, failing, held] of [
    ["워크트리 목록을 읽지 못하면 폴더를 아는 기능은", { workers: [{ worktree: "wt-a", role: "impl", status: "done" }] }, "worktree list", true],
    ["워크트리 목록을 읽지 못하면 브랜치를 아는 기능은", { branch: "feat/a" }, "worktree list", true],
    ["워크트리 목록을 읽지 못해도 쓴 워크트리가 없는 기능은", {}, "worktree list", false],
    ["워크트리의 변경을 읽지 못하면", { branch: "feat/a" }, "status", true],
  ] as const)
    test(`${name} ${held ? "넘기지 않는다" : "넘긴다"}`, async () => {
      const w = world()
      gitA(w, w.a.repo, "worktree", "add", "-q", "-b", "feat/a", join(w.root, "wt-a"))
      gitA(w, w.a.repo, "push", "-q", "origin", "feat/a")
      setItems(w.a, [{ ...items(w.a)[0], ...item }])
      enqueue(w.a, "w1", "feat-a")
      assert.match((await tick({ ...w.a, git: failingGit(w, failing) }, 15)).notices[0].text, held ? /^feat-a dirty / : /^feat-a env-b /)
    })

  test("맡은 쪽이 없는 이슈는 이 맥이 맡아 넘기고, 다른 이슈를 받았거나 같은 이슈를 넘긴 적이 있는 것은 막는 이유가 아니다", async () => {
    const w = world()
    const sent = await handoff(w.a, "feat-a", "--on", B.environment, "--summary", "넘긴다.")
    assert.equal(sent.status, 0, sent.stdout + sent.stderr)
    const [base] = readRecords(w.a.repo)
    await onMac(w.a, () => {
      writeRecord(w.a.repo, { ...base, state: "done", recordedAt: new Date(T0 - 60 * MIN).toISOString() })
      writeRecord(w.a.repo, { ...base, id: "ho-20260101000000-othr", role: "receive", state: "replied", item: "other", issue: `${ISSUE}7` })
      endByHandoff(base.id, "issue-closed")
    })
    setItems(w.a, [{ id: "feat-a", title: "두 맥 인계", status: "wait", issue: ISSUE }])
    patchGh(w, (state) => {
      state.issues[KEY].comments = []
    })
    enqueue(w.a, "w1", "feat-a")
    const done = await tick(w.a, 15)
    assert.deepEqual(kinds(done), ["DISTRIBUTED"], JSON.stringify(done.notices))
    assert.match(ghState(w).issues[KEY].comments[0].body, new RegExp(A.id))
  })

  test("끝난 worker 가 다른 브랜치의 워크트리에 커밋하지 않은 변경을 남겼으면 넘기지 않는다. 보드는 워크트리를 폴더 이름으로만 적는다", async () => {
    const w = world()
    const worktree = join(w.root, "wt-old")
    gitA(w, w.a.repo, "worktree", "add", "-q", "-b", "feat/old", worktree)
    writeFileSync(join(worktree, "dirty.txt"), "x")
    setItems(w.a, [{ ...items(w.a)[0], workers: [{ worktree: "wt-old", branch: "feat/old", role: "impl", status: "done" }] }])
    enqueue(w.a, "w1", "feat-a")
    const held = await tick(w.a, 15)
    assert.deepEqual(kinds(held), ["DISTRIBUTE-HELD"])
    assert.match(held.notices[0].text, /^feat-a dirty /)
    assert.equal(box(w).length, 0)
  })
})
