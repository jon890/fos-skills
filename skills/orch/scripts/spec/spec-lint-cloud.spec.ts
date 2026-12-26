// `cloud: true` 표시의 검사와, 도는 클라우드 작업과의 겹침 검사를 함수로 본다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import { afterEach, beforeEach } from "node:test"
import { cloudRow, cloudSpec, cloudWorld, type CloudWorld } from "../../tests/helpers/cloud-world.ts"
import { memoryOf } from "../../tests/fixtures/github-spec.ts"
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
const SPEC = "docs/features/pay/spec.md"
const DESIGN = "docs/features/pay/design.md"
// 독립 검증 여부를 적은 지시서. 적지 않으면 경고가 하나 붙는다
const CHOSEN = "merge: { verification: 결제 경로 }"
const marked = (...lines: string[]) => cloudSpec(world.repo, "a", { lines: ["cloud: true", CHOSEN, ...lines] })

test("작은 work 지시서에 표시하면 막는 발견이 없고, 독립 검증이 필요하다고 적어도 막지 않는다", () => {
  assert.deepEqual(cloudOnly(lint(marked())), [])
  assert.deepEqual(cloudOnly(lint(marked("pr_base: main"))), [], "기본 브랜치를 적은 것은 막지 않는다")
})

for (const [name, lines, expected] of [
  ["새 기능 루프", ["loop: { new: true }"], /구현 단계만 클라우드에/],
  ["단계를 적지 않은 기능 루프", [`loop: { spec: ${SPEC} }`], /구현 단계만 클라우드에/],
  ["기술 설계가 섞인 기능 루프", [`loop: { spec: ${SPEC}, stages: technical-design implementation }`], /구현 단계만 클라우드에/],
  ["검증이 섞인 기능 루프", [`loop: { spec: ${SPEC}, stages: implementation 2/3 verify }`], /`implementation 2\/3` 처럼 구현만 적고.*검증.*맥에서 따로/],
  ["검증만 맡는 기능 루프", [`loop: { spec: ${SPEC}, stages: verify }`], /구현 단계만 클라우드에/],
  ["문서 통합이 섞인 기능 루프", [`loop: { spec: ${SPEC}, stages: implementation 3/3 verify docs-consolidate }`], /구현 단계만 클라우드에/],
  ["Codex 에이전트", ["worker: { agent: codex, model: gpt-5.6, effort: medium, row: impl, reason: 작은 변경 }"], /Claude 만 실행/],
  ["PR 생성 허락 없음", ["permissions: [ push ]"], /pr-create 가 없다/],
  ["work 가 아닌 유형", ["kind: pr", "pr: 3"], /work 만 받는다/],
  ["번호 예약", ["reserve: { requests: [ { kind: adr, module: docs, name: x } ] }"], /번호 예약/],
  ["기본 브랜치가 아닌 시작 브랜치", ["pr_base: release/1"], /기본 브랜치 main 에서 시작/],
] as const) {
  test(`${name}: 표시를 막고 그 줄을 알린다`, () => {
    const found = cloudOnly(lint(marked(...lines))).filter((row) => row.blocking)
    assert.equal(found.length, 1, JSON.stringify(found))
    assert.match(found[0].text, expected)
    assert.ok((found[0].line ?? 0) > 1)
  })
}

test("검증 지시서 자체는 독립 검증 칸과 상관없이 클라우드에 맡기지 못한다", () => {
  const found = cloudOnly(lint(cloudSpec(world.repo, "a", { lines: ["cloud: true", "kind: verify", "pr: 3"] })))
  assert.ok(!found.some((row) => row.text.includes("자동 머지되지 않는다")), "받지 않는 칸을 적으라고 하지 않는다")
  assert.ok(
    found.some((row) => row.text.startsWith("verify 지시서는 클라우드에 맡길 수 없다")),
    JSON.stringify(found),
  )
})

test("독립 검증이 필요한지 적지 않은 클라우드 지시서는 막지 않고 cloud 줄에 한 번 경고한다", () => {
  for (const [cloud, fix] of [
    ["cloud: only", /필요 없으면 `merge\.no_verification` 에/],
    ["cloud: true", /필요 없으면 `cloud: only` 로 바꾸고 `merge\.no_verification` 에/],
  ] as const) {
    const found = cloudOnly(lint(cloudSpec(world.repo, "a", { lines: [cloud] })))
    assert.deepEqual([found.length, found[0]?.blocking], [1, false], JSON.stringify(found))
    assert.match(found[0].text, /자동 머지되지 않는다/)
    assert.match(found[0].text, fix)
    assert.match(found[0].text, /필요하면 `merge\.verification` 에 이유를 적는다$/)
    assert.ok((found[0].line ?? 0) > 1)
  }
  for (const merge of ["merge: { no_verification: 문서만 고친다 }", CHOSEN]) assert.deepEqual(cloudOnly(lint(cloudSpec(world.repo, "a", { lines: ["cloud: only", merge] }))), [], merge)
  world.config({})
  assert.deepEqual(cloudOnly(lint(cloudSpec(world.repo, "a"))), [], "클라우드를 끈 저장소에서는 알리지 않는다")
})

// 기준 브랜치에 있는 기능 문서에 답한다
function onMain(files: Record<string, string>) {
  const listed = world.extra!
  const answer = (stdout: string, code = 0) => ({ code, stdout, stderr: "", timedOut: false })
  world.extra = (argv, opts) => {
    if (argv.includes("origin/main^{commit}")) return answer("c0\n")
    const last = argv.at(-1)!
    if (!last.startsWith("origin/main:")) return listed(argv, opts)
    const text = files[last.slice("origin/main:".length)]
    if (text === undefined) return answer("", 128)
    return answer(argv.includes("cat-file") ? "blob\n" : text)
  }
}
const CONFIRMED = "# 결제\n\n확인: 2026-12-24\n\n## 목표\n"

test("확인된 스펙과 설계가 기준 브랜치에 있으면 구현만 맡는 지시서를 막지 않는다", () => {
  onMain({ [SPEC]: CONFIRMED, [DESIGN]: "# 설계\n" })
  for (const stages of ["implementation", "implementation 2/3"]) assert.deepEqual(cloudOnly(lint(marked(`loop: { spec: ${SPEC}, stages: ${stages} }`))), [], stages)
})

test("적힌 차수와 pr_row 가 다르면 막고, 같거나 차수를 생략했으면 막지 않는다", () => {
  onMain({ [SPEC]: CONFIRMED, [DESIGN]: "# 설계\n" })
  const found = (row: number, stages: string) => cloudOnly(lint(marked(`board: { id: pay, pr_row: ${row} }`, `loop: { spec: ${SPEC}, stages: ${stages} }`))).filter((one) => one.blocking)
  const [wrong, ...rest] = found(3, "implementation 2/3")
  assert.match(wrong.text, /pr_row 는 3 인데 loop\.stages 의 차수는 2\/3/)
  assert.deepEqual([rest, found(2, "implementation 2/3"), found(3, "implementation")], [[], [], []])
})

test("pr_row 없이 브랜치의 -prN 이 적힌 차수와 다르면 막고, pr_row 를 적었거나 번호가 같으면 막지 않는다", () => {
  onMain({ [SPEC]: CONFIRMED, [DESIGN]: "# 설계\n" })
  const found = (branch: string, stages: string, ...lines: string[]) =>
    cloudOnly(lint(marked(`branch: ${branch}`, `loop: { spec: ${SPEC}, stages: ${stages} }`, ...lines))).filter((one) => one.blocking)
  const [wrong, ...rest] = found("feat/pay-pr3", "implementation 2/3")
  assert.match(wrong?.text ?? "", /브랜치 feat\/pay-pr3 의 PR 번호는 3 인데 loop\.stages 의 차수는 2\/3.*board\.pr_row 를 적거나 브랜치 이름을/)
  assert.deepEqual(
    [rest, found("feat/pay-pr2", "implementation 2/3"), found("feat/pay-pr3", "implementation"), found("feat/pay-pr3", "implementation 2/3", "board: { id: pay, pr_row: 2 }")],
    [[], [], [], []],
  )
})

for (const [name, files, expected] of [
  ["스펙이 확인되지 않았으면", { [SPEC]: "# 결제\n\n## 목표\n", [DESIGN]: "# 설계\n" }, /`확인: YYYY-MM-DD` 줄이 없다\. 사용자가 확인한 스펙을/],
  ["스펙이 기준 브랜치에 없으면", { [DESIGN]: "# 설계\n" }, /스펙 .* origin\/main 에 없다\. 스펙을 main 에 머지/],
  ["설계가 기준 브랜치에 없으면", { [SPEC]: CONFIRMED }, /기술 설계 .* origin\/main 에 없고.*기술 설계를 main 에 머지/],
] as const) {
  test(`구현 지시서의 ${name} 이유와 고칠 방법을 한 줄로 내고 막는다`, () => {
    onMain(files)
    const found = cloudOnly(lint(marked(`loop: { spec: ${SPEC}, stages: implementation 2/3 }`)))
    assert.equal(found.length, 1, JSON.stringify(found))
    assert.ok(found[0].blocking && (found[0].line ?? 0) > 1)
    assert.match(found[0].text, expected)
  })
}

test("맥에만 있는 경로는 막지 않고 줄마다 경고한다", () => {
  const body = "\n`~/notes/a.md` 를 본다\n/Users/someone/b 를 본다\n`.orch/specs/c.md` 를 본다\nsrc/a/x.ts 를 고친다\n"
  const found = cloudOnly(lint(cloudSpec(world.repo, "a", { lines: ["cloud: true", CHOSEN], body })))
  assert.deepEqual(
    found.map((row) => [row.blocking, /`([^`]+)`/.exec(row.text)?.[1]]),
    [
      [false, "~/notes/a.md"],
      [false, "/Users/someone/b"],
      [false, ".orch/specs/c.md"],
    ],
  )
})

test("클라우드에 맡기지 않은 지시서와 이미 띄운 지시서에는 클라우드 조건을 묻지 않는다", () => {
  const lines = ["permissions: [ push ]"]
  assert.deepEqual(cloudOnly(lint(cloudSpec(world.repo, "local", { lines }))), [])
  const active = marked(...lines)
  const relaunch = (specs: string[]) => world.run(() => lintSpecs({ repo: world.repo, specs, active: [active], recommend: fixedRecommend(null) }))
  assert.deepEqual(cloudOnly(relaunch([active])), [])
  assert.deepEqual(cloudOnly(relaunch([pathsSpec("next", "src/b/y.ts")])), [])
  assert.ok(cloudOnly(lint(active)).some((row) => row.blocking))
})

test("할 일이 시작 브랜치나 PR 수와 어긋나는 클라우드 지시서는 막지 않고 그 줄에 경고한다", () => {
  const found = cloudOnly(lint(cloudSpec(world.repo, "a", { lines: ["cloud: true", CHOSEN], body: "- `design/x` 브랜치에서 시작한다.\n" })))
  assert.deepEqual([found.length, found[0]?.blocking], [1, false], JSON.stringify(found))
  assert.match(found[0].text, /다른 브랜치에서 시작하라고 하는데 pr_base 가 없어/)
})

test("꺼 둔 저장소에서는 표시를 무시한다", () => {
  world.config({})
  assert.deepEqual(cloudOnly(lint(marked("permissions: [ push ]"))), [])
})

// 받아 둔 origin/feat/run 의 커밋과 git 비교에 답한다. files 가 null 이면 그 브랜치를 받지 않은 것이다
const HEAD = "a".repeat(40)
function compared(files: string[] | null, sha = HEAD, base = "main") {
  const listed = world.extra!
  const answer = (stdout: string, code = 0) => ({ code, stdout, stderr: "", timedOut: false })
  world.extra = (argv, opts) => {
    if (argv.includes("refs/remotes/origin/feat/run^{commit}")) return files === null ? answer("", 1) : answer(`${sha}\n`)
    if (!argv.includes("diff")) return listed(argv, opts)
    assert.ok(argv.includes(`refs/remotes/origin/${base}...refs/remotes/origin/feat/run`), argv.join(" "))
    return files === null ? answer("", 128) : answer(files.map((file) => `${file}\0`).join(""))
  }
}
// GitHub 의 PR. files 는 PR 의 파일 목록이다
function pullRequest(number: number, files: unknown[]) {
  world.github.state.prs[String(number)] = { url: `https://github.com/octo/app/pull/${number}`, headRefOid: HEAD }
  world.github.state.files[String(number)] = files.map((file) => (typeof file === "string" ? { filename: file, status: "modified" } : file))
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
  pullRequest(1, [])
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
  assert.ok(!githubCalls().includes("pulls.files"), "받아 둔 브랜치가 PR 의 head 와 같으면 파일 목록을 조회하지 않는다")
})

test("통합 브랜치에서 시작한 클라우드 작업의 파일은 지금 PR 의 base, 없으면 지시한 base 와 비교한다", () => {
  cloudRun(1)
  pullRequest(1, [])
  for (const [edit, base] of [
    [{ base: "design/x" }, "design/x"],
    [{ base: "design/x", prBase: "design/y" }, "design/y"],
  ] as const) {
    updateCloudRecord(world.repo, "run", (row) => void Object.assign(row, edit))
    const listed = world.extra
    // 기본 브랜치와 비교하면 통합 브랜치에 먼저 모인 src/gathered.ts 까지 나온다
    compared(["src/run/a.ts"], HEAD, base)
    assert.deepEqual(overlaps(lint(pathsSpec("gathered", "src/gathered.ts"))), [])
    assert.match(overlaps(lint(pathsSpec("same", "src/run/a.ts")))[0]?.text ?? "", /클라우드 작업 run 에서 고친 `src\/run\/a\.ts`/)
    world.extra = listed
  }
})

test("PR 이 열렸어도 두 지시서가 똑같이 적은 파일은 막고, 고치지 않은 폴더만 겹치면 막지 않는다", () => {
  cloudRun(1, ['paths: [ "src/run/b.ts", "src/a/" ]'])
  pullRequest(1, [])
  compared(["src/b/y.ts"])
  assert.equal(overlaps(lint(pathsSpec("same", "src/run/b.ts"))).length, 1, "아직 push 하지 않았을 수 있다")
  assert.deepEqual(overlaps(lint(pathsSpec("folder", "src/a/x.ts"))), [])
})

test("받아 둔 브랜치가 PR 의 head 보다 오래됐으면 PR 의 파일 목록으로 막는다", () => {
  cloudRun(1)
  pullRequest(1, ["src/run/a.ts", "src/run/b.ts"])
  compared(["src/run/a.ts"], "b".repeat(40))
  assert.match(overlaps(lint(pathsSpec("late", "src/run/b.ts")))[0]?.text ?? "", /클라우드 작업 run 에서 고친 `src\/run\/b\.ts`/)
  assert.ok(githubCalls().includes("pulls.files"))
})

test("PR 을 조회하지 못하면 받아 둔 브랜치가 있어도 선언한 경로로 막는다", () => {
  cloudRun(1)
  compared(["src/run/a.ts"])
  assert.match(overlaps(lint(pathsSpec("other", "src/run/b.ts")))[0]?.text ?? "", /다 알 수 없어/)
})

test("PR 이 열린 클라우드 작업이 여럿이어도 PR 조회는 목록 한 번이고, 목록에 없는 PR 만 하나씩 읽는다", () => {
  for (const number of [1, 2, 3]) {
    cloudSpec(world.repo, `run${number}`, { lines: [`paths: [ "src/run${number}/" ]`] })
    pullRequest(number, [`src/run${number}/a.ts`])
  }
  editCloudRecords(world.repo, (rows) => {
    for (const number of [1, 2, 3]) {
      const row = cloudRow(`run${number}`, world.repo, { state: "running" })
      foundPr(row, { number, branch: `feat/run${number}` }, 1)
      rows.push(row)
    }
  })
  const reads = () => githubCalls().filter((method) => method !== "pulls.files")
  const found = overlaps(lint(pathsSpec("late", "src/run2/a.ts")))
  assert.match(found[0]?.text ?? "", /클라우드 작업 run2 에서 고친/)
  assert.deepEqual(reads(), ["pulls.list"])
  world.github.calls.length = 0
  world.github.state.prs["3"].state = "MERGED"
  assert.deepEqual(overlaps(lint(pathsSpec("late", "src/run2/a.ts"))), found, "겹침 판정은 그대로다")
  assert.deepEqual(reads(), ["pulls.list", "pulls.view"])
})

test("GitHub 에서 머지된 것으로 확인된 PR 의 작업은 기록이 아직 끝나지 않았어도 겹침에서 빼고, PR 을 한 번만 읽는다", () => {
  cloudRun(1, ['paths: [ "src/run/b.ts" ]'])
  pullRequest(1, ["src/run/a.ts", "src/run/b.ts"])
  world.github.state.prs["1"].state = "MERGED"
  assert.deepEqual(
    lint(pathsSpec("next", "src/run/b.ts")).filter((row) => row.kind.startsWith("겹침")),
    [],
  )
  assert.deepEqual(githubCalls(), ["pulls.list", "pulls.view"])
})

test("머지되지 않고 닫힌 PR 의 작업과 겹치면 고친 파일로 막는다", () => {
  cloudRun(1)
  pullRequest(1, ["src/run/a.ts"])
  world.github.state.prs["1"].state = "CLOSED"
  assert.match(overlaps(lint(pathsSpec("same", "src/run/a.ts")))[0]?.text ?? "", /클라우드 작업 run 에서 고친 `src\/run\/a\.ts`/)
})

test("PR 에 바뀐 파일이 0개면 선언한 경로로 막는다", () => {
  cloudRun(1)
  pullRequest(1, [])
  compared([])
  assert.match(overlaps(lint(pathsSpec("other", "src/run/b.ts")))[0]?.text ?? "", /다 알 수 없어/)
})

for (const [name, files, sha] of [
  ["일부만 push 했으면", ["src/run/a.ts"], HEAD],
  ["같은 이름의 옛 원격 브랜치가 남았으면", ["docs/old.md"], "c".repeat(40)],
  ["원격 브랜치에 바뀐 것이 없으면", [], HEAD],
] as const) {
  test(`PR 이 없는 클라우드 작업은 ${name} 폴더만 겹쳐도 막는다`, () => {
    cloudRun(null)
    compared([...files], sha)
    assert.match(overlaps(lint(pathsSpec("other", "src/run/b.ts")))[0]?.text ?? "", /다 알 수 없어/)
  })
}

test("받아 둔 브랜치가 없으면 PR 의 파일 목록을 읽고, 이름을 바꾼 파일은 옛 이름도 센다", () => {
  cloudRun(7)
  compared(null)
  pullRequest(7, [{ filename: "src/run/new.ts", previous_filename: "src/run/old.ts", status: "renamed" }])
  assert.equal(overlaps(lint(pathsSpec("new", "src/run/new.ts"))).length, 1)
  assert.equal(overlaps(lint(pathsSpec("old", "src/run/old.ts"))).length, 1)
  assert.deepEqual(overlaps(lint(pathsSpec("other", "src/run/b.ts"))), [])
})

test("GitHub 의 파일 목록이 상한에서 잘렸으면 읽지 못한 것으로 보고 선언한 경로로 막는다", () => {
  cloudRun(7)
  compared(null)
  pullRequest(
    7,
    Array.from({ length: GITHUB_PR_FILES_MAX }, (_, at) => `gen/${at}.ts`),
  )
  assert.match(overlaps(lint(pathsSpec("other", "src/run/b.ts")))[0]?.text ?? "", /다 알 수 없어/)
})

test("클라우드 작업의 브랜치를 이어받는 지시서와 그 작업 자신은 겹침으로 막지 않는다", () => {
  const own = cloudSpec(world.repo, "run")
  editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("run", world.repo, { state: "pr-open", branch: "claude/renamed", pr: 1 })))
  pullRequest(1, ["src/run/a.ts"])
  const next = cloudSpec(world.repo, "next", { lines: ["branch: claude/renamed", 'paths: [ "src/run/" ]'] })
  assert.deepEqual(overlaps(lint(next)), [])
  assert.deepEqual(overlaps(lint(own)), [])
})

test("고친 파일을 모르는 클라우드 작업의 브랜치를 이어받으면 막지 않고, 같은 경로를 맡은 다른 클라우드 작업과는 막는다", () => {
  cloudRun(null)
  const next = cloudSpec(world.repo, "next", { lines: ["branch: feat/run", 'paths: [ "src/run/b.ts" ]'] })
  assert.deepEqual(overlaps(lint(next)), [])
  pathsSpec("other", "src/run/")
  editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("other", world.repo, { state: "running" })))
  const found = overlaps(lint(next))
  assert.deepEqual(
    found.map((row) => [row.blocking, /클라우드에서 도는 작업 (\w+)/.exec(row.text)?.[1]]),
    [[true, "other"]],
  )
})

test("PR 의 파일 목록을 읽지 못하거나 이름이 없는 행이 섞이면 선언한 경로로 막는다", () => {
  cloudRun(7)
  compared(null)
  pullRequest(7, [])
  for (const files of [undefined, ["docs/run.md", { status: "modified" }]]) {
    if (files) pullRequest(7, files)
    else delete world.github.state.files["7"]
    assert.match(overlaps(lint(pathsSpec("other", "src/run/b.ts")))[0]?.text ?? "", /다 알 수 없어/, JSON.stringify(files))
  }
})

test("열린 PR 목록의 행에 주소나 head 가 빠졌으면 그 PR 을 따로 읽어 실제로 고친 파일로 판정한다", () => {
  cloudRun(1)
  const url = "https://github.com/octo/app/pull/1"
  const state = { prs: { "1": { url, headRefOid: HEAD } }, files: { "1": [{ filename: "src/run/a.ts" }] } }
  const listed = world.extra
  for (const [row, fetched, method] of [
    [{ number: 1, headRefOid: HEAD }, null, "pulls.files"],
    [{ number: 1, url }, ["src/run/a.ts"], "pulls.view"],
  ] as const) {
    world.github = memoryOf({ state, lists: [{ query: { state: "open" }, rows: [row] }] })
    world.extra = listed
    compared(fetched && [...fetched])
    assert.deepEqual(overlaps(lint(pathsSpec("other", "src/run/b.ts"))), [])
    assert.equal(githubCalls().at(-1), method)
  }
})

test("기록에 origin/ 을 붙여 적은 base 도 그 원격 브랜치와 비교한다", () => {
  cloudRun(1)
  pullRequest(1, [])
  updateCloudRecord(world.repo, "run", (row) => void Object.assign(row, { base: "origin/design/x" }))
  compared(["src/run/a.ts"], HEAD, "design/x")
  assert.deepEqual(overlaps(lint(pathsSpec("other", "src/run/b.ts"))), [])
})

test("지시서가 지워진 기록은 건너뛰고, 기록을 읽지 못하면 막는다", () => {
  const gone = cloudSpec(world.repo, "run")
  editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("run", world.repo)))
  rmSync(gone)
  const spec = marked()
  assert.deepEqual(cloudOnly(lint(spec)), [])
  saveText(cloudFile(world.repo), "{")
  assert.match(cloudOnly(lint(spec)).find((row) => row.blocking)?.text ?? "", /겹치는지 볼 수 없다/)
})
