// orch-followup.ts(orch followup list, done)를 임시 저장소와 가짜 마무리로 본다. Orca 와 GitHub 에는 닿지 않는다.
// 프로세스를 띄우지 않는다. main 을 in-process.ts 의 inProcess 로 부르고, 저장소 위치를 묻는 git 은 repo-git.ts 의 가짜가 답한다.
// 마무리(finish-pr)를 분리 실행으로 띄우는 것은 lib/proc.ts 의 withDetached 로 바꿔 넣어 받은 명령줄만 적는다(launches).
// 새 세션으로 떨어져 도는 것은 운영체제가 맡는다. 도는 마무리는 실행권에 적힌 pid 에 process.kill(pid, 0) 과 ps 를 가짜로 답해 정한다.
// 보드 기본 위치를 찾는 git(modules/work-board/path.ts)은 withGitTop 으로 같은 저장소를 답해 사용자의 홈 보드를 쓰지 않게 한다.
// 진입점(bin/orch.ts)이 `orch followup list`, `orch followup done` 을 이 스크립트로 푸는지 함수로 본다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { main as orch } from "../../bin/orch.ts"
import { freshReference, throughEntry } from "../../tests/helpers/entry-start.ts"
import { fakeCommand, fakePs } from "../../tests/helpers/fake-ps.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { repoRunner, repoTop } from "../../tests/helpers/repo-git.ts"
import { withGitTop } from "../../../../modules/work-board/path.ts"
import { withDetached } from "../lib/proc.ts"
import { main } from "./orch-followup.ts"

// 살아 있는 것으로 답할 가짜 마무리의 pid
const RUNNING = 4242
// 끝난 항목은 DONE_KEEP_DAYS 가 지나면 지워지므로, 고정 날짜를 쓰면 그날이 지난 뒤 테스트가 깨진다. 한 시간 전으로 둔다
const HOUR_AGO = new Date(Date.now() - 60 * 60 * 1000).toISOString()

type Ctx = { repo: string; finish: string; launches: string[][]; run: (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }> }

function setup(t: TestContext): Ctx {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "orch-followup-")))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const repo = join(tmp, "repo")
  mkdirSync(join(repo, ".git"), { recursive: true })
  const finish = join(tmp, "finish.py")
  // 가짜 pid 표: RUNNING 만 살아 있다. 신호 0 이 아닌 호출은 진짜로 넘긴다
  const kill = process.kill.bind(process)
  t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
    if (signal !== 0) return kill(pid, signal)
    if (pid === RUNNING) return true
    throw Object.assign(new Error(`kill ESRCH ${pid}`), { code: "ESRCH" })
  })
  const launches: string[][] = []
  const env = { FINISH_PR: finish, ORCH_DIR: undefined, ORCH_OUTPUT: undefined }
  const item = (pr: number, extra: Record<string, unknown> = {}) => ({
    pr,
    title: `t${pr}`,
    text: `smoke ${pr}`,
    merge_commit: "a".repeat(40),
    deploy: "success",
    added_at: HOUR_AGO,
    notified_at: null,
    done_at: null,
    note: null,
    ...extra,
  })
  mkdirSync(join(repo, ".orch", "state"), { recursive: true })
  writeFileSync(join(repo, ".orch", "state", "followups.json"), JSON.stringify({ items: [item(787), item(789, { done_at: HOUR_AGO })] }))
  return {
    repo,
    finish,
    launches,
    run: async (args) => {
      // 메인 코디네이터 확인은 이 테스트의 범위가 아니라 --not-main 으로 넘긴다
      const done = await inProcess(
        () =>
          withDetached(
            async (argv) => {
              launches.push(argv)
              return { ok: true, pid: 9999 }
            },
            () =>
              withGitTop(
                (cwd) => repoTop(cwd) ?? "",
                () => main([...args, "--repo", repo]),
              ),
          ),
        { env, cwd: tmp, runner: (argv, opts, refuse) => fakePs((a, o) => repoRunner(a, o ?? {}, refuse))(argv, opts) },
      )
      return { code: done.code, stdout: done.stdout, stderr: done.stderr }
    },
  }
}

// 띄운 마무리의 인자. 확장자가 .py 라 python3 로 띄운다(lib/proc.ts 의 scriptCommand)
function finishArgs(c: Ctx): string[] {
  return c.launches.map((argv) => {
    assert.deepEqual(argv.slice(0, 2), ["python3", c.finish])
    return `finish ${argv.slice(2).join(" ")}`
  })
}

// 그 PR 의 마무리 실행권. identity 를 주지 않으면 fakePs 가 답하는 그 pid 의 값이다
function claim(c: Ctx, pid: number, identity = `Mon Dec 14 00:00:00 2026 ${fakeCommand(pid)}`): void {
  const dir = join(c.repo, ".orch", "state", "pr-claims", "finish-787")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "owner"), JSON.stringify({ pid, identity, token: "t", at: HOUR_AGO, note: "finish" }))
}

const saved = (c: Ctx) => JSON.parse(readFileSync(join(c.repo, ".orch", "state", "followups.json"), "utf8")).items

test("list 는 끝나지 않은 항목만, --all 은 끝난 항목도 낸다", async (t) => {
  const c = setup(t)
  assert.deepEqual((await c.run(["list"])).stdout.trim().split("\n"), ["FOLLOWUP #787 배포 확인 smoke 787. 다음: 배포 환경에서 확인한 뒤 orch followup done 787"])
  assert.deepEqual((await c.run(["list", "--all"])).stdout.trim().split("\n"), [
    "FOLLOWUP #787 배포 확인 smoke 787. 다음: 배포 환경에서 확인한 뒤 orch followup done 787",
    "FOLLOWUP #789 끝남 smoke 789",
  ])
})

test("done 은 항목을 끝내고 그 PR 의 마무리를 다시 띄운다", async (t) => {
  const c = setup(t)
  const r = await c.run(["done", "787", "--note", "운영 smoke 통과", "--run", "run_1", "--not-main", "테스트"])
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /^FOLLOWUP-DONE #787$/m)
  assert.match(r.stdout, /^FINISH-STARTED 787 .*finish-787\.out$/m)
  const item = saved(c).find((one: { pr: number }) => one.pr === 787)
  assert.ok(item.done_at)
  assert.equal(item.note, "운영 smoke 통과")
  assert.match(finishArgs(c).join("\n"), /^finish 787 --repo \S+ --pid-file \S+finish-787\.pid --run run_1 --not-main 테스트$/m)
})

test("같은 PR 의 마무리가 돌고 있으면 띄우지 않고 다시 돌기 표시를 남긴다", async (t) => {
  const c = setup(t)
  const pidFile = join(c.repo, ".orch", "queue", "finish-787.pid")
  mkdirSync(join(c.repo, ".orch", "queue"), { recursive: true })
  writeFileSync(pidFile, String(RUNNING))
  claim(c, RUNNING)
  const r = await c.run(["done", "787", "--not-main", "테스트"])
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /^FINISH-RUNNING 787 /m)
  // 도는 마무리가 끝날 때 이 표시를 보고 한 번 더 돈다(finish-pr.spec.ts)
  assert.equal(existsSync(join(c.repo, ".orch", "state", "finish-rerun", "787")), true)
  assert.deepEqual(c.launches, [])
})

test("강제로 끝난 마무리의 pid 를 다른 프로세스가 받았으면 마무리를 다시 띄운다", async (t) => {
  const c = setup(t)
  mkdirSync(join(c.repo, ".orch", "queue"), { recursive: true })
  writeFileSync(join(c.repo, ".orch", "queue", "finish-787.pid"), String(RUNNING))
  claim(c, RUNNING, "Sun Dec 13 00:00:00 2026 node finish-pr.ts 787")
  const r = await c.run(["done", "787", "--not-main", "테스트"])
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /^FINISH-STARTED 787 /m)
  assert.equal(c.launches.length, 1)
})

test("처음 마무리가 다른 pid 파일을 썼으면 그 파일로 도는 마무리를 알아보고, 죽었으면 그 옆에 로그를 쓴다", async (t) => {
  const c = setup(t)
  const logDir = join(c.repo, "other-logs")
  mkdirSync(logDir)
  const pidFile = join(logDir, "finish-787.pid")
  const file = join(c.repo, ".orch", "state", "followups.json")
  writeFileSync(file, JSON.stringify({ items: saved(c).map((one: { pr: number }) => (one.pr === 787 ? { ...one, pid_file: pidFile } : one)) }))
  writeFileSync(pidFile, String(RUNNING))
  claim(c, RUNNING)
  const running = await c.run(["done", "787", "--no-finish", "--not-main", "테스트"])
  assert.equal(running.code, 0, running.stdout + running.stderr)
  // 끝난 항목을 다시 끝내도 마무리는 다시 띄울 수 있다. 도는 마무리를 알아봐야 둘이 함께 돌지 않는다
  const again = await c.run(["done", "787", "--not-main", "테스트"])
  assert.match(again.stdout, new RegExp(`^FINISH-RUNNING 787 ${pidFile}$`, "m"))
  assert.deepEqual(c.launches, [])
  // 도는 마무리가 강제로 끝났다. 실행권에 적힌 pid 가 더는 살아 있지 않다
  writeFileSync(pidFile, "4243")
  claim(c, 4243)
  const started = await c.run(["done", "787", "--not-main", "테스트"])
  assert.match(started.stdout, new RegExp(`^FINISH-STARTED 787 ${join(logDir, "finish-787.out")}$`, "m"))
  assert.match(finishArgs(c).join("\n"), new RegExp(`--pid-file ${pidFile} `))
})

test("done 은 연결 정보를 저장하기 전에 만든 별도 보드 항목을 끝내고 처음 마무리 옵션을 유지한다", async (t) => {
  const c = setup(t)
  const board = join(c.repo, "boards", "team.json")
  mkdirSync(join(c.repo, "boards"), { recursive: true })
  const legacy = { id: "followup-787", title: "배포 뒤 확인 #787", status: "wait", details: [{ text: "smoke 787", done: false }] }
  const parent = { id: "feature", pr: "#787", status: "wait" }
  writeFileSync(board, JSON.stringify({ items: [legacy, parent] }))
  const file = join(c.repo, ".orch", "state", "followups.json")
  const items = JSON.parse(readFileSync(file, "utf8")).items
  items[0].finish_args = ["--run", "run_first", "--board", board, "--complete"]
  writeFileSync(file, JSON.stringify({ items }))
  const r = await c.run(["done", "787", "--not-main", "테스트"])
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.doesNotMatch(r.stdout, /FOLLOWUP-BOARD-FAIL/)
  const [completed, ...others] = JSON.parse(readFileSync(board, "utf8")).items
  assert.equal(completed.status, "done")
  assert.equal(completed.id, legacy.id)
  assert.equal(completed.title, legacy.title)
  assert.deepEqual(completed.details, legacy.details)
  assert.deepEqual(others, [parent])
  assert.match(finishArgs(c).join("\n"), new RegExp(`^finish 787 --repo \\S+ --pid-file \\S+ --run run_first --board ${board} --complete --not-main 테스트$`, "m"))
})

test("done 은 연결된 보드에서 해당 PR 의 단계만 끝낸다", async (t) => {
  const c = setup(t)
  const board = join(c.repo, "board.json")
  const steps = [
    { text: "1. [wait] 배포 뒤 확인 (PR 787) · smoke 787", done: false },
    { text: "2. [wait] 배포 뒤 확인 (PR 789) · smoke 789", done: false },
  ]
  writeFileSync(board, JSON.stringify({ items: [{ id: "feature", status: "doing", next: steps }] }))
  const file = join(c.repo, ".orch", "state", "followups.json")
  const items = saved(c)
  items[0].finish_args = ["--board", board]
  items[0].board_item = "feature"
  writeFileSync(file, JSON.stringify({ items }))
  for (const expected of ["FOLLOWUP-DONE #787", "FOLLOWUP-ALREADY #787"]) {
    const r = await c.run(["done", "787", "--no-finish", "--not-main", "테스트"])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.equal(r.stdout.trim(), expected)
  }
  const [row, ...rest] = JSON.parse(readFileSync(board, "utf8")).items
  assert.deepEqual(rest, [])
  assert.equal(row.id, "feature")
  assert.equal(row.status, "doing")
  assert.deepEqual(row.next, [{ ...steps[0], done: true }, steps[1]])
})

test("done 에 --run 을 주면 처음 마무리의 --run 대신 그 값을 준다", async (t) => {
  const c = setup(t)
  const file = join(c.repo, ".orch", "state", "followups.json")
  const items = JSON.parse(readFileSync(file, "utf8")).items
  items[0].finish_args = ["--run", "run_first", "--intermediate"]
  writeFileSync(file, JSON.stringify({ items }))
  assert.equal((await c.run(["done", "787", "--run", "run_2", "--not-main", "테스트"])).code, 0)
  assert.match(finishArgs(c).join("\n"), /^finish 787 --repo \S+ --pid-file \S+ --intermediate --run run_2 --not-main 테스트$/m)
})

test("같은 PR 의 마무리가 없으면 다시 돌기 표시를 둔 채 새로 띄운다", async (t) => {
  const c = setup(t)
  const r = await c.run(["done", "787", "--not-main", "테스트"])
  assert.match(r.stdout, /^FINISH-STARTED 787 /m)
  assert.equal(c.launches.length, 1)
  // 표시는 띄운 마무리가 실행권을 잡으면 지운다. 끝나던 마무리가 아직 쥐고 있어 잡지 못하면 그 마무리가 놓은 뒤 가져간다(finish-claim.spec.ts)
  assert.equal(existsSync(join(c.repo, ".orch", "state", "finish-rerun", "787")), true)
})

test("--no-finish 면 마무리를 띄우지 않고, 이미 끝난 항목은 ALREADY, 없는 항목은 MISSING 과 1 이다", async (t) => {
  const c = setup(t)
  const done = await c.run(["done", "787", "--no-finish", "--not-main", "테스트"])
  assert.equal(done.code, 0, done.stdout + done.stderr)
  assert.doesNotMatch(done.stdout, /FINISH-/)
  assert.match((await c.run(["done", "789", "--no-finish", "--not-main", "테스트"])).stdout, /^FOLLOWUP-ALREADY #789$/m)
  const missing = await c.run(["done", "1", "--not-main", "테스트"])
  assert.equal(missing.code, 1)
  assert.match(missing.stdout, /^FOLLOWUP-MISSING #1\. 다음: /m)
  assert.deepEqual(c.launches, [])
})

for (const [name, suffix, reason, next] of [
  ["기록이 깨졌으면", "", "후속 검증 파일을 읽지 못했다", "JSON 으로 읽히게 고친 뒤"],
  ["옮겨 둔 깨진 기록이 있으면", ".broken-2026-12-20T00-00-00-000Z", "깨진 후속 검증 파일이 남아 있다", "followups.json 의 items 에 합치고"],
])
  for (const args of [["list"], ["list", "--all"], ["done", "787", "--not-main", "테스트"]])
    test(`${name} ${args.join(" ")} 는 할 일이 없다고 답하지 않고 경로와 되살리는 법을 알리며 1 로 끝나고, 되살리면 이어 간다`, async (t) => {
      const c = setup(t)
      const dir = join(c.repo, ".orch", "state")
      const file = join(dir, "followups.json")
      const healthy = readFileSync(file, "utf8")
      rmSync(file)
      writeFileSync(`${file}${suffix}`, "{")
      const files = () => readdirSync(dir).filter((one) => one.startsWith("followups.json"))
      const r = await c.run(args)
      assert.equal(r.code, 1, r.stdout + r.stderr)
      assert.doesNotMatch(r.stdout, /FOLLOWUP-(NONE|MISSING|DONE)/)
      assert.ok(r.stdout.startsWith(`FOLLOWUP-BROKEN ${reason}: ${file}${suffix}`), r.stdout)
      assert.ok(r.stdout.split(". 다음: ")[1]?.includes(next), r.stdout)
      assert.equal(r.stdout.trim().split("\n").length, 1)
      assert.deepEqual(files(), [`followups.json${suffix}`], "기록을 옮기지 않는다")
      assert.equal(readFileSync(`${file}${suffix}`, "utf8"), "{", "기록을 고치지 않는다")
      assert.deepEqual(c.launches, [])
      rmSync(`${file}${suffix}`)
      writeFileSync(file, healthy)
      const again = await c.run(args)
      assert.equal(again.code, 0, again.stdout + again.stderr)
      assert.match(again.stdout, args[0] === "list" ? /^FOLLOWUP #787 / : /^FOLLOWUP-DONE #787$/m)
    })

test("기록 파일이 없으면 list 는 NONE 과 0, done 은 MISSING 과 1 이다", async (t) => {
  const c = setup(t)
  rmSync(join(c.repo, ".orch", "state", "followups.json"))
  const list = await c.run(["list"])
  assert.deepEqual([list.code, list.stdout.trim()], [0, "FOLLOWUP-NONE"])
  const done = await c.run(["done", "787", "--not-main", "테스트"])
  assert.equal(done.code, 1)
  assert.match(done.stdout, /^FOLLOWUP-MISSING #787\. 다음: /)
})

test("PR 번호가 없거나 모르는 동작이면 사용법 오류다", async (t) => {
  const c = setup(t)
  assert.equal((await c.run(["done"])).code, 2)
  assert.equal((await c.run(["remove", "787"])).code, 2)
})

test("진입점이 orch followup list, done 을 이 스크립트에 같은 인자로 넘긴다", async (t) => {
  const c = setup(t)
  // orch 루트의 설정 참고 파일을 지금 번들 것으로 두어 진입점이 생성기를 자식 프로세스로 띄우지 않게 한다
  freshReference(join(c.repo, ".orch"))
  // 진입점은 동작 바로 뒤에 작업 폴더 저장소(--repo)를 채운다
  const routed = (r: Awaited<ReturnType<typeof throughEntry>>) => {
    assert.equal(r.code, 0, r.stderr)
    return r.started.map((s) => [s.script, s.args])
  }
  const script = "followup/orch-followup.ts"
  assert.deepEqual(routed(await throughEntry((start) => orch(["followup", "list", "--all"], start), c.repo, repoRunner)), [[script, ["list", "--repo", c.repo, "--all"]]])
  assert.deepEqual(routed(await throughEntry((start) => orch(["followup", "done", "787", "--note", "확인", "--no-finish"], start), c.repo, repoRunner)), [
    [script, ["done", "--repo", c.repo, "787", "--note", "확인", "--no-finish"]],
  ])
})
