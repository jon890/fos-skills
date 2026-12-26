// loop/state-move-tick.ts 의 자동 옮기기와 알림을 임시 저장소에서 본다. 프로세스를 띄우지 않는다.
// 알림과 프로세스 목록은 손으로 준다. 옮기는 일과 조건의 사례는 lib/state-move.spec.ts, lib/layout/move-check.spec.ts 가 다룬다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { withRun } from "../lib/proc.ts"
import type { Process } from "../lib/layout/move-check.ts"
import { moveState, readLast, removeHold, withMoveProbe } from "../lib/state-move.ts"
import { fakePs } from "../../tests/helpers/fake-ps.ts"
import { repoRunner } from "../../tests/helpers/repo-git.ts"
import { moveStateTick } from "./state-move-tick.ts"

let top: string
let repo: string
let root: string
let sent: string[]
let logs: string[]
let table: Process[] | null
let online: boolean
const saved = { ...process.env }
beforeEach(() => {
  top = realpathSync(mkdtempSync(join(tmpdir(), "state-move-tick-")))
  repo = join(top, "repo")
  root = join(repo, ".orch")
  mkdirSync(join(repo, ".git"), { recursive: true })
  process.env.ORCH_MACHINE_DIR = join(top, "machine")
  process.env.ORCH_TRASH_ROOT = join(top, "trash")
  delete process.env.ORCH_DIR
  ;[sent, logs, table, online] = [[], [], [], true]
})
afterEach(() => {
  rmSync(top, { recursive: true, force: true })
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
  Object.assign(process.env, saved)
})

function put(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

const refuse = (argv: string[]) => (basename(argv[0]) === "lsof" ? { code: 0, stdout: "p101\nfcwd\nn/work/app\n", stderr: "", timedOut: false } : { code: 1, stdout: "", stderr: "", timedOut: false })
const local = <T>(work: () => T): T => withRun((argv, opts) => repoRunner(argv, opts ?? {}, fakePs(refuse)), work)

const tick = (now = "2026-12-24T03:00:00Z") =>
  local(() =>
    moveStateTick(repo, {
      notify(kind, text) {
        if (online) sent.push(`${kind} ${text}`)
        return online
      },
      log: (line) => logs.push(line),
      now: () => new Date(now),
      look: () => table,
    }),
  )

const claude: Process = { pid: 101, ppid: 1, started: 0, command: "claude" }

test("루프가 조건이 맞을 때 상태를 옮기고, 파일 수와 없앤 파일과 모르는 이름을 한 번만 알린다", () => {
  put(join(root, "state/launch-history.jsonl"), "{}\n{}\n")
  put(join(root, "state/heavy-slot/1.json"), "{}")
  put(join(root, "state/사본.json"), "{}")
  tick()
  tick()
  assert.equal(sent.length, 1)
  assert.match(sent[0], /^STATE-MOVED .*store\/.*파일 \d+개.*기록 2줄.*heavy-slot.*사본\.json/)
  assert.equal(existsSync(join(root, "store/records/launch-history.jsonl")), true)
})

test("상태가 없는 저장소에서는 아무 폴더도 만들지 않고 알리지 않는다", () => {
  tick()
  assert.deepEqual([existsSync(root), sent, logs], [false, [], []])
})

test("알림을 보내지 못하면 다음 틱에 다시 보내고, 다른 명령이 끝낸 옮기기의 결과도 루프가 알린다", () => {
  put(join(root, "state/loop.json"), "{}")
  local(() => moveState(root, { to: "new", trash: join(top, "trash") }))
  online = false
  tick()
  assert.equal(readLast(root).result!.notified, false)
  online = true
  tick()
  assert.match(sent.join(), /^STATE-MOVED /)
  assert.equal(readLast(root).result!.notified, true)
})

test("옛 세션 때문에 못 옮기면 24시간 뒤부터 하루 한 번 이유와 다시 열 세션의 작업 폴더를 알린다", () => {
  put(join(root, "state/loop.json"), "{}")
  table = [claude]
  tick("2026-12-24T03:00:00Z")
  tick("2026-12-24T23:00:00Z")
  assert.deepEqual(sent, [])
  assert.equal(logs.length, 1, "같은 이유는 한 번만 남긴다")
  tick("2026-12-25T03:00:01Z")
  tick("2026-12-25T03:30:00Z")
  assert.equal(sent.length, 1)
  assert.match(sent[0], /^STATE-MOVE-WAIT .*pid 101 \/work\/app\(버전 표시가 없다\)/)
  tick("2026-12-26T03:30:00Z")
  assert.equal(sent.length, 2)
})

test("머지 큐나 설정 때문에 24시간 넘게 못 옮기면 그 이유를 알린다", () => {
  put(join(root, "state/loop.json"), "{}")
  table = [{ ...claude, command: "node /x/merge-with-finish.ts 1" }]
  tick("2026-12-24T03:00:00Z")
  tick("2026-12-25T04:00:00Z")
  assert.match(sent.join(), /^STATE-MOVE-WAIT .*머지 큐나 마무리가 돈다/)
  table = []
  put(join(root, "config.json"), JSON.stringify({ cleanup: { data_ext: "json" } }))
  tick("2026-12-26T04:00:00Z")
  assert.match(sent[1], /data_ext/)
})

test("옮기다가 스스로 되돌리면 이유와 다른 것과 되살리지 않은 휴지통 파일을 알리고 다음 틱에 다시 옮기지 않는다", () => {
  put(join(root, "state/launch-history.jsonl"), "{}\n")
  put(join(root, "state/heavy-slot/1.json"), "{}")
  withMoveProbe(
    (step) => {
      if (step === "빈 폴더" && existsSync(join(root, "store.moving"))) put(join(root, "store.moving/records/launch-history.jsonl"), "")
    },
    () => tick(),
  )
  tick()
  assert.equal(sent.length, 1)
  assert.match(sent[0], /^STATE-REVERTED .*이유: .*launch-history\.jsonl: .*줄 1 → 0/)
  assert.match(sent[0], /휴지통\(.*\)으로 옮긴 것\(되살리지 않았다\): heavy-slot/)
  assert.equal(existsSync(join(root, "state/launch-history.jsonl")), true)
  removeHold(root)
  tick()
  assert.match(sent[1], /^STATE-MOVED /)
})

test("읽지 않은 옛 알림은 옮기기 전에 Run 에 넘기고, Run 을 모르는 알림은 미루지 않고 unknown 에 남겨 알린다", () => {
  put(join(root, "state/loop-runs/run_a.json"), JSON.stringify({ run: "run_a", registered_at: "2026-12-24T00:00:00Z" }))
  put(join(root, "state/loop-events/run_a.jsonl"), '{"seq":1,"kind":"K","text":"넘길 알림"}\n')
  put(join(root, "state/loop-events/run_z.jsonl"), '{"seq":1,"kind":"K","text":"모르는 Run"}\n')
  tick()
  assert.match(readFileSync(join(root, "store/unknown/loop-events/run_z.jsonl"), "utf8"), /모르는 Run/)
  assert.equal(existsSync(join(root, "store/unknown/loop-events/run_a.jsonl")), false)
  assert.equal(existsSync(join(root, "store/notices/notice-digest")), true)
  assert.match(sent.join(), /모르는 이름.*loop-events/)
})

test("다음 단계 알림 기록은 머신 폴더가 이 보드를 이어받았을 때만 없앤다", () => {
  const board = join(root, "board.json")
  put(board, "{}")
  put(join(root, "config.json"), JSON.stringify({ finish: { board } }))
  put(join(root, "state/step-ready.json"), '{"notices":{}}')
  tick()
  assert.equal(existsSync(join(root, "store/unknown/step-ready.json")), true)
  local(() => moveState(root, { to: "old", trash: join(top, "trash") }))
  removeHold(root)
  put(join(top, "machine/step-ready.json"), JSON.stringify({ boards: { [board]: { notices: {} } } }))
  tick()
  assert.deepEqual(readLast(root).result!.removed, ["step-ready.json"])
})

test("ORCH_DIR 을 쓰는 저장소는 기본 .orch 에 쌓인 원격 실행 기록도 따로 옮기고, 한쪽이 막혀도 다른 쪽은 옮긴다", () => {
  const custom = join(repo, "custom")
  process.env.ORCH_DIR = custom
  put(join(custom, "state/loop.json"), "{}")
  put(join(root, "state/remote-runs.jsonl"), "{}\n")
  put(join(custom, "state/hooks/merged.lock"), String(process.ppid))
  tick()
  assert.equal(existsSync(join(custom, "state/loop.json")), true)
  assert.equal(existsSync(join(root, "store/records/remote-runs.jsonl")), true)
  rmSync(join(custom, "state/hooks/merged.lock"))
  tick()
  assert.equal(existsSync(join(custom, "store/loop/loop.json")), true)
  assert.equal(sent.length, 2)
})
