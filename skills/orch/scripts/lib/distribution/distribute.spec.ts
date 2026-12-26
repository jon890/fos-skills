// 분배 틱(lib/distribution/distribute.ts)이 잠금을 기다리거나 조회하는 사이 기록이 바뀐 때, 모르는 오류가 난 때, 넘기지 않는 조건의 경계를 본다.
// 준비 도구는 distribute-tick-world.ts 에 있다. 넘기고 받는 흐름과 설정, 회신 대기는 distribute-tick*.spec.ts 가 본다.

import assert from "node:assert/strict"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"
import { ISSUE } from "../../../tests/helpers/claims-data.ts"
import { B, box, enqueue, ghState, handoff, items, kinds, ledger, MIN, onMac, patchGh, reserve, setItems, T0, tick, waits, world } from "../../../tests/helpers/distribute-tick-world.ts"
import type { Mac, World } from "../../../tests/helpers/distribute-tick-world.ts"
import { github, withGitHub, type GitHubPort } from "../github/port.ts"
import { closeLedgerRows, distributeTick, rebuildLedger } from "./distribute.ts"
import { editLedger } from "./handoff-ledger.ts"
import { formatReturnFailed, handoffDir, readRecords, removeRecord, writeRecord, type HandoffRecord } from "./handoff-records.ts"

const ok = (done: { status: number | null; stdout: string; stderr: string }) => assert.equal(done.status, 0, done.stdout + done.stderr)
const minuteOf = (at: string | undefined) => (Date.parse(at!) - T0) / MIN

// 저장소 인계 잠금을 처음 잡은 바로 뒤에 work 를 한 번 부른다. 잠금을 기다리는 사이 다른 실행이 기록을 바꾼 것과 같다
function whileWaiting(mac: Mac, work: () => void): Mac {
  let left = 1
  const lock: Mac["lock"] = (file, fn, stop) =>
    mac.lock(
      file,
      () => {
        if (file.endsWith(join("handoffs", ".lock")) && left-- > 0) work()
        return fn()
      },
      stop,
    )
  return { ...mac, lock }
}

// git 명령마다 answer 를 먼저 부른다. 답을 돌려주면 그 답을 쓰고, 아니면 원래 가짜가 답한다
type Git = World["a"]["git"]

function gitWith(w: World, answer: (args: string[]) => ReturnType<Git["run"]> | void): Git {
  const run: Git["run"] = (args, call) => answer(args) ?? w.a.git.run(args, call)
  return Object.assign(Object.create(w.a.git) as Git, { run, exec: run })
}

// 루프가 넘겼고 다시 보낼 때(30분)가 된 인계
async function resendDue(): Promise<{ w: World; record: HandoffRecord; at: number }> {
  const w = world()
  enqueue(w.a, "w1", "feat-a")
  assert.deepEqual(kinds(await tick(w.a, 10)), ["DISTRIBUTED"])
  const [record] = readRecords(w.a.repo)
  return { w, record, at: minuteOf(record.recordedAt) + 30 }
}

describe("기다리거나 조회하는 사이 바뀐 기록", () => {
  test("다시 보내려고 잠금을 기다리는 사이 회신을 받았거나 기록이 없어졌으면 같은 기능을 다시 보내지 않는다", async () => {
    for (const change of [(repo: string, record: HandoffRecord) => writeRecord(repo, { ...record, state: "done" }), (repo: string, record: HandoffRecord) => removeRecord(repo, record.id)]) {
      const { w, record, at } = await resendDue()
      const mac = whileWaiting(w.a, () => change(w.a.repo, record))
      const notices = await onMac(mac, () => distributeTick(w.a.repo, "run_main", { now: () => T0 + at * MIN }))
      assert.deepEqual(notices, [])
      assert.equal(box(w).length, 1, "처음 보낸 메시지 하나뿐이다")
    }
  })

  test("다른 저장소의 루프가 같은 1분에 먼저 이슈를 조회했으면 다시 조회하지 않는다", async () => {
    const w = world()
    await onMac(w.a, () =>
      editLedger((book) => {
        book.checkedAt = new Date(T0 - MIN).toISOString()
        book.rows = [{ instance: B.id, repo: "/other", item: "feat-z", issue: ISSUE, handoff: "ho-z", recordedAt: new Date(T0).toISOString() }]
      }),
    )
    // 장부를 읽고 조회할 차례라고 본 뒤, 자리를 잡기 전에 부르는 git 에 다른 루프를 끼워 넣는다
    let others = 0
    const git = gitWith(w, () => {
      if (others++ === 0) editLedger((book) => void (book.checkedAt = new Date(T0).toISOString()))
    })
    const before = ghState(w).calls.length
    await onMac({ ...w.a, git }, () => closeLedgerRows(T0 + 1000, w.a.repo))
    assert.ok(others > 0)
    assert.equal(ghState(w).calls.length, before)
  })

  test("넘김 장부를 다른 저장소가 먼저 새로 만들었어도 회신까지 끝난 보낸 기록으로 줄을 다시 만든다", async () => {
    const w = world()
    writeFileSync(join(w.a.repo, ".orch", "config.json"), "{}")
    ok(await handoff(w.a, "feat-a", "--on", B.environment, "--summary", "사람이 직접 넘긴다."))
    await tick(w.a, 1)
    const [record] = readRecords(w.a.repo)
    await onMac(w.a, () => writeRecord(w.a.repo, { ...record, state: "done" }))
    await tick(w.a, 2)
    rmSync(join(w.a.machine, "distribute"), { recursive: true })
    await reserve(w.a, "/other", "feat-z", 2)
    await tick(w.a, 3)
    assert.deepEqual(
      ledger(w.a).map((row) => [row.item, row.handoff]),
      [
        ["feat-z", undefined],
        ["feat-a", record.id],
      ],
      "빠지면 상한보다 많이 넘긴다",
    )
  })
})

test("인계 기록을 읽지 못하면 넘겨 둔 기능을 기록이 없어졌다고 끝내거나 예약을 지우지 않는다", async () => {
  const w = world()
  enqueue(w.a, "w1", "feat-a")
  await tick(w.a, 10)
  await reserve(w.a, w.a.repo, "feat-b", 2)
  const before = ledger(w.a)
  // 쓰다 끊긴 기록 파일
  await onMac(w.a, () => {
    const [record] = readRecords(w.a.repo)
    handoffDir(w.a.repo).write((dir) => writeFileSync(join(dir, `${record.id}.json`), "{"))
  })
  assert.equal(await onMac(w.a, () => closeLedgerRows(T0 + 24 * 60 * MIN, w.a.repo)), 0)
  assert.deepEqual(ledger(w.a), before, "끝내면 상한보다 많이 넘긴다")
  assert.equal(before.length, 2)
})

test("처음 적은 시각이 없는 옛 기록으로도 장부의 줄을 다시 만들고, 마지막에 고친 시각을 넘긴 시각으로 적는다", async () => {
  const w = world()
  ok(await handoff(w.a, "feat-a", "--on", B.environment, "--summary", "사람이 직접 넘긴다."))
  await onMac(w.a, () => {
    const [{ recordedAt: _, ...old }] = readRecords(w.a.repo)
    handoffDir(w.a.repo).write((dir) => writeFileSync(join(dir, `${old.id}.json`), JSON.stringify({ ...old, updatedAt: "2026-12-01T00:00:00.000Z" })))
    rmSync(join(w.a.machine, "distribute"), { recursive: true })
    rebuildLedger(w.a.repo)
  })
  assert.deepEqual(
    ledger(w.a).map((row) => [row.item, row.recordedAt]),
    [["feat-a", "2026-12-01T00:00:00.000Z"]],
  )
})

describe("넘기지 않는 조건", () => {
  test("같은 이슈의 인계가 다른 항목 이름으로 진행 중이면 넘기지 않는다", async () => {
    const w = world()
    ok(await handoff(w.a, "feat-a", "--on", B.environment, "--summary", "사람이 직접 넘긴다."))
    const [record] = readRecords(w.a.repo)
    // 항목 이름을 바꾼 뒤에도 앞 이름으로 보낸 인계가 회신을 기다린다
    setItems(w.a, [{ ...items(w.a)[0], id: "feat-new", handoff: undefined }])
    enqueue(w.a, "w1", "feat-new")
    const held = await tick(w.a, 15)
    assert.deepEqual(kinds(held), ["DISTRIBUTE-HELD"])
    assert.equal(held.notices[0].text, `feat-new handoff 인계 ${record.id} 가 끝나지 않았다`)
    assert.deepEqual([box(w).length, waits(w.a).length], [1, 1])
  })

  test("git 이 무시 여부를 답하지 못해도 지시서가 orch 폴더의 파일을 가리키면 넘기지 않는다", async () => {
    const w = world()
    const git = gitWith(w, (args) => (args.includes("check-ignore") ? { code: 128, stdout: "", stderr: "fatal\n", timedOut: false } : undefined))
    mkdirSync(join(w.a.repo, ".orch", "data"), { recursive: true })
    writeFileSync(join(w.a.repo, ".orch", "data", "plan.md"), "계획\n")
    writeFileSync(join(w.a.repo, "w1.md"), "# 일\n\n근거는 .orch/data/plan.md 에 있다.\n")
    enqueue(w.a, "w1", "feat-a")
    assert.match((await tick({ ...w.a, git }, 10)).notices[0].text, /^feat-a local-file .*\(\.orch\/data\/plan\.md\)/)
  })

  // 임시 홈은 임시 폴더 아래에 있다. 홈 폴더 자신은 임시 폴더 아래 폴더로도 막지 않는다
  test("지시서가 임시 폴더나 홈 폴더 자신만 가리키면 넘기고, 그 아래에 있는 파일과 폴더를 가리키면 넘기지 않는다", async () => {
    for (const [ref, want] of [
      [() => "/tmp", "DISTRIBUTED"],
      [() => "/tmp/", "DISTRIBUTED"],
      [() => tmpdir(), "DISTRIBUTED"],
      [(home: string) => home, "DISTRIBUTED"],
      [(home: string) => join(home, "notes.md"), "DISTRIBUTE-HELD"],
      [() => "~/notes.md", "DISTRIBUTE-HELD"],
      [() => "~/work", "DISTRIBUTE-HELD"],
      [(_: string, root: string) => join(root, "notes.md"), "DISTRIBUTE-HELD"],
      [(_: string, root: string) => join(root, "work"), "DISTRIBUTE-HELD"],
    ] as Array<[(home: string, root: string) => string, string]>) {
      const w = world()
      const home = join(w.root, "home")
      for (const dir of [w.root, home]) {
        mkdirSync(join(dir, "work"), { recursive: true })
        writeFileSync(join(dir, "notes.md"), "근거\n")
      }
      const path = ref(home, w.root)
      writeFileSync(join(w.a.repo, "w1.md"), `# 일\n\n${path} 에 임시 파일을 만든다.\n`)
      enqueue(w.a, "w1", "feat-a")
      const notices = await onMac(w.a, () => distributeTick(w.a.repo, "run_main", { now: () => T0 + 10 * MIN }), { HOME: home })
      assert.deepEqual(
        notices.map((notice) => notice.kind),
        [want],
        `${path}: ${notices.map((notice) => notice.text).join("\n")}`,
      )
      if (want === "DISTRIBUTE-HELD") assert.ok(notices[0].text.startsWith("feat-a local-file ") && notices[0].text.includes(path), notices[0].text)
    }
  })

  test("보류했던 메시지가 등록을 고친 뒤 끝낼 메시지로 바뀌면 코디네이터에게 다시 알리지 않는다", async () => {
    const w = world()
    await reserve(w.a, w.a.repo, "feat-b", 2)
    const mail = (from_handle: string) =>
      writeFileSync(
        w.box,
        JSON.stringify({
          next: 2,
          messages: [{ id: "msg_1", to: "mac-a", target: "term_aaaa", from_handle, sequence: 1, ...formatReturnFailed({ id: "ho-20260101000000-gone", from: B.id, to: "env-a", reason: "push" }) }],
        }),
      )
    mail("term_stranger on DEVICE-X")
    assert.deepEqual(kinds(await tick(w.a, 1)), ["HANDOFF-SKIP"])
    mail(`${B.coordinator} on ${B.device}`)
    const done = await tick(w.a, 2)
    assert.ok(
      done.log.some((line) => line.startsWith("HANDOFF-SKIP msg_1 ")),
      done.log.join("\n"),
    )
    assert.deepEqual(done.notices, [], "고칠 것이 없는 메시지다")
  })
})

test("독립 검증 기록을 넣어 다시 보낸 인계의 회신 없음은 받는 쪽 버전을 확인하라는 알림에 맡기고 일반 알림을 내지 않는다", async () => {
  // 다시 보낸 시각보다 보낸 것을 확인한 시각이 조금 늦어, 그 사이의 틱에서는 분배가 먼저 30분을 채운다
  for (const [verified, want] of [
    [{ messageVersion: 2, verificationTargets: [{ branch: "feat/a", prs: [1] }] }, []],
    [{}, ["DISTRIBUTE-NO-REPLY"]],
  ] as Array<[Partial<HandoffRecord>, string[]]>) {
    const { w, record, at } = await resendDue()
    const time = (minutes: number) => new Date(T0 + minutes * MIN).toISOString()
    await onMac(w.a, () => writeRecord(w.a.repo, { ...record, ...verified, retriedAt: time(at), sentAt: time(at + 1) }))
    assert.deepEqual(kinds(await tick(w.a, at + 30)), want)
  }
})

describe("넘긴 뒤 남는 PR", () => {
  test("자동으로 넘기거나 다시 보낸 뒤 어느 쪽도 맡지 않는 열린 PR 이 있으면 그 번호를 알림에 붙인다", async () => {
    const w = world()
    setItems(w.a, [{ ...items(w.a)[0], workers: [{ worktree: "wt-x", branch: "feat/x", role: "impl", status: "done" }] }])
    patchGh(w, (state) => void Object.assign(state, { pulls: { "13": { headRefName: "feat/x", state: "OPEN", closedAt: null, isCrossRepository: false } } }))
    enqueue(w.a, "w1", "feat-a")
    const sent = await tick(w.a, 10)
    const again = await tick(w.a, minuteOf(readRecords(w.a.repo)[0].recordedAt) + 30)
    assert.deepEqual([...kinds(sent), ...kinds(again)], ["DISTRIBUTED", "DISTRIBUTE-RESENT"])
    for (const { notices } of [sent, again]) assert.match(notices[0].text, /PR 13 은 이 맥이 더 머지하지 않고/, "빠지면 아무도 머지하지 않는다")
  })
})

describe("모르는 오류", () => {
  // nth 번째 이슈 댓글 조회가 정해 둔 거절이나 GitHub 실패가 아닌 오류를 던진다
  const breaking = (nth: number, action: () => Promise<unknown>) => {
    let calls = 0
    const port = github()
    const issues = Object.assign(Object.create(port.issues) as GitHubPort["issues"], {
      comments: (...args: Parameters<GitHubPort["issues"]["comments"]>) => {
        if (++calls === nth) throw new TypeError("모르는 오류")
        return port.issues.comments(...args)
      },
    })
    return withGitHub(Object.assign(Object.create(port) as GitHubPort, { issues }), action)
  }

  test("넘기는 도중 모르는 오류가 나면 넘기지 못한 이유로 덮지 않고 루프에 알리며, 예약과 잠금을 남기지 않는다", async () => {
    const w = world()
    enqueue(w.a, "w1", "feat-a")
    // 세 번째 조회는 예약한 뒤, 보내기 전 맡음을 확인할 때다
    await assert.rejects(
      onMac(w.a, () => breaking(3, () => distributeTick(w.a.repo, "run_main", { now: () => T0 + 15 * MIN }))),
      /모르는 오류/,
    )
    assert.deepEqual([box(w).length, ledger(w.a), waits(w.a).map((row) => row.distributeNote)], [0, [], [undefined]])
    assert.deepEqual(kinds(await tick(w.a, 16)), ["DISTRIBUTED"], "다음 틱이 이어 넘긴다")
  })

  test("GitHub 의 브랜치를 확인하다 모르는 오류가 나면 확인하지 못했다는 이유로 덮지 않고 루프에 알린다", async () => {
    const w = world()
    setItems(w.a, [{ ...items(w.a)[0], branch: "feat/a" }])
    enqueue(w.a, "w1", "feat-a")
    const git = gitWith(w, (args) => {
      if (args.includes("ls-remote")) throw new TypeError("모르는 오류")
    })
    await assert.rejects(tick({ ...w.a, git }, 15), /모르는 오류/)
  })

  test("다시 보내는 도중 모르는 오류가 나면 보내지 못했다는 알림으로 덮지 않고 루프에 알린다", async () => {
    const { w, at } = await resendDue()
    await assert.rejects(
      onMac(w.a, () => breaking(1, () => distributeTick(w.a.repo, "run_main", { now: () => T0 + at * MIN }))),
      /모르는 오류/,
    )
  })
})
