// 보드 창 전용 명령 bin/approvals.ts 의 where, self, press 를 본다.
// 프로세스를 띄우지 않는다. 명령은 tests/helpers/in-process.ts 의 inProcess 안에서 모듈을 새로 읽어 이 프로세스에서 돈다.
//   bin/approvals.ts 는 main 을 내보내지 않고 읽힐 때 process.argv 로 한 번 돈다. 그래서 호출마다 쿼리를 바꾼 주소로 다시 읽는다
// orca 는 아래 규칙 가짜가, 저장소 위치를 묻는 git 은 repoGit 이 답한다(`.git` 폴더 하나로 저장소)
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import fs, { existsSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { registerRun, unregisterRun } from "../coordinator/loop.ts"
import { applyAdd, emptyFile } from "../../core/approvals.ts"
import type { ApprovalFile } from "../../core/approvals.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import type { RunOptions, RunResult, Runner } from "../proc.ts"
import { main as approvalPath } from "./board-approvals.ts"

const script = new URL("../../../../../extensions/work-board/bin/approvals.ts", import.meta.url).href
const ORCA = "orca-fake"
// 규칙은 위에서부터 보고, args 에 적은 문자열이 argv 에 모두 든 첫 규칙의 출력과 종료 코드를 낸다. args 가 없는 규칙은 늘 맞는다
type Rule = { args?: string[]; stdout?: string; stderr?: string; code?: number }
// 호출마다 모듈을 새로 읽게 주소 뒤에 붙이는 순번
const loads = { count: 0 }
const envelope = (result: unknown) => JSON.stringify({ ok: true, result })
const workers = (handles: string[] = []) => envelope({ workers: handles.map((agentTerminalHandle) => ({ agentTerminalHandle, dispatchId: "d" })), scope: { source: "all" }, page: {} })

function fixture(rules: Rule[], active = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "approvals-bin-")))
  mkdirSync(join(root, ".git"))
  const calls: { argv: string[] }[] = []
  const fake = { calls: () => calls }
  const runner = (argv: string[], opts: RunOptions, refuse: Runner): RunResult => {
    if (argv[0] !== ORCA) return repoGit(refuse)(argv, opts)
    const args = argv.slice(1)
    calls.push({ argv: args })
    if (args[0] === "repo" && args.includes("list")) return { code: 0, stdout: envelope({ repos: [{ path: root }] }), stderr: "", timedOut: false }
    if (args[0] === "terminal" && args.includes("list")) return { code: 0, stdout: envelope({ terminals: [{ handle: "term_c", agentIdentity: "codex" }] }), stderr: "", timedOut: false }
    if (args.includes("run-list") && !rules.some((r) => r.args?.includes("run-list")))
      return { code: 0, stdout: envelope({ runs: [{ id: "R", coordinator_handle: "term_c" }] }), stderr: "", timedOut: false }
    const rule = rules.find((r) => !r.args || r.args.every((a) => args.includes(a))) ?? {}
    return { code: rule.code ?? 0, stdout: rule.stdout ?? "", stderr: rule.stderr ?? "", timedOut: false }
  }
  const file = join(root, ".orch/state/approvals.json")
  mkdirSync(join(root, ".orch/state"), { recursive: true })
  const initial: ApprovalFile = applyAdd(
    emptyFile(),
    {
      id: "demo",
      title: "제목",
      kind: "post",
      run: "R",
      terminal: "term_c",
      preview: { path: "/p.html", sha256: "x" },
      item: null,
      step: null,
      then: null,
      real: null,
      command: null,
    },
    new Date(),
  ).file
  writeFileSync(file, JSON.stringify(initial))
  const run = async (args: string[], terminal: string | null = "term_c") => {
    const env = { ORCH_DIR: join(root, ".orch"), ORCA, ORCA_TERMINAL_HANDLE: terminal ?? undefined }
    const action = async () => {
      registerRun(root, active ? "R" : "other", null, false, "term_c")
      const argv = process.argv
      process.argv = [argv[0], "approvals.ts", ...args]
      try {
        await import(`${script}?load=${++loads.count}`)
      } finally {
        process.argv = argv
      }
      return Number(process.exitCode ?? 0)
    }
    const done = await inProcess(action, { env, cwd: root, runner })
    assert.deepEqual(done.spawned, [], "가짜가 모르는 명령")
    return { code: done.code, out: done.stdout.trim(), err: done.stderr.trim() }
  }
  return { root, fake, file, run, read: () => JSON.parse(readFileSync(file, "utf8")) as ApprovalFile, clean: () => rmSync(root, { recursive: true, force: true }) }
}

const SENT = envelope({ message: { id: "msg_1" } })
const sends = (f: ReturnType<typeof fixture>) => f.fake.calls().filter((c) => c.argv.includes("send"))

test("where 는 orch 상태 폴더의 승인 파일 경로를 낸다", async () => {
  const f = fixture([{ stdout: workers() }])
  try {
    const r = await f.run(["where", "--repo", f.root])
    assert.equal(r.code, 0, r.err)
    assert.equal(r.out.endsWith("/.orch/state/approvals.json"), true)
    assert.equal((await f.run(["where"])).code, 2)
  } finally {
    f.clean()
  }
})

test("승인 경로를 조회할 저장소가 없으면 사용법과 종료 코드 2를 낸다", async () => {
  const got = await inProcess(() => approvalPath([]))
  assert.equal(got.code, 2)
  assert.equal(got.stdout, "")
  assert.equal(got.stderr, "사용법: board-approvals.ts DIR\n")
})

test("self: 터미널 변수가 없으면 worker 가 아니고, worker 목록에 있으면 true, 조회가 실패하면 null 이다", async () => {
  const none = fixture([{ stdout: workers() }])
  try {
    assert.deepEqual(JSON.parse((await none.run(["self"], null)).out), { terminal: null, worker: false, timeout: false })
  } finally {
    none.clean()
  }
  const coordinator = fixture([{ stdout: workers() }])
  try {
    assert.deepEqual(JSON.parse((await coordinator.run(["self"])).out), { terminal: "term_c", worker: false, timeout: false })
  } finally {
    coordinator.clean()
  }
  const worker = fixture([{ stdout: workers(["term_c"]) }])
  try {
    assert.deepEqual(JSON.parse((await worker.run(["self"])).out), { terminal: "term_c", worker: true, timeout: false })
  } finally {
    worker.clean()
  }
  const broken = fixture([{ code: 1 }])
  try {
    const r = await broken.run(["self"])
    assert.equal(r.code, 0)
    assert.deepEqual(JSON.parse(r.out), { terminal: "term_c", worker: null, timeout: false })
  } finally {
    broken.clean()
  }
})

test("self 는 released 터미널까지 전체를 조회하고, self --live 는 만들어 둔 목록이 있으면 orca 를 부르지 않는다", async () => {
  const old = process.env.ORCH_MACHINE_DIR
  const f = fixture([{ args: ["run-list"], stdout: JSON.stringify({ ok: true, result: { runs: [{ id: "a" }] } }) }, { stdout: workers() }])
  process.env.ORCH_MACHINE_DIR = join(f.root, "machine")
  try {
    for (let i = 0; i < 2; i++) assert.deepEqual(JSON.parse((await f.run(["self", "--live"])).out), { terminal: "term_c", worker: false, timeout: false })
    assert.equal(f.fake.calls().filter((c) => c.argv.includes("run-list")).length, 1)
    await f.run(["self"])
    assert.ok(f.fake.calls().some((c) => c.argv.includes("released")))
  } finally {
    if (old === undefined) delete process.env.ORCH_MACHINE_DIR
    else process.env.ORCH_MACHINE_DIR = old
    f.clean()
  }
})

test("press: 성공하면 PRESS-OK 와 기록과 신호, 지금 버전이 아니면 종료 코드 1 이고 신호가 없다", async () => {
  const f = fixture([{ args: ["send"], stdout: SENT }, { stdout: workers() }])
  try {
    const stale = await f.run(["press", "demo", "9", "approve", "--origin", "person", "--repo", f.root])
    assert.deepEqual({ code: stale.code, err: stale.err }, { code: 1, err: "내용이 바뀌었어요" })
    assert.equal(sends(f).length, 0)
    const ok = await f.run(["press", "demo", "1", "revise", "--note=-제목을 짧게", "--origin", "person", "--repo", f.root])
    assert.deepEqual({ code: ok.code, out: ok.out }, { code: 0, out: "PRESS-OK msg_1" })
    const entry = f.read().entries[0]
    assert.equal(entry.note, "-제목을 짧게")
    assert.equal(entry.press?.origin, "person")
    assert.equal(sends(f).length, 1)
  } finally {
    f.clean()
  }
})

test("press: 잘못된 동작과 버전, origin 누락은 종료 코드 2 다", async () => {
  const f = fixture([{ stdout: workers() }])
  try {
    for (const args of [
      ["press", "demo", "1", "approved", "--origin", "x", "--repo", f.root],
      ["press", "demo", "x", "approve", "--origin", "x", "--repo", f.root],
      ["press", "demo", "0", "approve", "--origin", "x", "--repo", f.root],
      ["press", "demo", "1", "approve", "--repo", f.root],
      ["press", "demo", "1", "approve", "--origin", "x"],
      ["nothing"],
    ])
      assert.equal((await f.run(args)).code, 2, args.join(" "))
    assert.equal(f.read().entries[0].state, "open")
  } finally {
    f.clean()
  }
})

test("창 전용 명령은 빈 이유로 외부 게시를 거절하고 메시지 ID를 돌려준다", async () => {
  const f = fixture([{ args: ["send"], stdout: SENT }, { stdout: workers(["term_w"]) }])
  try {
    const args = ["press", "demo", "1", "decline", "--origin", "person", "--repo", f.root]
    assert.equal((await f.run(args, "term_w")).code, 1)
    assert.equal(sends(f).length, 0)
    assert.deepEqual(await f.run(args), { code: 0, out: "PRESS-OK msg_1", err: "" })
    assert.equal(f.read().entries[0].state, "declined")
    assert.equal(f.read().entries[0].note, null)
    assert.equal((await f.run(args)).code, 1)
    assert.equal(sends(f).length, 1)
  } finally {
    f.clean()
  }
})

test("press: worker 터미널은 종료 코드 1 이고 기록이 그대로다", async () => {
  const f = fixture([{ args: ["send"], stdout: SENT }, { stdout: workers(["term_c"]) }])
  try {
    const r = await f.run(["press", "demo", "1", "approve", "--origin", "person", "--repo", f.root])
    assert.equal(r.code, 1)
    assert.match(r.err, /worker 터미널/)
    assert.equal(f.read().entries[0].state, "open")
  } finally {
    f.clean()
  }
})

test("창에서 직접 누르지 않았거나 필수 원문이 없으면 승인 기록과 신호가 남지 않는다", async () => {
  const f = fixture([{ args: ["send"], stdout: SENT }, { stdout: workers() }])
  try {
    for (const origin of ["plugin", "person"]) {
      const result = await f.run(["press", "demo", "1", "approve", "--origin", origin, "--repo", f.root])
      assert.equal(result.code, 1)
      assert.match(result.err, origin === "plugin" ? /직접/ : /시안|원문|승인 기록/)
    }
    assert.equal(f.read().entries[0].state, "open")
    assert.equal(sends(f).length, 0)
  } finally {
    f.clean()
  }
})

test("창에서 비교한 시안이 변조되면 거절하고 원문을 복원해도 두 창의 첫 답만 보낸다", async () => {
  const { previewSha } = await import("../board/approvals.ts")
  const f = fixture([{ args: ["send"], stdout: SENT }, { stdout: workers() }])
  try {
    const dir = join(f.root, ".orch/previews/demo")
    mkdirSync(dir, { recursive: true })
    const file = join(dir, "body.md")
    const body = "# 변경 전\n배송\n# 변경 후\n당일 배송"
    writeFileSync(file, body)
    const sha = previewSha(file)!
    const data = f.read()
    data.entries[0].preview = { path: file, sha256: sha }
    writeFileSync(f.file, JSON.stringify(data))
    const target = ["--repo", f.root, "--file", f.file]
    const result = await f.run(["preview", "demo", "1", ...target])
    assert.equal(result.code, 0, result.err)
    assert.equal(JSON.parse(result.out).after, "당일 배송")
    const press = (action: string) => f.run(["press", "demo", "1", action, "--origin", "engine", ...target, "--sha", sha])
    writeFileSync(file, "다른 글")
    assert.equal((await press("approve")).code, 1)
    assert.equal(f.read().entries[0].state, "open")
    writeFileSync(file, body)
    const accepted = await press("approve")
    assert.equal(accepted.code, 0, accepted.err)
    assert.equal((await press("decline")).code, 1)
    assert.equal(sends(f).length, 1)
  } finally {
    f.clean()
  }
})

test("다른 메인만 남으면 예전 카드의 답을 기록하거나 보내지 않는다", async () => {
  const f = fixture([{ args: ["send"], stdout: SENT }, { stdout: workers() }], false)
  try {
    const result = await f.run(["press", "demo", "1", "decline", "--origin", "person", "--repo", f.root])
    assert.equal(result.code, 1)
    assert.equal(f.read().entries[0].state, "open")
    assert.equal(sends(f).length, 0)
  } finally {
    f.clean()
  }
})

test("승인 파일 잠금을 얻는 사이 원래 실행이 해제되면 답을 저장하지 않는다", async (t) => {
  const f = fixture([{ args: ["send"], stdout: SENT }, { stdout: workers() }])
  let removed = false
  const read = fs.readFileSync
  const mock = t.mock.method(fs, "readFileSync", function (file, ...args) {
    if (!removed && file === f.file && existsSync(f.file + ".lock")) {
      removed = true
      unregisterRun(f.root, "R")
    }
    return read(file, ...args)
  })
  syncBuiltinESMExports()
  try {
    const result = await f.run(["press", "demo", "1", "decline", "--origin", "person", "--repo", f.root])
    assert.ok(removed)
    assert.equal(result.code, 1)
    assert.equal(f.read().entries[0].state, "open")
    assert.equal(sends(f).length, 0)
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
    f.clean()
  }
})

test("다른 창의 수정 신호는 같은 카드와 누름 번호가 수신함에 있을 때만 전달을 확인한다", async () => {
  const inbox = { args: ["inbox"], stdout: envelope({ messages: [] }) }
  const f = fixture([inbox, { args: ["send"], stdout: SENT }, { stdout: workers() }])
  try {
    const target = ["--repo", f.root, "--file", f.file]
    assert.equal((await f.run(["press", "demo", "1", "revise", "--note=고침", "--origin", "engine", ...target])).code, 0)
    const read = async () => JSON.parse((await f.run(["receipt", "demo", "1", ...target])).out)
    assert.deepEqual(await read(), { confirmed: false })
    const args = sends(f)[0].argv
    const value = (key) => args[args.indexOf(key) + 1]
    inbox.stdout = envelope({ messages: [{ id: "msg_1", type: "status", subject: value("--subject"), from_handle: "human", to_handle: "run:R", payload: value("--payload") }] })
    assert.deepEqual(await read(), { confirmed: true })
    assert.equal(sends(f).length, 1)
  } finally {
    f.clean()
  }
})
