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
import { withRun } from "./proc.ts"
import { sameProcess, withPidTable } from "./process.ts"
import { inMoverSection, readState, stateFile, writeState } from "./state-layout.ts"
import { moveState, readHold, readLast, removeHold, resumeMove, updateLast, withMoveProbe, type MoveOptions, type MoveResult } from "./state-move.ts"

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

// action 이 폴더를 바꾼 직후마다 복사해 둔 것. 이름은 그때의 단계다
function snapshots(action: () => void): { step: string; restore: () => void }[] {
  const store = mkdtempSync(join(tmpdir(), "state-move-snaps-"))
  const steps: string[] = []
  withMoveProbe((step) => {
    cpSync(top, join(store, String(steps.length)), { recursive: true, verbatimSymlinks: true })
    steps.push(step)
  }, action)
  process.once("exit", () => rmSync(store, { recursive: true, force: true }))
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
