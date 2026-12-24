// `cloud: true` 표시의 검사와, 도는 클라우드 작업과의 겹침 검사를 함수로 본다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import { afterEach, beforeEach } from "node:test"
import { cloudRow, cloudSpec, cloudWorld, type CloudWorld } from "../../tests/helpers/cloud-world.ts"
import { test } from "../../tests/helpers/lock-test.ts"
import { cloudFile, editCloudRecords, endCloud, foundPr, updateCloudRecord } from "../lib/cloud/records.ts"
import { saveText } from "../lib/fs.ts"
import { GITHUB_PR_FILES_MAX } from "../lib/pr/pr-files.ts"
import { fixedRecommend, lintSpecs } from "./spec-lint.ts"

let world: CloudWorld
beforeEach(() => {
  world = cloudWorld()
  world.extra = (argv) => (argv.includes("ls-files") ? { code: 0, stdout: "src/a/x.ts\0src/b/y.ts\0src/run/b.ts\0", stderr: "", timedOut: false } : null)
})
afterEach(() => world.close())

const lint = (...specs: string[]) => world.run(() => lintSpecs({ repo: world.repo, specs, recommend: fixedRecommend(null) }))
const cloudOnly = (found: ReturnType<typeof lintSpecs>) => found.filter((row) => row.kind === "클라우드")
const overlaps = (found: ReturnType<typeof lintSpecs>) => found.filter((row) => row.kind === "겹침")
const marked = (...lines: string[]) => cloudSpec(world.repo, "a", { lines: ["cloud: true", ...lines] })

test("작은 work 지시서에 표시하면 막는 발견이 없다", () => {
  assert.deepEqual(cloudOnly(lint(marked())), [])
  assert.deepEqual(cloudOnly(lint(marked("pr_base: main"))), [], "기본 브랜치를 적은 것은 막지 않는다")
})

for (const [name, lines, expected] of [
  ["기능 루프", ["loop: { spec: docs/spec.md, stages: implementation }"], /기능 루프/],
  ["새 기능 루프", ["loop: { new: true }"], /기능 루프/],
  ["Codex 에이전트", ["worker: { agent: codex, model: gpt-5.6, effort: medium, row: impl, reason: 작은 변경 }"], /Claude 만 실행/],
  ["PR 생성 허락 없음", ["permissions: [ push ]"], /pr-create 가 없다/],
  ["work 가 아닌 유형", ["kind: pr", "pr: 3"], /work 만 받는다/],
  ["번호 예약", ["reserve: { requests: [ { kind: adr, module: docs, name: x } ] }"], /번호 예약/],
  ["독립 검증", ["merge: { verification: 결제 경로 }"], /독립 검증/],
  ["기본 브랜치가 아닌 시작 브랜치", ["pr_base: release/1"], /기본 브랜치 main 에서 시작/],
] as const) {
  test(`${name}: 표시를 막고 그 줄을 알린다`, () => {
    const found = cloudOnly(lint(marked(...lines))).filter((row) => row.blocking)
    assert.equal(found.length, 1, JSON.stringify(found))
    assert.match(found[0].text, expected)
    assert.ok((found[0].line ?? 0) > 1)
  })
}

test("맥에만 있는 경로는 막지 않고 줄마다 경고한다", () => {
  const body = "\n`~/notes/a.md` 를 본다\n/Users/someone/b 를 본다\n`.orch/specs/c.md` 를 본다\nsrc/a/x.ts 를 고친다\n"
  const found = cloudOnly(lint(cloudSpec(world.repo, "a", { body })))
  assert.deepEqual(
    found.map((row) => [row.blocking, /`([^`]+)`/.exec(row.text)?.[1]]),
    [
      [false, "~/notes/a.md"],
      [false, "/Users/someone/b"],
      [false, ".orch/specs/c.md"],
    ],
  )
})

test("꺼 둔 저장소에서는 표시를 무시한다", () => {
  world.config({})
  assert.deepEqual(cloudOnly(lint(marked("permissions: [ push ]"))), [])
})

// 받아 둔 원격 브랜치의 git 비교에 답한다. null 은 그 브랜치를 받지 않은 것이다
function compared(files: string[] | null, branch = "feat/run") {
  const listed = world.extra!
  world.extra = (argv, opts) => {
    if (!argv.includes("diff")) return listed(argv, opts)
    assert.ok(argv.includes(`refs/remotes/origin/main...refs/remotes/origin/${branch}`), argv.join(" "))
    return files === null ? { code: 128, stdout: "", stderr: "fatal: bad revision", timedOut: false } : { code: 0, stdout: files.map((file) => `${file}\0`).join(""), stderr: "", timedOut: false }
  }
}
// 담당이 src/run/ 인 클라우드 작업. pr 이 있으면 PR 이 열려 있다
function cloudRun(pr: number | null, lines: string[] = []) {
  cloudSpec(world.repo, "run", { lines })
  editCloudRecords(world.repo, (rows) => {
    const row = cloudRow("run", world.repo, { state: "running" })
    if (pr !== null) foundPr(row, { number: pr, branch: "feat/run" }, 1)
    rows.push(row)
  })
}
const pathsSpec = (name: string, ...paths: string[]) => cloudSpec(world.repo, name, { lines: [`paths: ${JSON.stringify(paths)}`] })
const githubCalls = () => world.github.calls.map((call) => call.method)

test("고친 파일을 읽지 못한 클라우드 작업과는 폴더만 겹쳐도 막는다", () => {
  cloudSpec(world.repo, "run")
  editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("run", world.repo, { state: "running" })))
  const same = cloudSpec(world.repo, "same", { lines: ['paths: [ "src/run/" ]'] })
  assert.match(overlaps(lint(same))[0]?.text ?? "", /클라우드에서 도는 작업 run/)
  assert.deepEqual(overlaps(lint(cloudSpec(world.repo, "free"))), [])
  updateCloudRecord(world.repo, "run", (row) => foundPr(row, { number: 1, branch: "feat/run" }, 1))
  assert.equal(overlaps(lint(same)).length, 1, "PR 이 열려도 고친 파일을 읽지 못하면 막는다")
  updateCloudRecord(world.repo, "run", (row) => endCloud(row, "끝", 2))
  assert.deepEqual(overlaps(lint(same)), [])
})

test("PR 이 열린 클라우드 작업은 선언한 폴더가 아니라 실제로 고친 파일로 막는다", () => {
  cloudRun(1)
  compared(["src/run/a.ts", "docs/run.md"])
  const folder = overlaps(lint(pathsSpec("folder", "src/run/")))
  assert.equal(folder.length, 1, JSON.stringify(folder))
  assert.match(folder[0].text, /`src\/run\/` 와 run\.md 의 클라우드 작업 run 에서 고친 `src\/run\/a\.ts`/)
  assert.equal(overlaps(lint(pathsSpec("undeclared", "docs/run.md"))).length, 1, "선언하지 않은 파일이라도 고쳤으면 막는다")
  const other = lint(pathsSpec("other", "src/run/b.ts"))
  assert.deepEqual(overlaps(other), [], "선언한 폴더에 들어도 고치지 않은 파일은 막지 않는다")
  assert.ok(
    other.some((row) => row.kind === "겹침 경고" && !row.blocking),
    "선언이 겹치는 것은 경고로 남긴다",
  )
  assert.deepEqual(githubCalls(), [], "받아 둔 브랜치로 알 수 있으면 GitHub 를 부르지 않는다")
})

test("PR 이 열린 클라우드 작업이 고치지 않은 파일은 두 지시서가 똑같이 적었어도 막지 않는다", () => {
  cloudRun(1, ['paths: [ "src/a/x.ts", "src/b/y.ts" ]'])
  compared(["src/b/y.ts"])
  assert.deepEqual(overlaps(lint(pathsSpec("x", "src/a/x.ts"))), [])
  assert.equal(overlaps(lint(pathsSpec("y", "src/b/y.ts"))).length, 1)
})

test("PR 이 없는 클라우드 작업은 push 한 파일과, 똑같이 적은 구체 경로로 막는다", () => {
  cloudRun(null, ['paths: [ "src/a/x.ts", "src/run/" ]'])
  compared(["src/run/a.ts"])
  assert.equal(overlaps(lint(pathsSpec("pushed", "src/run/a.ts"))).length, 1)
  assert.deepEqual(overlaps(lint(pathsSpec("other", "src/run/b.ts"))), [])
  assert.equal(overlaps(lint(pathsSpec("same", "src/a/x.ts"))).length, 1, "아직 push 하지 않았을 수 있는 같은 파일은 막는다")
})

test("PR 이 없고 원격 브랜치에 바뀐 것이 없으면 아직 고치기 전으로 보고 선언한 경로로 막는다", () => {
  cloudRun(null)
  compared([])
  assert.match(overlaps(lint(pathsSpec("same", "src/run/b.ts")))[0]?.text ?? "", /고친 파일을 읽지 못해/)
})

test("받아 둔 브랜치가 없으면 PR 의 파일 목록을 읽고, 이름을 바꾼 파일은 옛 이름도 센다", () => {
  cloudRun(7)
  compared(null)
  world.github.state.prs["7"] = { url: "https://github.com/octo/app/pull/7" }
  world.github.state.files["7"] = [{ filename: "src/run/new.ts", previous_filename: "src/run/old.ts", status: "renamed" }]
  assert.equal(overlaps(lint(pathsSpec("new", "src/run/new.ts"))).length, 1)
  assert.equal(overlaps(lint(pathsSpec("old", "src/run/old.ts"))).length, 1)
  assert.deepEqual(overlaps(lint(pathsSpec("other", "src/run/b.ts"))), [])
  assert.ok(githubCalls().includes("pulls.files"))
})

test("GitHub 의 파일 목록이 상한에서 잘렸으면 읽지 못한 것으로 보고 선언한 경로로 막는다", () => {
  cloudRun(7)
  compared(null)
  world.github.state.prs["7"] = { url: "https://github.com/octo/app/pull/7" }
  world.github.state.files["7"] = Array.from({ length: GITHUB_PR_FILES_MAX }, (_, at) => ({ filename: `gen/${at}.ts`, status: "added" }))
  assert.match(overlaps(lint(pathsSpec("other", "src/run/b.ts")))[0]?.text ?? "", /고친 파일을 읽지 못해/)
})

test("클라우드 작업의 브랜치를 이어받는 지시서와 그 작업 자신은 겹침으로 막지 않는다", () => {
  const own = cloudSpec(world.repo, "run")
  editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("run", world.repo, { state: "pr-open", branch: "claude/renamed" })))
  compared(["src/run/a.ts"], "claude/renamed")
  const next = cloudSpec(world.repo, "next", { lines: ["branch: claude/renamed", 'paths: [ "src/run/" ]'] })
  assert.deepEqual(overlaps(lint(next)), [])
  assert.deepEqual(overlaps(lint(own)), [])
})

test("지시서가 지워진 기록은 건너뛰고, 기록을 읽지 못하면 막는다", () => {
  const gone = cloudSpec(world.repo, "run")
  editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("run", world.repo)))
  rmSync(gone)
  const spec = cloudSpec(world.repo, "a")
  assert.deepEqual(cloudOnly(lint(spec)), [])
  saveText(cloudFile(world.repo), "{")
  assert.match(cloudOnly(lint(spec)).find((row) => row.blocking)?.text ?? "", /겹치는지 볼 수 없다/)
})
