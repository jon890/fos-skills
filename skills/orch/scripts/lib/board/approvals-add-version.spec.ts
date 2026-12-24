// orch board approval add --version 을 본다. 최신 카드가 그 버전이고 거절, 취소, 고쳐 달라는 답이 없을 때만 새 카드를 더한다.
// 명령의 main 을 부르고 Orca 와 저장소 위치를 묻는 git 은 가짜가 답한다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import { main } from "../../board/board-approval.ts"
import { applyCancel, applyPress, type ApprovalFile } from "../../core/approvals.ts"
import { latestRefusal } from "./approvals.ts"

const ORCA = "fake-orca"
const WORKERS = { code: 0, stdout: JSON.stringify({ ok: true, result: { workers: [], scope: { source: "all" }, page: {} } }), stderr: "", timedOut: false }

function fixture() {
  const root = tempDir("approval-add-version-")
  mkdirSync(join(root, ".git"))
  mkdirSync(join(root, ".orch/previews/demo"), { recursive: true })
  const preview = join(root, ".orch/previews/demo/preview.html")
  writeFileSync(preview, '<html><head><meta name="generator" content="content-preview"></head></html>')
  const file = join(root, ".orch/state/approvals.json")
  const read = () => JSON.parse(readFileSync(file, "utf8")) as ApprovalFile
  const run = async (args: string[]) => {
    const got = await inProcess(() => main([...args, "--repo", root]), {
      cwd: root,
      env: { ORCH_DIR: join(root, ".orch"), ORCA, ORCA_TERMINAL_HANDLE: "term_c" },
      runner: (argv, opts, refuse) => (argv[0] === ORCA ? WORKERS : repoGit(refuse)(argv, opts)),
    })
    return { code: got.code, out: got.stdout.trim(), err: got.stderr.trim() }
  }
  const add = (extra: string[] = []) => run(["add", "demo", "--title", "제목", "--kind", "post", "--preview", preview, "--run", "R", "--replace", ...extra])
  const press = (version: number, action: "approve" | "decline" | "revise") => {
    const next = applyPress(read(), { id: "demo", version, action, terminal: null, origin: "person", nonce: "n", note: "이유" }, new Date())
    assert.ok("file" in next)
    writeFileSync(file, JSON.stringify(next.file))
  }
  const cancel = () => {
    const next = applyCancel(read(), "demo", null, new Date())
    assert.ok("file" in next)
    writeFileSync(file, JSON.stringify(next.file))
  }
  return { root, file, read, run, add, press, cancel }
}

test("add --version 은 최신 카드가 그 버전일 때만 새 카드를 더하고, 아니면 이유와 종료 코드 3 을 내고 파일은 그대로 둔다", async () => {
  const f = fixture()
  assert.deepEqual(await f.add(["--version", "1"]), { code: 3, out: "APPROVAL-STALE demo 기록 없음", err: "" })
  assert.equal((await f.add()).out, "APPROVAL-ADD demo post 1")
  assert.deepEqual(await f.add(["--version", "1"]), { code: 0, out: "APPROVAL-ADD demo post 2 replaced", err: "" })
  const before = readFileSync(f.file, "utf8")
  assert.deepEqual(await f.add(["--version", "1"]), { code: 3, out: "APPROVAL-STALE demo 최신 카드는 v2 다", err: "" })
  assert.equal(readFileSync(f.file, "utf8"), before)
})

for (const [answer, reason] of [
  ["decline", "보내지 않음"],
  ["revise", "고쳐 달라"],
  ["cancel", "취소됨"],
] as const) {
  test(`${reason} 으로 답한 카드는 add --version 으로 바꾸지 않고, 옵션이 없으면 지금처럼 새 카드를 더한다`, async () => {
    const f = fixture()
    await f.add()
    if (answer === "cancel") f.cancel()
    else f.press(1, answer)
    assert.deepEqual(await f.add(["--version", "1"]), { code: 3, out: `APPROVAL-STALE demo v1 에 이미 답했다: ${reason}`, err: "" })
    assert.equal(f.read().entries.length, 1)
    assert.equal((await f.add()).out, "APPROVAL-ADD demo post 2")
  })
}

test("승인한 카드는 add --version 으로도 새 카드로 바꿔 다시 승인받을 수 있다", async () => {
  const f = fixture()
  await f.add()
  f.press(1, "approve")
  assert.equal((await f.add(["--version", "1"])).out, "APPROVAL-ADD demo post 2")
  assert.equal(latestRefusal(f.read(), "demo", 2), null)
})

test("add --version 은 양의 정수만 받는다", async () => {
  const f = fixture()
  assert.equal((await f.add(["--version", "0"])).code, 2)
})

test("깨진 승인 파일을 옮긴 뒤 조건이 맞지 않아도 다음 카드의 버전이 옛 번호와 겹치지 않는다", async () => {
  const f = fixture()
  await f.add()
  writeFileSync(f.file, "{")
  assert.equal((await f.add(["--version", "1"])).code, 3)
  assert.equal(readdirSync(join(f.root, ".orch/state")).filter((name) => name.includes(".broken-")).length, 1)
  await f.add()
  assert.ok(f.read().entries[0].version > 1)
})
