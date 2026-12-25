// 플러그인 갱신 뒤 옛 루프가 새 번들의 루프에게 넘기는 판단(self-update.ts 의 handOver)과, 넘겨받은 루프가 시작할 때의 판단(lifecycle.ts 의 foreground)을 본다.
// 자식 프로세스를 띄우지 않는다(test-speed 스펙 DECISION20). 새 루프는 withHeirSpawn 으로 넣은 가짜다. 가짜는 정해 둔 pid 로 loop.json 을 쓰거나,
// stderr 를 남기고 종료 코드를 내거나, 아무것도 하지 않는다. 신호로 프로세스가 끝나는 것 자체는 운영체제가 맡는다.
// 다시 뜰지 기다릴지(decide)와 바쁜 이유(busyReason)는 loop-self-update.spec.ts 가 본다.
import assert from "node:assert/strict"
import { existsSync, rmSync, writeFileSync, writeSync } from "node:fs"
import { join } from "node:path"
import { describe } from "node:test"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { setTimeout as sleep } from "node:timers/promises"
import { loopStatus, readLoop, writeLoop } from "../lib/coordinator/loop.ts"
import type { LoopState } from "../core/loop.schema.ts"
import type { Runner } from "../lib/proc.ts"
import { HANDOVER_ENV, pendingHeir } from "./self-update.ts"
import { chain, loopCall } from "../../tests/helpers/loop-inproc.ts"
import { fakePs } from "../../tests/helpers/fake-ps.ts"
import {
  digested,
  entry,
  env,
  hand,
  HEIR_PID,
  lines,
  lockFile,
  log,
  oldLoop,
  orca,
  orchFile,
  OTHER_PID,
  type Outcome,
  processTable,
  repo,
  sentNotices,
  takeover,
  text,
  tmp,
  useHandoverWorld,
} from "../../tests/helpers/handover-world.ts"
import { repoGit } from "../../tests/helpers/repo-git.ts"

useHandoverWorld()

describe("옛 루프의 넘기기", () => {
  test("새 루프가 loop.json 을 쓸 때까지 생존을 지키고, 쓰면 잠금을 넘긴 채 Run 마다 LOOP-UPDATED 를 모은다", async () => {
    const during: boolean[] = []
    const pending: (number | null)[] = []
    const { outcome, heirs, timers } = await hand((heir) => {
      // 새 루프가 뜨는 동안: 잠금은 새 루프, loop.json 은 옛 루프다. 그 사이 죽은 루프로 보이면 안 된다
      void (async () => {
        for (let i = 0; i < 3; i += 1) {
          during.push(Number(text(lockFile())) === HEIR_PID && readLoop(repo)?.pid === process.pid && loopStatus(repo, Date.now()).alive)
          pending.push(pendingHeir())
          await sleep(120)
        }
        writeLoop(repo, { ...(readLoop(repo) as LoopState), pid: heir.child.pid, bundle_version: "2.0.0" })
      })()
    })
    assert.equal(outcome, "handed")
    assert.deepEqual(timers, ["stop"], "넘긴 뒤에는 옛 루프의 생존 타이머를 다시 켜지 않는다")
    assert.ok(during.length >= 2 && during.every(Boolean), `넘기는 동안 죽은 루프로 보였다: ${JSON.stringify(during)}`)
    // 넘기는 사이 --stop 이 옛 루프를 끝내면 신호 처리기(lifecycle.ts 의 onSignal)가 이 pid 에 TERM 을 보낸다
    assert.deepEqual(pending, [HEIR_PID, HEIR_PID, HEIR_PID])
    assert.equal(pendingHeir(), null)
    assert.equal(Number(text(lockFile())), HEIR_PID)
    assert.equal(lines("LOOP-HANDOVER").length, 1)
    assert.match(lines("LOOP-HANDOVER")[0], new RegExp(`^LOOP-HANDOVER ${HEIR_PID} 1\\.0\\.0 2\\.0\\.0$`))
    // 새 루프의 명령줄과 넘기는 값(번들 사이 계약)
    const [heir] = heirs
    assert.deepEqual(heir.argv.slice(1), ["--disable-warning=ExperimentalWarning", entry(), "--repo", repo, "--run", "r1", "--foreground"])
    assert.equal(heir.argv[0], process.execPath)
    assert.deepEqual(JSON.parse(String(heir.env[HANDOVER_ENV])), { from: process.pid, had_runs: true })
    assert.deepEqual(JSON.parse(String(heir.env.ORCH_LOOP_BOUND)), { run: null })
    assert.deepEqual(sentNotices("LOOP-UPDATED"), [], "LOOP-UPDATED 는 코디네이터를 깨우지 않고 DIGEST 로 모은다")
    assert.deepEqual(sentNotices("LOOP-DEAD"), [])
    for (const run of ["r1", "r2"]) {
      const items = digested(run, "LOOP-UPDATED")
      assert.equal(items.length, 1, `${run} 에 LOOP-UPDATED 를 한 번 모은다`)
      assert.match(items[0].text, /repo 루프: 1\.0\.0 → 2\.0\.0/)
    }
    assert.equal(existsSync(orchFile("state", "handover.err")), false)
  })

  test("새 루프가 종료 코드로 끝나면 잠금을 되찾고 Run 마다 한 번 알린다", async () => {
    const { outcome, timers, state } = await hand((heir) => heir.child.emit("exit", 1, null))
    assert.equal(outcome, "failed")
    assert.equal(Number(text(lockFile())), process.pid)
    assert.equal(readLoop(repo)?.pid, process.pid)
    assert.equal(readLoop(repo)?.bundle_version, state.bundle_version)
    assert.deepEqual(timers, ["stop", "start"], "되찾으면 생존 타이머를 다시 켠다")
    const sent = sentNotices("LOOP-UPDATE-FAIL")
    assert.equal(sent.length, 2)
    for (const row of sent) assert.match(row.text, /종료 코드 1/)
    assert.equal(lines("LOOP-UPDATE-FAIL").length, 1)
    assert.equal(pendingHeir(), null)
  })

  test("실패하면 새 루프 stderr 의 마지막 원인 줄만 알림과 로그에 붙이고 캡처 파일을 지운다", async () => {
    const { outcome } = await hand((heir) => {
      writeSync(heir.stderrFd, "앞줄\norch-loop: 지운 절이 있다\n(node:9) Warning: skip\n    at ignored\n")
      heir.child.emit("exit", 2, null)
    })
    assert.equal(outcome, "failed")
    for (const row of sentNotices("LOOP-UPDATE-FAIL")) {
      assert.match(row.text, /종료 코드 2: orch-loop: 지운 절이 있다/)
      assert.equal(row.text.includes("앞줄"), false)
      assert.equal(row.text.includes("at ignored"), false)
      assert.equal(row.text.includes("Warning: skip"), false)
    }
    assert.match(log(), /LOOP-UPDATE-FAIL .*종료 코드 2: orch-loop: 지운 절이 있다/)
    assert.equal(existsSync(orchFile("state", "handover.err")), false)
  })

  test("진입점이 없으면 새 루프를 띄우지 않고 옛 루프가 계속 돈다", async () => {
    const { outcome, heirs } = await hand(() => assert.fail("띄우지 않아야 한다"), { entry: join(tmp, "missing", "orch-loop.ts") })
    assert.equal(outcome, "failed")
    assert.deepEqual(heirs, [])
    assert.equal(Number(text(lockFile())), process.pid)
    assert.match(sentNotices("LOOP-UPDATE-FAIL")[0].text, /진입점이 없다/)
  })

  test("시작 대기 한도 안에 loop.json 을 쓰지 않으면 새 루프를 끝내고 잠금을 되찾는다", async () => {
    const { outcome } = await hand(() => undefined, { waitMs: 300 })
    assert.equal(outcome, "failed")
    assert.equal(Number(text(lockFile())), process.pid)
    assert.match(sentNotices("LOOP-UPDATE-FAIL")[0].text, /0\.3초 안에 loop\.json 을 쓰지 않았다/)
  })

  test("띄우지 못하면 그 이유로 알린다", async () => {
    const { outcome } = await hand((heir) => heir.child.emit("error", new Error("EACCES")))
    assert.equal(outcome, "failed")
    assert.match(sentNotices("LOOP-UPDATE-FAIL")[0].text, /띄우지 못했다: EACCES/)
  })
})

describe("넘기는 사이 다른 루프가 잠금을 얻으면", () => {
  function assertUntouched(outcome: Outcome, timers: string[]): void {
    assert.equal(outcome, "lost")
    assert.equal(text(lockFile()), String(OTHER_PID))
    assert.equal(readLoop(repo)?.pid, OTHER_PID)
    assert.equal(readLoop(repo)?.bundle_version, "3.0.0")
    assert.deepEqual(timers, ["stop"])
    assert.deepEqual(lines("LOOP-HANDOVER-LOST"), [`LOOP-HANDOVER-LOST ${OTHER_PID}`])
    assert.deepEqual(sentNotices("LOOP-UPDATE-FAIL"), [])
    assert.equal(pendingHeir(), null)
    assert.equal(existsSync(orchFile("state", "handover.err")), false)
  }

  test("띄우기 전이면 새 루프를 띄우지 않고 남의 잠금과 상태를 그대로 둔다", async (t) => {
    const { signals } = processTable(t)
    const { outcome, heirs, timers } = await hand(() => undefined, { before: takeover, waitMs: 300 })
    assert.deepEqual(heirs, [])
    assert.deepEqual(signals, [])
    assertUntouched(outcome, timers)
  })

  test("띄운 직후면 새 루프만 끝내고 남의 잠금과 상태를 그대로 둔다", async (t) => {
    const { signals, heirAlive } = processTable(t)
    const { outcome, heirs, timers } = await hand(() => undefined, { spawned: takeover, waitMs: 300 })
    assert.equal(heirs.length, 1)
    assert.deepEqual(signals, [[HEIR_PID, "SIGTERM"]])
    assert.equal(heirAlive(), false)
    assertUntouched(outcome, timers)
  })

  test("잠금이 없거나 루프가 아닌 pid 가 적혀 있으면 잃은 것으로 보지 않고 넘긴다", async () => {
    for (const before of [() => rmSync(lockFile()), () => writeFileSync(lockFile(), String(OTHER_PID + 1))]) {
      const { outcome } = await hand((heir) => writeLoop(repo, { ...(readLoop(repo) as LoopState), pid: heir.child.pid }), { before })
      assert.equal(outcome, "handed")
      assert.equal(Number(text(lockFile())), HEIR_PID)
    }
  })
})

describe("넘겨받은 루프의 시작", () => {
  // 옛 루프가 잠금을 이 프로세스(넘겨받는 루프)의 pid 로 바꿔 둔 뒤다
  async function heirOnce(): Promise<LoopState> {
    oldLoop()
    writeFileSync(lockFile(), String(process.pid))
    const r = await loopCall(["--repo", repo, "--run", "r1", "--foreground", "--once"], {
      env: {
        ...env,
        [HANDOVER_ENV]: JSON.stringify({ from: 999_999, had_runs: true }),
        ORCH_LOOP_BOUND: JSON.stringify({ run: null }),
        CLEANUP_SWEEP: join(tmp, "noop.ts"),
        BOARD_SYNC: join(tmp, "noop.ts"),
        GH: join(tmp, "no-gh"),
        CODEX_BIN: join(tmp, "no-codex"),
        ORCH_PLUGIN_UPDATE_HOME: join(tmp, "claude"),
        ORCA_CLAUDE_PROFILES: join(tmp, "profiles"),
        ORCH_PLUGIN_UPDATE_STATE_DIR: join(tmp, "plugin-update-state"),
      },
      cwd: tmp,
      // 틱은 결과 줄만 낸다. 이 테스트는 시작할 때의 등록과 명의만 본다.
      // 정리, 보드 동기화, 설정 참고 파일 생성기(node)는 0 으로 끝나고, 옛 대기 프로세스 목록(ps -axo)은 비었다
      tick: async () => ({ code: 0, stdout: `${JSON.stringify({ tick_at: new Date().toISOString(), errors: {} })}\n`, stderr: "", timedOut: false }),
      runner: chain(
        orca.runner,
        (refuse: Runner) => (argv, opts) =>
          argv[0] === process.execPath || (argv[0] === "ps" && !argv.includes("-p")) ? { code: 0, stdout: "", stderr: "", timedOut: false } : fakePs(repoGit(refuse))(argv, opts),
      ),
    })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.deepEqual(r.spawned, [], "모르는 명령을 띄우려 했다")
    return readLoop(repo) as LoopState
  }

  test("Run 전부와 명의를 이어받고 자기 Run 을 다시 등록하지 않는다", async () => {
    const state = await heirOnce()
    assert.equal(state.pid, process.pid)
    assert.deepEqual(state.runs, ["r1", "r2"])
    assert.equal(state.bound_run, null)
  })

  test("넘기는 사이 뺀 Run 은 다시 등록하지 않는다", async () => {
    rmSync(orchFile("state", "loop-runs", "r1.json"))
    const state = await heirOnce()
    assert.deepEqual(state.runs, ["r2"])
    assert.equal(existsSync(orchFile("state", "loop-runs", "r1.json")), false)
  })
})
