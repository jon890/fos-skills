// 정리하지 않았거나 값이 빠진 저장소를 한 번에 찾는지 본다. Orca 와 git 은 가짜이고 프로세스를 띄우지 않는다.
// 스펙: docs/features/orch/common-rules-from-skill/spec.md 의 REQ6.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, test } from "node:test"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { main as entry } from "../../bin/orch.ts"
import { startScript } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { withInprocReference } from "../../tests/helpers/reference-inproc.ts"
import { ownMark } from "../lib/spec/common-document.ts"

const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test("저장소의 옛 범위 문장을 줄 번호로 알리고 코드 블록의 예시는 건너뛴다", async () => {
  const w = world()
  const root = w.add("old-scope", GOOD, `${ownMark()}\n- 지시서 범위를 넘는 변경은 묻는다.\n\n\`\`\`md\n- 지시서 범위 밖의 파일은 고치지 않는다.\n\`\`\`\n`)
  const r = await w.run(["--repo", root])
  assert.equal(r.code, 1, r.err)
  assert.equal(r.rows.length, 1)
  assert.ok(r.rows[0].startsWith(`COMMON-SCOPE ${root} ${join(root, ".orch/specs/spec-common.md")}:2 다음:`), r.rows[0])
})

const GOOD = { finish: { base_branch: "main" }, worker: { common: { verify_command: "npm test", format_command: false } } }
const NO_VALUES = { finish: { base_branch: "main" } }

function world() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "common-check-")))
  made.push(root)
  const git = new MemoryGit()
  const repos: string[] = []
  const add = (name: string, config: unknown, common?: string) => {
    const dir = join(root, name)
    mkdirSync(dir)
    assert.equal(git.run(["init", "-q", "-b", "main", dir], { cwd: root }).code, 0)
    repos.push(dir)
    if (config !== undefined || common !== undefined) mkdirSync(join(dir, ".orch", "specs"), { recursive: true })
    if (config !== undefined) writeFileSync(join(dir, ".orch", "config.json"), typeof config === "string" ? config : JSON.stringify(config))
    if (common !== undefined) writeFileSync(join(dir, ".orch", "specs", "spec-common.md"), common)
    return dir
  }
  const files = () =>
    (readdirSync(root, { recursive: true }) as string[])
      .map((name) => join(root, name))
      .filter((file) => statSync(file).isFile())
      .sort()
      .map((file) => [file, statSync(file).mtimeMs, readFileSync(file, "utf8")])
  const run = async (args: string[] = [], listed: unknown = { ok: true, result: { repos: repos.map((path) => ({ path })) } }) => {
    const done = await withInprocReference(() =>
      inProcess(() => entry(["spec", "common-check", ...args], startScript), {
        cwd: repos[0],
        env: {
          ORCA: "fake-orca",
          ORCH_DIR: undefined,
          ORCH_CONTEXT: undefined,
          ORCH_ENTRY_HOP: undefined,
          ORCH_OUTPUT: undefined,
          ORCH_SCRIPTS_DIR: new URL("..", import.meta.url).pathname.replace(/\/$/, ""),
        },
        runner: (argv, opts, refuse) => {
          if (argv[0] === "git") return git.run(argv.slice(1), { cwd: opts.cwd })
          if (argv[0] !== "fake-orca") return refuse(argv, opts)
          return listed === null ? { code: 1, stdout: "", stderr: "연결 실패", timedOut: false } : { code: 0, stdout: JSON.stringify(listed), stderr: "", timedOut: false }
        },
      }),
    )
    return { code: done.code, rows: done.stdout.split("\n").filter((line) => line.startsWith("COMMON-")), err: done.stderr }
  }
  return { add, run, files }
}

test("저장소마다 정리함, 정리 안 함, 빠진 값, 읽지 못한 이유가 한 줄씩 나오고 하나라도 문제면 1 이다", async () => {
  const w = world()
  const own = w.add("a-own", GOOD, `${ownMark()}\n`)
  const copy = w.add("b-copy", NO_VALUES, "## 공통 규칙 (모든 worker)\n")
  const values = w.add("c-values", NO_VALUES, `${ownMark()}\n`)
  const absent = w.add("d-absent", NO_VALUES)
  const broken = w.add("e-broken", "{")
  const names = w.add("f-names", GOOD, `${ownMark()}\n- 규칙 <!-- orch-rule: no-such -->\n`)
  const only = w.add("g-values-only", GOOD)
  w.add("h-no-orch", undefined)
  const before = w.files()
  const done = await w.run()
  assert.equal(done.code, 1, done.err)
  const missing = "format_command, verify_command"
  const sorted = (row: string, repo: string) => {
    const [line, next] = row.split(" 다음: ")
    assert.ok(next?.includes(`--repo ${repo}`), `고칠 명령이 그 저장소를 가리킨다: ${row}`)
    return (
      line.slice(0, line.indexOf(repo) + repo.length + 1) +
      line
        .slice(line.indexOf(repo) + repo.length + 1)
        .split(", ")
        .sort()
        .join(", ")
    )
  }
  assert.equal(done.rows[0], `COMMON-OK ${own}`)
  assert.equal(sorted(done.rows[1], copy), `COMMON-COPY ${copy} ${missing}`)
  assert.equal(sorted(done.rows[2], values), `COMMON-VALUES ${values} ${missing}`)
  assert.equal(sorted(done.rows[3], absent), `COMMON-VALUES ${absent} ${missing}`)
  assert.ok(done.rows[4].startsWith(`COMMON-FAIL ${broken} 설정 파일을 읽지 못했다`))
  assert.ok(done.rows[5].startsWith(`COMMON-FAIL ${names} `) && done.rows[5].includes("no-such"))
  assert.equal(done.rows[6], `COMMON-OK ${only}`, "공통 지시서가 없는 저장소는 값만 본다")
  assert.equal(done.rows.length, 7, "orch 를 쓰지 않는 저장소는 보지 않는다")
  assert.deepEqual(w.files(), before, "파일을 바꾸지 않는다")
})

test("저장소 경로에 공백이 있어도 고칠 명령이 그 저장소 전체 경로를 가리킨다", async () => {
  const w = world()
  const copy = w.add("a copy", NO_VALUES, "## 공통 규칙 (모든 worker)\n")
  const values = w.add("b values", NO_VALUES, `${ownMark()}\n`)
  const { rows } = await w.run()
  assert.ok(rows[0].endsWith(` 다음: orch spec common-migrate --repo '${copy}' 로 미리보기를 본다`), rows[0])
  assert.match(rows[1], / 다음: orch config set worker\.common\.\w+ /)
  assert.ok(rows[1].includes(`--repo '${values}'`), rows[1])
})

test("모두 정리했으면 0 이고 --repo 는 그 저장소만 본다", async () => {
  const w = world()
  const good = w.add("a", GOOD, `${ownMark()}\n`)
  const all = await w.run()
  assert.deepEqual([all.code, all.rows], [0, [`COMMON-OK ${good}`]])
  const bad = w.add("b", NO_VALUES)
  assert.equal((await w.run()).code, 1)
  assert.deepEqual((await w.run(["--repo", good])).rows, [`COMMON-OK ${good}`])
  assert.equal((await w.run(["--repo", bad])).code, 1)
})

test("등록 목록을 읽지 못하면 통과로 보지 않고 2 로 끝난다", async () => {
  const w = world()
  w.add("a", GOOD)
  for (const listed of [null, { ok: true, result: {} }]) {
    const done = await w.run([], listed)
    assert.deepEqual([done.code, done.rows], [2, []])
    assert.match(done.err, /볼 저장소를 정하지 못했다/)
  }
})

test("볼 저장소가 하나도 없으면 통과로 보지 않고 이유와 함께 2 로 끝난다", async () => {
  const w = world()
  w.add("no-orch", undefined)
  const none = await w.run([], { ok: true, result: { repos: [] } })
  assert.deepEqual([none.code, none.rows], [2, []])
  assert.match(none.err, /볼 저장소를 정하지 못했다: Orca 에 등록된 저장소 0개 가운데/)
  const plain = await w.run()
  assert.deepEqual([plain.code, plain.rows], [2, []])
  assert.match(plain.err, /Orca 에 등록된 저장소 1개 가운데 orch 설정이나 공통 지시서가 있는 곳이 없다/)
})

test("등록된 저장소 하나의 작업 폴더를 정하지 못하면 그 저장소만 이유와 함께 알리고 나머지를 본다", async () => {
  const w = world()
  const good = w.add("a-good", GOOD, `${ownMark()}\n`)
  const blocked = w.add("b-blocked", GOOD, `${ownMark()}\n`)
  const moving = w.add("c-moving", GOOD, `${ownMark()}\n`)
  for (const name of [".orch", ".foreman"]) {
    mkdirSync(join(blocked, name), { recursive: true })
    writeFileSync(join(blocked, name, "board.json"), "{}")
  }
  mkdirSync(join(moving, ".orch/store-gate"))
  writeFileSync(join(moving, ".orch/store-gate/folder-move.json"), "{}")
  const started = Date.now()
  const got = await w.run()
  assert.equal(got.code, 1, got.err)
  assert.equal(got.rows.length, 3, got.rows.join("\n"))
  assert.equal(got.rows[0], `COMMON-OK ${good}`)
  assert.ok(got.rows[1].startsWith(`COMMON-FAIL ${blocked} `) && got.rows[1].includes("정할 수 없다"), got.rows[1])
  assert.ok(got.rows[2].startsWith(`COMMON-FAIL ${moving} `) && got.rows[2].includes("바꾸는 중"), got.rows[2])
  assert.ok(Date.now() - started < 10_000, "멈춘 이동을 30초 기다리지 않는다")
})
