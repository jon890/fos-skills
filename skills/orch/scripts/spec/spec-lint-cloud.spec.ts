// `cloud: true` 표시의 검사와, 도는 클라우드 작업과의 겹침 검사를 함수로 본다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import { afterEach, beforeEach } from "node:test"
import { cloudRow, cloudSpec, cloudWorld, type CloudWorld } from "../../tests/helpers/cloud-world.ts"
import { test } from "../../tests/helpers/lock-test.ts"
import { cloudFile, editCloudRecords, endCloud, foundPr, updateCloudRecord } from "../lib/cloud/records.ts"
import { saveText } from "../lib/fs.ts"
import { fixedRecommend, lintSpecs } from "./spec-lint.ts"

let world: CloudWorld
beforeEach(() => {
  world = cloudWorld()
  world.extra = (argv) => (argv.includes("ls-files") ? { code: 0, stdout: "src/a/x.ts\0src/b/y.ts\0", stderr: "", timedOut: false } : null)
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

test("도는 클라우드 작업과 담당 경로가 겹치면 폴더만 겹쳐도 막는다", () => {
  cloudSpec(world.repo, "run")
  editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("run", world.repo, { state: "running" })))
  const same = cloudSpec(world.repo, "same", { lines: ['paths: [ "src/run/" ]'] })
  assert.match(overlaps(lint(same))[0]?.text ?? "", /클라우드에서 도는 작업 run/)
  assert.deepEqual(overlaps(lint(cloudSpec(world.repo, "free"))), [])
  updateCloudRecord(world.repo, "run", (row) => foundPr(row, { number: 1, branch: "feat/run" }, 1))
  assert.equal(overlaps(lint(same)).length, 1, "PR 이 열려 있는 동안에도 막는다")
  updateCloudRecord(world.repo, "run", (row) => endCloud(row, "끝", 2))
  assert.deepEqual(overlaps(lint(same)), [])
})

test("클라우드 작업의 브랜치를 이어받는 지시서와 그 작업 자신은 겹침으로 막지 않는다", () => {
  const own = cloudSpec(world.repo, "run")
  editCloudRecords(world.repo, (rows) => void rows.push(cloudRow("run", world.repo, { state: "pr-open", branch: "claude/renamed" })))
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
