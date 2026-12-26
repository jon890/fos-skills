// lib/state-move.ts 의 옮기기, 이어 하기, 되돌리기, 앞뒤 비교를 임시 폴더에서 본다. 프로세스를 띄우지 않는다.
// 도중에 죽는 경우는 폴더가 바뀐 직후마다 그때의 폴더를 복사해 두고, 쥔 프로세스를 없는 pid 로 바꾼 뒤 이어 한다.
// 옮기는 코드는 모두 동기라, 그 복사본이 그 지점에서 강제로 끝난 프로세스가 남기는 상태와 같다.
import assert from "node:assert/strict"
import fs, {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import * as old from "../../tests/fixtures/old-state-writers.ts"
import { resultText } from "./layout/move-report.ts"
import { withRun } from "./proc.ts"
import { sameProcess, withPidTable } from "./process.ts"
import { inMoverSection, MARKER_TEXT, readState, stateFile, writeState } from "./state-layout.ts"
import { holdOld, moveState, readHold, readLast, removeHold, resumeMove, updateLast, withMoveProbe, type MoveOptions, type MoveResult } from "./state-move.ts"

let top: string
let root: string
beforeEach(() => {
  top = realpathSync(mkdtempSync(join(tmpdir(), "state-move-")))
  root = join(top, "repo", ".orch")
})
afterEach(() => rmSync(top, { recursive: true, force: true }))

const DEAD = 99_999_999
const at = (...names: string[]) => join(root, ...names)

function put(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

const read = (...names: string[]) => readFileSync(at(...names), "utf8")

const HISTORY = '{"n":1}\n{"n":2}\n{"n":3}\n'

// 종류마다 하나씩 든 옛 배치
function fill(): void {
  for (const [name, text] of Object.entries({
    "loop.json": "{}",
    "hooks.jsonl.1": "앞 기록\n",
    "approvals.json": '{"seq":1}',
    "approvals.json.lock": "",
    "launched-workers/not-main/a.json": "{}",
    "launch-history.jsonl": HISTORY,
    "common-rules/a.md": "규칙\n",
    "gh/cache/x.json": "{}",
    "gh/lock/pid": "1",
    "auto-merge/1.log": "로그\n",
    "auto-merge.json": `{\n  "queue": {"log": ${JSON.stringify(at("state/auto-merge/1.log"))}, "prs": [1, 2]},\n  "note": "/다른/state/auto-merge/1.log"\n}\n`,
    "bot-prs.json": JSON.stringify({ entries: { "7@a": { log: at("state/bot-prs/7.log") } } }),
    "내 설정 사본.json": "{}",
    ".DS_Store": "x",
    "heavy-slot/1.json": "{}",
    "wait/a": "",
  }))
    put(at("state", name), text)
  mkdirSync(at("state/hooks"))
  symlinkSync("없는 파일", at("state/launched-workers/link"))
}

const move = (more: Partial<MoveOptions> = {}) => moveState(root, { to: "new", trash: join(top, "trash"), waitMs: 100, ...more })
const revert = () => move({ to: "old" })

function done(answer: ReturnType<typeof move>): MoveResult {
  assert.equal(answer.kind, "done", JSON.stringify(answer))
  return (answer as { result: MoveResult }).result
}

function deferred(answer: ReturnType<typeof move>, reason: RegExp): void {
  assert.equal(answer.kind, "deferred", JSON.stringify(answer))
  assert.match((answer as { reason: string }).reason, reason)
}

// 폴더의 모든 이름과 내용. 휴지통 폴더의 이름은 실행마다 달라 한 이름으로 바꾼다
function tree(dir = top): Record<string, string> {
  return Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .map((entry): [string, string] => {
        const file = join(entry.parentPath, entry.name)
        const text = entry.isDirectory() ? "폴더" : entry.isSymbolicLink() ? `-> ${readlinkSync(file)}` : readFileSync(file, "utf8")
        return [file.slice(dir.length + 1).replace(/^trash\/orch-state-[^/]+/, "trash/T"), text]
      })
      // 결과의 시각과 걸린 시간은 실행마다 다르다. 결과는 따로 비교한다. 죽은 잠금의 묘비는 한 시간 뒤에 지운다
      .filter(([name]) => !/store-gate(\/|$)/.test(name))
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  )
}

const outcome = () => {
  const { at: _at, ms: _ms, trash: _trash, ...rest } = readLast(root).result!
  return rest
}

// 복사본의 폴더들. 끝날 때 한 번에 지운다
const stores: string[] = []
process.once("exit", () => stores.forEach((store) => rmSync(store, { recursive: true, force: true })))

// action 이 폴더를 바꾼 직후마다 복사해 둔 것. 이름은 그때의 단계다. meddle 은 복사하기 전에 다른 프로세스 대신 끼어든다
function snapshots(action: () => void, meddle: (step: string) => void = () => {}): { step: string; restore: () => void }[] {
  const store = mkdtempSync(join(tmpdir(), "state-move-snaps-"))
  const steps: string[] = []
  withMoveProbe((step) => {
    meddle(step)
    cpSync(top, join(store, String(steps.length)), { recursive: true, verbatimSymlinks: true })
    steps.push(step)
  }, action)
  stores.push(store)
  return steps.map((step, n) => ({
    step: `${n}번째(${step})`,
    restore() {
      rmSync(top, { recursive: true })
      cpSync(join(store, String(n)), top, { recursive: true, verbatimSymlinks: true })
      const owner = at("store-gate/mover.lock/owner")
      if (existsSync(owner)) writeFileSync(owner, `${DEAD} 1-dead`)
    },
  }))
}

test("상태 파일을 용도 폴더로 옮기고, 붙은 이름은 원래 파일을 따라가고, 모르는 이름은 unknown 으로 가며, 내용은 그대로다", () => {
  fill()
  const result = done(move())
  assert.equal(result.outcome, "moved")
  assert.deepEqual(readdirSync(at("store")).sort(), ["board", "gh", "loop", "merge", "records", "unknown", "workers"])
  assert.equal(read("store/loop/hooks.jsonl.1"), "앞 기록\n")
  assert.equal(existsSync(at("store/board/approvals.json.lock")), true)
  assert.equal(read("store/gh/lock/pid"), "1")
  assert.equal(read("store/records/launch-history.jsonl"), HISTORY)
  assert.equal(lstatSync(at("store/workers/launched-workers/link")).isSymbolicLink(), true)
  assert.deepEqual(result.unknown, [".DS_Store", "내 설정 사본.json"])
  assert.deepEqual([result.lines, result.diff, result.late], [3, [], []])
  assert.equal(lstatSync(at("state")).isFile(), true)
  assert.deepEqual(readdirSync(at("store-gate")), ["last.json"])
  assert.equal(
    readState({ root }, (state) => state.at("approvals.json")[0] === "/" && state.layout),
    "new",
  )
})

test("쓰는 코드가 없는 파일은 휴지통으로 가고 결과에 이름이 남는다", () => {
  fill()
  const result = done(move())
  assert.deepEqual(result.removed, ["heavy-slot", "wait"])
  assert.equal(existsSync(join(result.trash, "heavy-slot/1.json")), true)
})

test("넘기지 못한 옛 루프 알림은 unknown 에 남기고, 넘겨서 비었거나 이어받은 것만 휴지통으로 보낸다", () => {
  put(at("state/loop-events/run.jsonl"), "{}\n")
  put(at("state/step-ready.json"), "{}")
  assert.deepEqual(done(move()).unknown, ["loop-events", "step-ready.json"])
  done(revert())
  rmSync(at("state/loop-events/run.jsonl"))
  removeHold(root)
  assert.deepEqual(done(move({ handedOver: ["step-ready.json"] })).removed, ["loop-events", "step-ready.json"])
})

test("자동 머지와 봇 PR 기록의 로그 경로는 옮기면 새 경로로, 되돌리면 옛 경로로 바뀌고 파일의 나머지 글은 그대로다", () => {
  fill()
  const before = [read("state/auto-merge.json"), read("state/bot-prs.json")]
  done(move())
  assert.equal(JSON.parse(read("store/merge/auto-merge.json")).queue.log, at("store/merge/auto-merge/1.log"))
  assert.equal(JSON.parse(read("store/merge/auto-merge.json")).note, "/다른/state/auto-merge/1.log")
  assert.equal(JSON.parse(read("store/merge/bot-prs.json")).entries["7@a"].log, at("store/merge/bot-prs/7.log"))
  done(revert())
  assert.deepEqual([read("state/auto-merge.json"), read("state/bot-prs.json")], before)
})

test("되돌리면 unknown 의 파일까지 옛 위치로 돌아가고, 다시 켤 때까지 자동으로 옮기지 않는 표시를 남긴다", () => {
  fill()
  const before = tree(at("state"))
  done(move())
  const result = done(revert())
  assert.deepEqual([result.outcome, result.diff], ["reverted", []])
  const { "heavy-slot": _a, "heavy-slot/1.json": _b, wait: _c, "wait/a": _d, ...kept } = before
  assert.deepEqual(tree(at("state")), kept)
  assert.deepEqual(readdirSync(root).sort(), [".keep", "state", "store-gate"])
  assert.ok(readHold(root))
  assert.equal(removeHold(root), true)
  assert.equal(readHold(root), null)
  assert.equal(removeHold(root), false)
})

test("여러 폴더에 같은 이름의 파일이 생겨도 되돌릴 때 서로 덮어쓰지 않는다", () => {
  fill()
  done(move())
  put(at("store/loop/.DS_Store"), "loop")
  put(at("store/.DS_Store"), "맨 위")
  done(revert())
  assert.deepEqual([".DS_Store", ".DS_Store.2", ".DS_Store.3"].map((name) => read("state", name)).sort(), ["loop", "x", "맨 위"])
})

test("정리 명령이 남기도록 .keep 에 새 폴더 이름을 적고, 이미 있는 줄과 사용자의 줄은 그대로 둔다", () => {
  fill()
  put(at(".keep"), "내 폴더\nstore")
  done(move())
  assert.equal(read(".keep"), "내 폴더\nstore\nstore-gate\nstate.moving\nstore.moving\n")
})

for (const [name, first, second] of [
  ["옮기기", () => {}, () => move()],
  ["되돌리기", () => move(), () => revert()],
] as const) {
  test(`${name}를 폴더가 바뀌는 지점마다 끊고 다시 불러도, 끊지 않은 때와 파일 목록과 내용과 결과가 같다`, () => {
    fill()
    first()
    const start = tree()
    const points = snapshots(() => done(second()))
    const [want, wanted] = [tree(), outcome()]
    assert.ok(points.length > 20, `지점이 ${points.length}개뿐이다`)
    let restarted = 0
    for (const { step, restore } of points) {
      restore()
      resumeMove(root)
      if (existsSync(at("store")) === (name === "되돌리기")) {
        // 아직 시작하지 않은 지점이다. 진행 기록만 지우고 앞 상태 그대로다
        restarted += 1
        const { "repo/.orch/.keep": _keep, ...now } = tree()
        const { "repo/.orch/.keep": _was, ...was } = start
        assert.deepEqual(now, was, step)
        assert.equal(existsSync(at("store-gate/move.json")), false, step)
        done(second())
      }
      assert.deepEqual(tree(), want, step)
      assert.deepEqual(outcome(), wanted, step)
      assert.equal(existsSync(at("store-gate/move.json")), false, step)
    }
    assert.ok(restarted > 0 && restarted < points.length / 2, `시작 전으로 본 지점이 ${restarted}개다`)
  })
}

test("옮기던 프로세스가 죽었으면 다음 명령이 상태를 읽을 때 이어서 끝내고 새 위치에서 읽는다", () => {
  fill()
  const points = snapshots(() => done(move()))
  points.find(({ step }) => step.includes("이름 옮기기"))!.restore()
  assert.equal(
    stateFile({ root }, "launch-history.jsonl").read((file) => readFileSync(file, "utf8")),
    HISTORY,
  )
  assert.equal(existsSync(at("store/records/launch-history.jsonl")), true)
})

test("맥이 다시 켜져 옮기던 프로세스의 pid 를 다른 프로세스가 물려받아도 이어서 끝낸다", () => {
  fill()
  const points = snapshots(() => done(move()))
  points.find(({ step }) => step.includes("표지 파일"))!.restore()
  // 이 프로세스의 pid 지만 시작 시각이 다르다
  writeFileSync(at("store-gate/mover.lock/owner"), `${process.pid} 1000-dead`)
  readState({ root }, (state) => assert.equal(state.layout, "new"))
})

test("다른 프로세스가 먼저 이어 하고 있으면 진행 기록과 폴더를 건드리지 않는다", () => {
  fill()
  const points = snapshots(() => done(move()))
  points.find(({ step }) => step.includes("이름 옮기기"))!.restore()
  writeFileSync(at("store-gate/mover.lock/owner"), `${process.ppid} other`)
  const before = tree()
  resumeMove(root)
  assert.deepEqual(tree(), before)
  assert.throws(() => readState({ root }, () => {}, { waitMs: 60 }), /STATE-MOVING .*옮기는 중/)
  deferred(move(), /다른 프로세스가/)
})

test("쓸 권한이 없는 명령은 죽은 옮기기를 이어 하지 않고 이유를 알리며 끝난다", { skip: process.getuid?.() === 0 }, () => {
  fill()
  const points = snapshots(() => done(move()))
  points.find(({ step }) => step.includes("이름 옮기기"))!.restore()
  const before = tree()
  chmodSync(at("store-gate"), 0o555)
  try {
    assert.throws(() => readState({ root }, () => {}), /STATE-MOVING .*쓸 권한이 없다/)
  } finally {
    chmodSync(at("store-gate"), 0o755)
  }
  assert.deepEqual(tree(), before)
})

test("옮긴 뒤 수가 다르면 스스로 되돌리고, 차이를 결과에 남기고, 자동으로 다시 옮기지 않는다", () => {
  fill()
  const result = done(
    withMoveProbe(
      (step) => {
        if (step === "로그 경로" && existsSync(at("store.moving"))) appendFileSync(at("store.moving/records/launch-history.jsonl"), "{}\n")
      },
      () => move(),
    ),
  )
  assert.equal(result.outcome, "rolled-back")
  assert.match(result.reason!, /다르다/)
  assert.match(result.diff.join("\n"), /launch-history\.jsonl: .*줄 3 → [45]/)
  assert.ok(readHold(root))
  // 되돌린 뒤의 수가 다시 달라도 옛 위치로 끝까지 돌아가 명령이 돈다
  assert.match(result.diff.join("\n"), /되돌린 뒤 launch-history\.jsonl/)
  assert.equal(
    writeState({ root }, (state) => state.layout),
    "old",
  )
})

test("되돌리는 도중 어느 지점에서 죽어도 다음 명령이 차이 목록을 결과에 남긴다", () => {
  fill()
  done(move())
  const points = snapshots(() => {
    let lost = false
    // 옮기는 도중 파일 하나가 줄어든 경우
    const unlink = fs.rmdirSync
    fs.rmdirSync = ((dir: string) => {
      if (!lost && existsSync(at("state.moving/launch-history.jsonl"))) {
        lost = true
        writeFileSync(at("state.moving/launch-history.jsonl"), '{"n":1}\n')
      }
      unlink(dir)
    }) as typeof fs.rmdirSync
    syncBuiltinESMExports()
    try {
      done(revert())
    } finally {
      fs.rmdirSync = unlink
      syncBuiltinESMExports()
    }
  })
  const compared = points.filter((_, n) => n >= points.findIndex(({ step }) => step.includes("표지 파일")))
  assert.ok(compared.length > 3)
  for (const { step, restore } of compared) {
    restore()
    resumeMove(root)
    assert.match(readLast(root).result!.diff.join(), /launch-history\.jsonl: .*줄 3 → 1/, step)
    assert.equal(readLast(root).result!.notified, false)
  }
})

test("옮기다 오류가 나면 되돌리고, 되돌리다 오류가 나면 잠금을 놓아 다음 명령이 이어서 끝낸다", () => {
  fill()
  const failing = (times: number) => {
    const rename = fs.renameSync
    let left = times
    fs.renameSync = ((from: string, to: string) => {
      if (left > 0 && String(from).includes("moving") && String(from + to).includes("launched-workers")) {
        left -= 1
        throw Object.assign(new Error("EIO: 디스크 오류"), { code: "EIO" })
      }
      rename(from, to)
    }) as typeof fs.renameSync
    syncBuiltinESMExports()
    return () => {
      fs.renameSync = rename
      syncBuiltinESMExports()
    }
  }
  let restore = failing(1)
  try {
    const result = done(move())
    assert.deepEqual([result.outcome, result.reason], ["rolled-back", "EIO: 디스크 오류"])
    for (const name of ["heavy-slot", "wait"]) assert.equal(result.removed.includes(name), !existsSync(at(`state/${name}`)), `${name}: 휴지통으로 간 것만 결과에 적는다`)
  } finally {
    restore()
  }
  removeHold(root)
  done(move())
  restore = failing(1)
  try {
    assert.throws(() => revert(), /디스크 오류/)
  } finally {
    restore()
  }
  assert.equal(existsSync(at("store-gate/mover.lock")), false)
  assert.equal(
    readState({ root }, (state) => state.layout),
    "old",
  )
  assert.equal(readFileSync(at("state/launch-history.jsonl"), "utf8"), HISTORY)
})

test("옮기는 도중 옛 버전이 state 폴더를 다시 만들면 따로 옮겨 이름을 알리고 비교에서 뺀다", () => {
  fill()
  let made = 0
  const result = done(
    withMoveProbe(
      (step) => {
        if (step === "옛 폴더") {
          made += 1
          put(at("state/loop.json"), "옛 버전")
        }
      },
      () => move(),
    ),
  )
  assert.equal(made, 1)
  assert.deepEqual([result.late, result.diff, result.outcome], [["loop.json"], [], "moved"])
  const late = readdirSync(at("store/unknown")).find((name) => name.startsWith("late-"))!
  assert.equal(read("store/unknown", late, "loop.json"), "옛 버전")
  assert.equal(read("store/loop/loop.json"), "{}")
})

test("되돌리는 도중 옛 버전이 state 폴더를 다시 만들어도 끝까지 되돌리고 그 파일을 따로 남긴다", () => {
  fill()
  done(move())
  let made = 0
  const result = done(
    withMoveProbe(
      (step) => {
        if (step === "표지 파일" && made === 0) {
          made += 1
          put(at("state/loop.json"), "옛 버전")
        }
      },
      () => revert(),
    ),
  )
  assert.deepEqual([made, result.late, result.diff], [1, ["loop.json"], []])
  const late = readdirSync(at("state")).find((name) => name.startsWith("late-"))!
  assert.equal(read("state", late, "loop.json"), "옛 버전")
  assert.equal(read("state/loop.json"), "{}")
})

test("휴지통에 쓸 수 없으면 되돌리지 않고 없앨 파일을 unknown 에 남긴다", () => {
  fill()
  writeFileSync(join(top, "trash"), "폴더가 아니다")
  const result = done(move())
  assert.deepEqual([result.outcome, result.removed], ["moved", []])
  assert.equal(existsSync(at("store/unknown/heavy-slot/1.json")), true)
})

test("휴지통이 다른 볼륨이면 복사한 뒤 지운다", () => {
  fill()
  const rename = fs.renameSync
  fs.renameSync = ((from: string, to: string) => {
    if (to.includes("/trash/") && !from.includes("/trash/")) throw Object.assign(new Error("EXDEV"), { code: "EXDEV" })
    rename(from, to)
  }) as typeof fs.renameSync
  syncBuiltinESMExports()
  try {
    const result = done(move())
    assert.deepEqual(readdirSync(result.trash).sort(), ["heavy-slot", "wait"])
    assert.equal(existsSync(at("store/unknown/heavy-slot")), false)
  } finally {
    fs.renameSync = rename
    syncBuiltinESMExports()
  }
})

const mark = (pid: number, origin: number) => put(at("store-gate", `${pid}-${origin}-abcd1234-0`), "")

test("상태를 쓰는 프로세스가 살아 있으면 물러나고 그 표시를 지우지 않으며, 죽은 프로세스의 표시는 지우고 옮긴다", () => {
  fill()
  mark(process.ppid, 1_000)
  mark(DEAD, 1_000)
  const before = tree()
  // ps 를 부르지 못하면 살아 있는 것으로 본다
  withRun(
    () => {
      throw new Error("ps 없음")
    },
    () => deferred(move(), /끝나지 않았다\(pid \d+\)/),
  )
  assert.deepEqual(tree(), before)
  assert.deepEqual(readdirSync(at("store-gate")), [`${process.ppid}-1000-abcd1234-0`])
  rmSync(at("store-gate", `${process.ppid}-1000-abcd1234-0`))
  mark(process.pid, 1_000)
  done(move())
  assert.deepEqual(readdirSync(at("store-gate")), ["last.json"])
})

test("pid 의 시작 시각이 표시보다 확실히 늦을 때만 다른 프로세스로 본다", () => {
  const started = Date.parse("2026-12-24T00:00:00Z")
  const ps = { code: 0, stdout: "Thu Dec 24 00:00:00 2026\n", stderr: "", timedOut: false }
  withPidTable({ signal() {} }, () =>
    withRun(
      () => ps,
      () => {
        assert.equal(sameProcess(900_004_242, started + 400), true)
        assert.equal(sameProcess(900_004_242, started - 59_000), true)
        assert.equal(sameProcess(900_004_242, started - 3_600_000), false)
      },
    ),
  )
})

test("구간 안에서 띄운 자식이 상태를 쓰려고 기다려도 옮기는 쪽이 한도 뒤에 물러나 둘 다 끝난다", () => {
  fill()
  mark(process.ppid, 1_000)
  const seen: string[] = []
  // 표시에 적힌 시각에 시작해 아직 사는 프로세스다
  const ps = { code: 0, stdout: "Thu Jan 1 00:00:01 1970\n", stderr: "", timedOut: false }
  withMoveProbe(
    () => {
      // 자식은 진행 기록이 있는 동안 구간을 열지 못한다
      if (existsSync(at("store-gate/move.json"))) seen.push("대기")
    },
    () =>
      withRun(
        () => ps,
        () => deferred(move(), /끝나지 않았다/),
      ),
  )
  assert.deepEqual(seen, ["대기"])
  assert.equal(
    writeState({ root }, (state) => state.layout, { waitMs: 0 }),
    "old",
  )
})

test("진행 기록을 만든 뒤 다시 본 조건이 맞지 않으면 물러나고, 그 확인은 상태를 읽을 수 있다", () => {
  fill()
  deferred(move({ recheck: () => inMoverSection(root, "old", () => (stateFile({ root }, "approvals.json").read(existsSync) ? "큐가 돈다" : null)) }), /큐가 돈다/)
  assert.equal(existsSync(at("store-gate/move.json")), false)
  assert.equal(existsSync(at("state/approvals.json")), true)
})

test("옮길 상태가 없거나 이미 옮겼거나 심볼릭 링크면 아무것도 바꾸지 않는다", () => {
  mkdirSync(root, { recursive: true })
  deferred(move(), /옮길 상태가 없다/)
  deferred(revert(), /이미 옛 배치다/)
  mkdirSync(join(top, "elsewhere"))
  symlinkSync(join(top, "elsewhere"), at("state"))
  deferred(move(), /실제 폴더가 아니다/)
  rmSync(at("state"))
  fill()
  done(move())
  deferred(move(), /이미 새 배치다/)
})

test("읽을 수 없는 진행 기록은 옮기던 폴더가 없을 때만 지우고, 있으면 사람에게 확인을 맡긴다", () => {
  fill()
  put(at("store-gate/move.json"), "깨진 글")
  readState({ root }, (state) => assert.equal(state.layout, "old"))
  assert.equal(existsSync(at("store-gate/move.json")), false)
  put(at("store-gate/move.json"), "깨진 글")
  renameSync(at("state"), at("state.moving"))
  assert.throws(() => readState({ root }, () => {}), /STATE-MOVING .*사람이 확인한다/)
  assert.equal(existsSync(at("state.moving/loop.json")), true)
})

test("못 옮긴 이유를 적어도 앞 결과를 지우지 않고, 다음 결과는 이유를 지운다", () => {
  fill()
  const pending = { since: "2026-12-24T00:00:00Z", reason: "큐", notified_on: null }
  assert.equal(
    updateLast(root, (last) => ({ ...last, pending })),
    true,
  )
  assert.deepEqual(readLast(root), { pending })
  done(move())
  assert.equal(readLast(root).pending, undefined)
  put(at("store-gate/mover.lock/owner"), `${process.ppid} other`)
  assert.equal(
    updateLast(root, () => ({})),
    false,
  )
})

test("옮긴 저장소에서 옛 버전의 폴더 만들기, 쓰기, 잠금 잡기는 모두 실패하고 새 상태 파일을 만들지 않는다", () => {
  fill()
  done(move())
  const before = tree()
  for (const [name, write] of Object.entries({ ensureState: old.ensureState, queueLock: old.queueLock, claim: old.claim, append: old.append })) {
    assert.throws(() => write(root), /EEXIST|ENOTDIR/, name)
  }
  assert.deepEqual(tree(), before)
})

// 아래는 옮기기를 멈추거나 거절하는 조건, 읽기와 쓰기가 실패했을 때, 다른 프로세스가 끼어들 때를 본다.

// action 이 도는 동안 fs 함수 하나를 바꾼다. 제품 코드가 import 한 이름에도 적용된다
function withFs<K extends "renameSync" | "writeFileSync">(name: K, make: (real: (typeof fs)[K]) => (...args: string[]) => unknown, action: () => void): void {
  const real = fs[name]
  fs[name] = make(real) as (typeof fs)[K]
  syncBuiltinESMExports()
  try {
    action()
  } finally {
    fs[name] = real
    syncBuiltinESMExports()
  }
}

const failure = (code: string) => Object.assign(new Error(`${code}: 가짜 오류`), { code })

// 고른 이름 바꾸기를 한 번만 실패시킨다
function failRenameOnce(match: (from: string, to: string) => boolean, code: string, action: () => void): void {
  let left = 1
  withFs(
    "renameSync",
    (real) => (from, to) => {
      if (left > 0 && match(from, to)) {
        left -= 1
        throw failure(code)
      }
      real(from, to)
    },
    action,
  )
  assert.equal(left, 0, "실패시킬 이름 바꾸기가 불리지 않았다")
}

test("죽은 잠금을 치운 사이 다른 프로세스가 먼저 잡으면 상태를 옮기지 않고 그 잠금도 그대로 둔다", () => {
  fill()
  put(at("store-gate/mover.lock/owner"), `${DEAD} 1-dead`)
  const before = tree()
  withFs(
    "renameSync",
    (real) => (from, to) => {
      real(from, to)
      if (to.includes("mover.lock.dead-")) put(at("store-gate/mover.lock/owner"), `${process.ppid} other`)
    },
    () => deferred(move(), /다른 프로세스가/),
  )
  assert.deepEqual(tree(), before)
  assert.equal(read("store-gate/mover.lock/owner"), `${process.ppid} other`)
})

test("자동 옮기기를 끄는 표시는 옛 배치에서만 새로 적고, 옮기는 중이거나 이미 옮겼으면 적지 않으며, 앞서 되돌린 이유를 덮지 않는다", () => {
  fill()
  assert.equal(holdOld(root), true)
  assert.equal(readHold(root)?.reason, null)
  put(at("store-gate/hold.json"), '{"at":"2026-12-24T00:00:00Z","reason":"앞 이유"}')
  assert.equal(holdOld(root), true)
  assert.equal(readHold(root)?.reason, "앞 이유")
  removeHold(root)
  put(at("store-gate/move.json"), "{}")
  assert.deepEqual([holdOld(root), readHold(root)], [false, null])
  rmSync(at("store-gate/move.json"))
  done(move())
  assert.deepEqual([holdOld(root), readHold(root)], [false, null])
})

test("다른 프로세스가 옮기는 중이면 자동 옮기기를 다시 켰다고 하지 않고 오류를 내며 끈 표시를 남긴다", () => {
  fill()
  holdOld(root)
  put(at("store-gate/mover.lock/owner"), `${process.ppid} other`)
  assert.throws(() => removeHold(root), /다른 프로세스가 상태를 옮기는 중/)
  assert.ok(readHold(root))
})

for (const [name, lose, expected] of [
  ["폴더 안쪽의 파일 하나가 없어지면", () => rmSync(at("store.moving/workers/launched-workers/not-main/a.json")), /^launched-workers: 파일 2 → 1/],
  ["파일이 통째로 없어지면", () => rmSync(at("store.moving/board/approvals.json")), /^approvals\.json: 없어졌다$/],
  [
    "로그 경로를 고치는 기록에서 항목이 빠지면",
    () => writeFileSync(at("store.moving/merge/auto-merge.json"), JSON.stringify({ queue: { log: at("store/merge/auto-merge/1.log"), prs: [1] }, note: "/다른/state/auto-merge/1.log" })),
    /^auto-merge\.json: 값 7 → 6$/,
  ],
] as const) {
  test(`옮기는 도중 ${name} 알아채고 옛 배치로 끝까지 되돌린다`, () => {
    fill()
    let lost = false
    const result = done(
      withMoveProbe(
        (step) => {
          // 두 기록의 로그 경로를 모두 고친 뒤, 비교하기 전이다
          if (lost || step !== "로그 경로" || !read("store.moving/merge/bot-prs.json").includes("store/merge")) return
          lost = true
          lose()
        },
        () => move(),
      ),
    )
    assert.equal(result.outcome, "rolled-back")
    assert.match(result.diff[0], expected)
    assert.equal(
      writeState({ root }, (state) => state.layout),
      "old",
    )
    assert.equal(read("state/launch-history.jsonl"), HISTORY)
  })
}

test("도는 큐가 없어 null 이 든 자동 머지와 봇 PR 기록도 로그 경로를 고치고 되돌린다", () => {
  fill()
  const auto = JSON.stringify({ queue: null, joins: [{ pr: 3, log: at("state/auto-merge/1.log") }] })
  const bot = JSON.stringify({ unread: { "8@b": { at: null, mixed: null } }, entries: { "7@a": { end: null, log: at("state/bot-prs/7.log") } } })
  writeFileSync(at("state/auto-merge.json"), auto)
  writeFileSync(at("state/bot-prs.json"), bot)
  done(move())
  assert.equal(JSON.parse(read("store/merge/auto-merge.json")).joins[0].log, at("store/merge/auto-merge/1.log"))
  assert.equal(JSON.parse(read("store/merge/bot-prs.json")).entries["7@a"].log, at("store/merge/bot-prs/7.log"))
  done(revert())
  assert.deepEqual([read("state/auto-merge.json"), read("state/bot-prs.json")], [auto, bot])
})

test("없애는 이름으로 시작할 뿐인 상태 파일은 휴지통으로 보내지 않고, 뒤에 글자가 붙은 gh 이름은 gh 폴더에 섞지 않는다", () => {
  fill()
  put(at("state/wait-important-lost.json"), "{}")
  put(at("state/heavy-slot.lock"), "")
  put(at("state/gh.bak"), "사본")
  const result = done(move())
  assert.equal(read("store/notices/wait-important-lost.json"), "{}")
  assert.deepEqual(result.removed, ["heavy-slot", "heavy-slot.lock", "wait"])
  assert.equal(read("store/unknown/gh.bak"), "사본")
  done(revert())
  assert.equal(read("state/gh.bak"), "사본")
})

test("결과의 파일 수에 폴더를 세지 않고, 되돌린 결과도 같은 수를 낸다", () => {
  fill()
  const moved = done(move())
  const files = Object.values(tree(at("store"))).filter((text) => text !== "폴더").length
  assert.equal(moved.files, files)
  assert.equal(done(revert()).files, files)
})

test("비어 있는 상태 폴더도 옮기고 되돌린다", () => {
  mkdirSync(at("state"), { recursive: true })
  assert.equal(done(move()).outcome, "moved")
  assert.deepEqual(readdirSync(at("store")), [])
  assert.equal(done(revert()).outcome, "reverted")
  assert.deepEqual(readdirSync(at("state")), [])
})

// 옛 버전이 파일을 센 직후와 state 의 이름을 바꾼 직후에 하나씩 쓴다
function lateWrites(): (step: string) => void {
  let records = 0
  return (step) => {
    if (step === "진행 기록" && ++records === 2) put(at("state/orphans.json"), "센 뒤")
    if (step === "옛 폴더") put(at("state/loop.json"), "바꾼 뒤")
  }
}

const lateNames = () => [...new Set(readLast(root).result!.late)].sort()

test("파일을 센 뒤 옛 버전이 쓴 파일은 어느 지점에서 끊겨도 unknown 에 남고 결과에 이름이 있다", () => {
  fill()
  const points = snapshots(() => done(move()), lateWrites())
  const check = (step: string) => {
    assert.deepEqual([readLast(root).result!.outcome, lateNames()], ["moved", ["loop.json", "orphans.json"]], step)
    assert.equal(read("store/unknown/orphans.json"), "센 뒤", step)
    assert.equal(read("store/loop/loop.json"), "{}", step)
  }
  check("끊지 않음")
  for (const { step, restore } of points.slice(points.findIndex((one) => one.step.includes("옛 폴더")))) {
    restore()
    resumeMove(root)
    check(step)
  }
})

test("스스로 되돌리는 도중 어느 지점에서 끊겨도 다시 옮기지 않고, 늦게 생긴 파일과 같은 이유와 차이를 남긴다", () => {
  fill()
  const late = lateWrites()
  let lost = false
  const points = snapshots(
    () => done(move()),
    (step) => {
      late(step)
      if (lost || step !== "로그 경로") return
      lost = true
      writeFileSync(at("store.moving/records/launch-history.jsonl"), '{"n":1}\n')
    },
  )
  const { late: _late, ...want } = outcome()
  assert.equal(want.outcome, "rolled-back")
  const turned = points.filter(({ restore }) => {
    restore()
    return existsSync(at("store-gate/move.json")) && JSON.parse(read("store-gate/move.json")).direction === "old"
  })
  assert.ok(turned.length > 10, `되돌리는 지점이 ${turned.length}개뿐이다`)
  for (const { step, restore } of turned) {
    restore()
    resumeMove(root)
    const { late: _again, ...now } = outcome()
    assert.deepEqual(now, want, step)
    assert.deepEqual(lateNames(), ["loop.json", "orphans.json"], step)
    assert.equal(read("state/orphans.json"), "센 뒤", step)
    assert.ok(readHold(root), step)
  }
})

// 알림에 적힌 늦게 생긴 파일의 자리. orch 루트 아래의 경로다
const latePlaces = () =>
  /만들어 따로 둔 것: (.+)$/
    .exec(resultText(root, readLast(root).result!))?.[1]
    .split(", ")
    .sort() ?? []

const withoutTime = (places: string[]) => places.map((place) => place.replace(/late-\d+/, "late-N"))

test("늦게 생긴 파일을 치우다 어느 지점에서 끊겨도 결과에 같은 이름을 두 번 적지 않는다", () => {
  fill()
  const points = snapshots(() => done(move()), lateWrites())
  for (const { step, restore } of points.slice(points.findIndex((one) => one.step.includes("옛 폴더")))) {
    restore()
    resumeMove(root)
    assert.deepEqual([...readLast(root).result!.late].sort(), ["loop.json", "orphans.json"], step)
  }
})

test("늦게 생긴 파일을 치우다 어느 지점에서 끊겨도 알림에 그 파일이 실제로 있는 자리만 적는다", () => {
  fill()
  const points = snapshots(() => done(move()), lateWrites())
  const check = (step: string) => {
    const places = latePlaces()
    assert.deepEqual(withoutTime(places), ["store/unknown/late-N/loop.json", "store/unknown/orphans.json"], step)
    assert.deepEqual(
      places.map((place) => read(place)),
      ["바꾼 뒤", "센 뒤"],
      step,
    )
  }
  check("끊지 않음")
  for (const { step, restore } of points.slice(points.findIndex((one) => one.step.includes("옛 폴더")))) {
    restore()
    resumeMove(root)
    check(step)
  }
})

test("스스로 되돌리면 늦게 생긴 파일의 자리를 옛 배치의 위치로 알린다", () => {
  fill()
  const late = lateWrites()
  const result = done(
    withMoveProbe(
      (step) => {
        late(step)
        if (step === "로그 경로" && existsSync(at("store.moving"))) writeFileSync(at("store.moving/records/launch-history.jsonl"), '{"n":1}\n')
      },
      () => move(),
    ),
  )
  assert.equal(result.outcome, "rolled-back")
  const places = latePlaces()
  assert.deepEqual(withoutTime(places), ["state/late-N/loop.json", "state/orphans.json"])
  assert.deepEqual(
    places.map((place) => read(place)),
    ["바꾼 뒤", "센 뒤"],
  )
})

test("같은 이름이 두 자리에 늦게 생기면 이름은 한 번만 적고 자리는 둘 다 알린다", () => {
  fill()
  const late = lateWrites()
  const result = done(
    withMoveProbe(
      (step) => {
        late(step)
        if (step === "옛 폴더") put(at("state/orphans.json"), "다시 쓴 것")
      },
      () => move(),
    ),
  )
  assert.deepEqual([...result.late].sort(), ["loop.json", "orphans.json"])
  assert.deepEqual(withoutTime(latePlaces()), ["store/unknown/late-N/loop.json", "store/unknown/late-N/orphans.json", "store/unknown/orphans.json"])
})

test("자리를 적지 않던 옛 버전의 진행 기록을 이어 하고 옛 결과도 읽으며, 모르는 자리는 있을 수 있는 두 곳을 알린다", () => {
  fill()
  const points = snapshots(() => done(move()), lateWrites())
  // 늦게 생긴 파일을 모두 치운 뒤 끊긴 옛 버전의 기록이다. 옛 버전은 같은 이름을 두 번 적기도 했다
  points[points.findIndex(({ step }) => step.includes("새 배치")) - 1].restore()
  const { late_places: _record, ...record } = JSON.parse(read("store-gate/move.json"))
  put(at("store-gate/move.json"), JSON.stringify({ ...record, late: [...record.late, "orphans.json"] }))
  resumeMove(root)
  const unsure = /만들어 store\/unknown\/ 바로 아래나 그 안의 late-<시각> 폴더에 따로 둔 것: loop\.json, orphans\.json$/
  assert.deepEqual(readLast(root).result!.late, ["loop.json", "orphans.json"])
  assert.match(resultText(root, readLast(root).result!), unsure)
  const { late_places: _result, ...result } = readLast(root).result!
  put(at("store-gate/last.json"), JSON.stringify({ result: { ...result, late: [...result.late, "orphans.json"] } }))
  assert.match(resultText(root, readLast(root).result!), unsure)
  assert.match(resultText(root, { ...readLast(root).result!, outcome: "reverted" }), /만들어 state\/ 바로 아래나 그 안의 late-<시각> 폴더에 따로 둔 것/)
})

test("이름을 바꾸기 전에 끊긴 옮기기와 되돌리기는 끝난 것으로 적지 않고 자동 옮기기를 끄지 않는다", () => {
  fill()
  const last = (points: ReturnType<typeof snapshots>, step: string) => points[points.findIndex((one) => one.step.includes(step)) - 1]
  const moving = last(
    snapshots(() => done(move())),
    "옛 폴더",
  )
  moving.restore()
  assert.ok(JSON.parse(read("store-gate/move.json")).entries.length > 0)
  resumeMove(root)
  assert.deepEqual(readLast(root), {})
  done(move())
  last(
    snapshots(() => done(revert())),
    "새 폴더",
  ).restore()
  resumeMove(root)
  assert.deepEqual([readLast(root).result!.outcome, readHold(root)], ["moved", null])
})

test("표지 파일을 쓰다 끊겨 빈 파일이 남아도 이어서 끝내고 안내 글을 채운다", () => {
  fill()
  const points = snapshots(() => done(move()))
  points.find(({ step }) => step.includes("옛 폴더"))!.restore()
  writeFileSync(at("state"), "")
  resumeMove(root)
  assert.equal(readLast(root).result!.outcome, "moved")
  assert.equal(read("state"), MARKER_TEXT)
})

test("표지 파일을 쓰려는 순간 옛 버전이 state 폴더를 만들면 치우고 다시 쓰며, 디스크가 차서 쓰지 못하면 되돌린다", () => {
  fill()
  const interrupt = (before: () => void, action: () => void) => {
    let left = 1
    withFs(
      "writeFileSync",
      (real) =>
        (...args) => {
          if (args[0] === at("state") && left > 0) {
            left -= 1
            before()
          }
          return Reflect.apply(real, fs, args)
        },
      action,
    )
    assert.equal(left, 0)
  }
  interrupt(
    () => put(at("state/loop.json"), "옛 버전"),
    () => {
      const result = done(move())
      assert.deepEqual([result.outcome, result.late], ["moved", ["loop.json"]])
    },
  )
  assert.equal(read("state"), MARKER_TEXT)
  done(revert())
  interrupt(
    () => {
      throw failure("ENOSPC")
    },
    () => {
      const result = done(move())
      assert.deepEqual([result.outcome, result.reason], ["rolled-back", "ENOSPC: 가짜 오류"])
    },
  )
  assert.equal(read("state/launch-history.jsonl"), HISTORY)
})

test("다른 볼륨의 휴지통에 복사하는 도중 끊겨도 없앨 파일을 휴지통에 온전히 남기고 unknown 으로 보내지 않는다", () => {
  fill()
  withFs(
    "renameSync",
    (real) => (from, to) => {
      if (to.includes("/trash/") && !from.includes("/trash/")) throw failure("EXDEV")
      real(from, to)
    },
    () => {
      const points = snapshots(() => done(move()))
      const [want, wanted] = [tree(), outcome()]
      const copying = points.filter(({ step }) => step.includes("휴지통"))
      assert.equal(copying.length, 6)
      for (const { step, restore } of copying) {
        restore()
        // 복사를 마친 뒤 원본을 지우다 끊기면 원본의 일부만 남는다
        if (step.includes("(휴지통)")) rmSync(at("state.moving/heavy-slot/1.json"), { force: true })
        resumeMove(root)
        assert.deepEqual(tree(), want, step)
        assert.deepEqual(outcome(), wanted, step)
      }
    },
  )
})

test("되돌리기의 마지막 이름 바꾸기가 디스크 오류로 실패하면 오류를 내고, 다음 명령이 이어서 끝낸다", () => {
  fill()
  done(move())
  failRenameOnce(
    (from) => from === at("state.moving"),
    "EIO",
    () => assert.throws(() => revert(), /EIO/),
  )
  assert.equal(existsSync(at("store-gate/mover.lock")), false)
  assert.equal(
    readState({ root }, (state) => state.layout),
    "old",
  )
  assert.deepEqual([readLast(root).result!.outcome, readLast(root).result!.diff], ["reverted", []])
})

test("새 배치가 된 뒤 결과를 적지 못하면 되돌리지 않고 오류를 내며, 다음 명령이 옮긴 결과를 적는다", () => {
  fill()
  failRenameOnce(
    (_, to) => to === at("store-gate/last.json"),
    "ENOSPC",
    () => assert.throws(() => move(), /ENOSPC/),
  )
  assert.equal(
    readState({ root }, (state) => state.layout),
    "new",
  )
  assert.deepEqual([readLast(root).result!.outcome, readLast(root).result!.diff, readHold(root)], ["moved", [], null])
  assert.equal(read("store/records/launch-history.jsonl"), HISTORY)
})

test("첫 이름 바꾸기가 실패하면 이유를 내고 물러나며, 진행 기록을 남기지 않아 다른 명령을 막지 않는다", () => {
  fill()
  const failFirst = (from: string, action: typeof move) =>
    failRenameOnce(
      (one) => one === at(from),
      "EACCES",
      () => deferred(action(), /옮기기를 시작하지 못했다: EACCES/),
    )
  const layout = () => readState({ root }, (state) => state.layout, { waitMs: 0 })
  failFirst("state", move)
  assert.deepEqual([existsSync(at("store-gate/move.json")), layout(), read("state/launch-history.jsonl")], [false, "old", HISTORY])
  done(move())
  failFirst("store", revert)
  assert.deepEqual([existsSync(at("store-gate/move.json")), layout(), readHold(root)], [false, "new", null])
})

test("기다리는 사이 상태를 쓰던 명령이 끝나면 한도를 채우지 않고 옮긴다", (t) => {
  fill()
  mark(process.ppid, 1_000)
  // 쉬는 동안 그 명령이 표시를 지운다. 실제로 쉬지 않는다
  t.mock.method(Atomics, "wait", () => {
    rmSync(at("store-gate", `${process.ppid}-1000-abcd1234-0`), { force: true })
    return "timed-out"
  })
  withRun(
    () => {
      throw new Error("ps 없음")
    },
    () => assert.equal(done(move()).outcome, "moved"),
  )
})

test("한도를 주지 않아도 상태를 쓰는 명령을 5초까지만 기다리고 물러나, 상주 루프가 멈추지 않는다", (t) => {
  fill()
  mark(process.ppid, 1_000)
  // 쉴 때마다 시계만 돌린다. 실제로 쉬지 않는다
  let now = Date.now()
  let rests = 0
  t.mock.method(Date, "now", () => now)
  t.mock.method(Atomics, "wait", (_array: Int32Array, _index: number, _value: number, ms: number) => {
    rests += 1
    assert.ok(rests < 10_000, "한도 없이 기다린다")
    now += ms
    return "timed-out"
  })
  withRun(
    () => {
      throw new Error("ps 없음")
    },
    () => deferred(move({ waitMs: undefined }), /5초 안에 끝나지 않았다/),
  )
  assert.equal(existsSync(at("store-gate/move.json")), false)
})

test("state 와 store 폴더가 함께 있으면 옮기지도 되돌리지도 않고 사람에게 확인을 맡긴다", () => {
  fill()
  put(at("store/loop/loop.json"), "다른 기록")
  const before = tree()
  deferred(move(), /함께 있다/)
  deferred(revert(), /함께 있다/)
  assert.deepEqual(tree(), before)
})

test("죽은 옮기기가 남은 저장소에서 옮기기를 바로 부르면 먼저 이어서 끝낸다", () => {
  fill()
  const points = snapshots(() => done(move()))
  points.find(({ step }) => step.includes("이름 옮기기"))!.restore()
  deferred(move(), /이미 새 배치다/)
  assert.equal(read("store/records/launch-history.jsonl"), HISTORY)
  assert.equal(readLast(root).result!.outcome, "moved")
})
