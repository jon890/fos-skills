import { autoStepNumberOf, boardNewOf, boardNoneOf, interimOf, prRowLine, prRowOf, skipsPrReady, taskFirstLine, workerRoleOf } from "./spec.ts"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, afterEach, before, beforeEach, describe } from "node:test"
import { test } from "../../../tests/helpers/command-test.ts"
import { allLiveSpecPaths, BRANCH_LINE, boardIdOf, boardIdsOf, branchesOf, deleteSpecs, experimentOf, liveSpecPaths, permissionsOf, runSpecPaths, selectionsOf, specCandidates } from "./spec.ts"
import { fileURLToPath } from "node:url"
import { fakeCommandRules } from "../../../tests/fixtures/fake-bin.ts"
import { copyWorkerSpec, workerSpecLine } from "../launch/worker-spec-copy.ts"
import type { FakeBin, FakeRule } from "../../../tests/fixtures/fake-bin.ts"

const saved = { ORCA: process.env.ORCA }
let base: string
let fake: FakeBin

before(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "lib-spec-")))
  fake = fakeCommandRules(base, "orca", [])
  process.env.ORCA = fake.path
})

after(() => {
  if (saved.ORCA === undefined) delete process.env.ORCA
  else process.env.ORCA = saved.ORCA
  rmSync(base, { recursive: true, force: true })
})

function envelope(result: unknown): string {
  return JSON.stringify({ ok: true, result })
}

test("정리가 읽은 전체 worker 목록으로 지시서를 확인할 때는 Task 만 조회한다", () => {
  const file = join(base, "live.md")
  fake.setRules([{ args: ["task-list", "--run", "r"], stdout: envelope({ tasks: [{ id: "t", status: "running", spec: file }] }) }])
  const before = fake.calls().length
  const paths = allLiveSpecPaths({ runs: ["r"], workers: [{ runId: "r", taskId: "t", dispatchStatus: "running" }] })
  assert.ok(paths?.has(file))
  assert.ok(
    fake
      .calls()
      .slice(before)
      .every((call) => call.argv.includes("task-list")),
  )
  fake.setRules([{ stdout: envelope({ tasks: [] }) }])
  assert.equal(allLiveSpecPaths({ runs: ["r"], workers: [{ runId: "r", taskId: "missing", dispatchStatus: "running" }] }), null)
})

describe("BRANCH_LINE 과 branchesOf", () => {
  test("목록 기호와 굵은 글씨를 섞은 모든 꼴을 받는다", () => {
    const text = [
      "# 일",
      "브랜치: `feat/plain`",
      "- 브랜치: `feat/dash`",
      "* 브랜치: `feat/star`",
      "**브랜치:** `feat/bold-in`",
      "**브랜치**: `feat/bold-out`",
      "- **브랜치:** `feat/dash-bold-in`",
      "* **브랜치**: `feat/star-bold-out`",
      "   브랜치:   `feat/indent`",
      "설명에 든 브랜치: `feat/not-head`",
      "브랜치: feat/no-tick",
    ].join("\n")
    assert.deepEqual(branchesOf(text), ["feat/plain", "feat/dash", "feat/star", "feat/bold-in", "feat/bold-out", "feat/dash-bold-in", "feat/star-bold-out", "feat/indent"])
  })

  test("같은 줄을 두 번 검사해도 같은 결과다", () => {
    const line = "- **브랜치:** `feat/a`"
    assert.equal(BRANCH_LINE.exec(line)?.[1], "feat/a")
    assert.equal(BRANCH_LINE.exec(line)?.[1], "feat/a")
    assert.equal(BRANCH_LINE.test(line), true)
    assert.equal(BRANCH_LINE.test(line), true)
  })

  test("겹친 브랜치 줄도 나온 수만큼 낸다", () => {
    assert.deepEqual(branchesOf("브랜치: `a`\r\n브랜치: `a`\n"), ["a", "a"])
    assert.deepEqual(branchesOf(""), [])
  })

  test("줄은 옛 명령의 splitlines 처럼 \\u2028 같은 경계에서도 나눈다", () => {
    assert.deepEqual(branchesOf("설명\u2028브랜치: `a`\u000c브랜치: `b`"), ["a", "b"])
  })
})

describe("boardIdOf", () => {
  test("백틱 안의 글이나 공백 앞 첫 토큰이 id 이고 뒤 글은 note 다", () => {
    assert.deepEqual(boardIdOf("보드 항목 id: `a-1`\n"), { id: "a-1", note: "" })
    assert.deepEqual(boardIdOf("- 보드 항목 id: a-1\n"), { id: "a-1", note: "" })
    assert.deepEqual(boardIdOf("보드 항목 id: 326-eval-resume (이 PR 은 5단계)\n"), { id: "326-eval-resume", note: "(이 PR 은 5단계)" })
    assert.deepEqual(boardIdOf("보드 항목 id: `a-1` (설명)\n"), { id: "a-1", note: "(설명)" })
  })

  test("줄이 없거나 값이 비면 null 이고 첫 줄만 읽는다", () => {
    assert.equal(boardIdOf("# 제목\n"), null)
    assert.equal(boardIdOf("보드 항목 id:\n"), null)
    assert.equal(boardIdOf("보드 항목 id: a\n보드 항목 id: b\n")?.id, "a")
  })
})

describe("permissionsOf", () => {
  test("허락 줄 여러 개를 마침표로 끝낸 문구로 낸다", () => {
    const text = ["허락: push 를 허락했다.", "- **허락:** PR 을 연다", "* 허락 :  draft 로 둔다  ", "허락받지 않은 줄"].join("\n")
    assert.deepEqual(permissionsOf(text), ["push 를 허락했다.", "PR 을 연다.", "draft 로 둔다."])
  })
})

describe("selectionsOf", () => {
  test("코드 블록의 experiment 예시는 실제 실험 기록으로 읽지 않는다", () => {
    assert.equal(experimentOf("~~~\nexperiment: example. 후보: `a` `b` effort `low` / `c` `d` effort `medium`.\n~~~"), null)
  })
  test("코드 블록의 선택 예시는 건너뛰고 실제 줄 번호를 유지한다", () => {
    const text = "```\nworker 선택: `fake` `example` effort `low`. 행: review. 이유: 예시.\n```\nworker 선택: `codex` `gpt-6.1-sol` effort `low`. 행: impl-planned. 이유: 구현."
    const choices = selectionsOf(text)
    assert.equal(choices.length, 1)
    assert.equal(choices[0].agent, "codex")
    assert.equal(choices[0].no, 4)
  })
  test("백틱 값의 첫째를 에이전트, 둘째를 모델로 읽고 effort 뒤의 값은 effort 로 뺀다", () => {
    const text = "# 일\n- **worker 선택:** effort `high` 로 `claude` `claude-opus-5-5` 를 고른다. 행: hard-design. 이유: 계약 설계다.\n"
    assert.deepEqual(selectionsOf(text), [{ row: "hard-design", outsideReason: null, no: 2, agent: "claude", model: "claude-opus-5-5", effort: "high", problems: [] }])
  })

  test("빠진 요소를 problems 에 적고 선택 줄이 아닌 줄은 건너뛴다", () => {
    const text = "worker 선택 이유는 아래에 적는다\nworker 선택: `codex`\n"
    assert.deepEqual(selectionsOf(text), [{ row: null, outsideReason: null, no: 2, agent: "codex", model: null, effort: null, problems: ["행", "모델", "effort", "이유"] }])
  })
})

describe("specCandidates", () => {
  test("지시서 두 꼴과 이름, 브랜치, PR 번호의 PR 본문 후보를 낸다", () => {
    const got = specCandidates({ specsDir: "/r/.orch/specs", name: "feat-a", branch: "feat/a/b", prNumber: 42 })
    assert.deepEqual(got.specs, ["/r/.orch/specs/feat-a.md", "/r/.orch/specs/spec-feat-a.md"])
    assert.deepEqual(got.prBodies, ["/r/.orch/pr-feat-a.md", "/r/.orch/pr-feat-a-b.md", "/r/.orch/pr-a/b.md", "/r/.orch/pr-42.md"])
  })

  test("겹치는 후보는 한 번만 내고 / 없는 브랜치는 그대로 쓴다", () => {
    const got = specCandidates({ specsDir: "/r/.orch/specs", name: "fix", branch: "fix" })
    assert.deepEqual(got.prBodies, ["/r/.orch/pr-fix.md"])
  })
})

describe("deleteSpecs", () => {
  let root: string
  let specsDir: string
  let lines: string[]
  const log = (line: string) => lines.push(line)

  function touch(target: string, body = "x") {
    mkdirSync(join(target, ".."), { recursive: true })
    writeFileSync(target, body)
  }

  beforeEach(() => {
    root = join(mkdtempSync(join(base, "repo-")), ".orch")
    specsDir = join(root, "specs")
    mkdirSync(specsDir, { recursive: true })
    lines = []
  })

  afterEach(() => {
    rmSync(join(root, ".."), { recursive: true, force: true })
  })

  test("지시서를 옮기면 옆의 첨부 폴더도 같은 자리로 옮기고, 미리 보기는 줄만 내며 남긴 지시서의 첨부는 그대로 둔다", () => {
    const spec = join(specsDir, "spec-audit.md")
    touch(spec, "브랜치: `feat/audit`\n")
    touch(join(specsDir, "audit", "table.md"), "감사 표")
    const trash = join(root, "..", "trash")
    deleteSpecs({ root, specs: [spec], prBodies: [], live: new Set(), mode: { trash }, apply: false, log })
    assert.ok(lines.includes(`지시서 첨부를 휴지통으로 옮길 것 ${realpathSync(join(specsDir, "audit"))}`), lines.join("\n"))
    assert.equal(existsSync(join(specsDir, "audit", "table.md")), true, "미리 보기는 옮기지 않는다")
    deleteSpecs({ root, specs: [spec], prBodies: [], live: new Set([realpathSync(spec)]), mode: { trash }, apply: true, log })
    assert.equal(existsSync(join(specsDir, "audit", "table.md")), true, "살아 있는 지시서의 첨부는 남긴다")
    deleteSpecs({ root, specs: [spec], prBodies: [], live: new Set(), mode: { trash }, apply: true, log })
    assert.equal(existsSync(join(specsDir, "audit")), false)
    assert.equal(readFileSync(join(trash, ".orch", "specs", "audit", "table.md"), "utf8"), "감사 표")
    assert.ok(
      lines.some((line) => line.startsWith(`지시서 첨부 옮김 ${realpathSync(specsDir)}/audit -> `)),
      lines.join("\n"),
    )
  })

  test("브랜치를 알 수 없는 잘못된 YAML 지시서는 정리 중에 휴지통에 옮기지 않는다", () => {
    const file = join(specsDir, "spec-broken.md")
    touch(file, "---\nversion: 1\n")
    const trash = join(root, "..", "trash")
    const outcome = deleteSpecs({ root, specs: [file], prBodies: [], live: new Set(), mode: { trash }, apply: true, log })
    assert.deepEqual(outcome.removed, [])
    assert.match(outcome.kept[0]?.reason ?? "", /프론트매터/)
    assert.equal(existsSync(file), true)
  })

  test("이름으로 고른 지시서와 PR 본문 가운데 살아 있는 지시서만 남기고 휴지통으로 옮긴다", () => {
    const { specs, prBodies } = specCandidates({ specsDir, name: "a", branch: "feat/a", prNumber: 7 })
    touch(join(specsDir, "spec-a.md"))
    touch(join(specsDir, "a.md"))
    touch(join(root, "pr-a.md"))
    touch(join(root, "pr-7.md"))
    const trash = join(root, "..", "trash")
    const live = new Set([realpathSync(join(specsDir, "a.md"))])
    const got = deleteSpecs({ root, specs, prBodies, live, mode: { trash }, apply: true, log })
    assert.deepEqual(got.removed, [join(specsDir, "spec-a.md"), join(root, "pr-a.md"), join(root, "pr-7.md")])
    assert.deepEqual(got.kept, [{ path: join(specsDir, "a.md"), reason: "살아 있는 dispatch 가 쓴다" }])
    assert.equal(existsSync(join(specsDir, "spec-a.md")), false)
    assert.equal(existsSync(join(trash, ".orch", "specs", "spec-a.md")), true)
    assert.equal(existsSync(join(trash, ".orch", "pr-7.md")), true)
    assert.equal(existsSync(join(root, "pr-7.md")), false)
    assert.equal(existsSync(join(specsDir, "a.md")), true)
  })

  test("live 가 null 이면 지시서와 PR 본문 모두 옮기지 않는다", () => {
    touch(join(specsDir, "spec-a.md"))
    touch(join(root, "pr-a.md"))
    const got = deleteSpecs({
      root,
      specs: [join(specsDir, "spec-a.md")],
      prBodies: [join(root, "pr-a.md")],
      live: null,
      mode: { trash: join(root, "..", "trash") },
      apply: true,
      log,
    })
    assert.deepEqual(got.removed, [])
    assert.deepEqual(
      got.kept.map((k) => k.reason),
      ["살아 있는 지시서 목록을 읽지 못했다", "살아 있는 지시서 목록을 읽지 못했다"],
    )
    assert.equal(existsSync(join(specsDir, "spec-a.md")), true)
    assert.equal(existsSync(join(root, "pr-a.md")), true)
  })

  test("없는 파일은 건너뛰고 root 밖의 파일은 남긴다", () => {
    const outside = join(base, "outside-spec.md")
    touch(outside)
    try {
      const got = deleteSpecs({
        root,
        specs: [join(specsDir, "missing.md"), outside],
        prBodies: [],
        live: new Set(),
        mode: { trash: join(root, "..", "trash") },
        apply: true,
        log,
      })
      assert.deepEqual(got.removed, [])
      assert.deepEqual(got.kept, [{ path: outside, reason: "orch 루트 밖이다" }])
      assert.equal(existsSync(outside), true)
    } finally {
      rmSync(outside, { force: true })
    }
  })

  test("apply 가 false 면 파일을 두고 휴지통으로 옮길 것만 알린다", () => {
    touch(join(specsDir, "spec-a.md"))
    const got = deleteSpecs({ root, specs: [join(specsDir, "spec-a.md")], prBodies: [], live: new Set(), mode: { trash: join(root, "..", "trash") }, apply: false, log })
    assert.deepEqual(got.removed, [join(specsDir, "spec-a.md")])
    assert.equal(existsSync(join(specsDir, "spec-a.md")), true)
    assert.deepEqual(lines, [`지시서를 휴지통으로 옮길 것 ${join(specsDir, "spec-a.md")}`])
  })

  test("스크립트는 지시서를 바로 지우지 않고 deleteSpecs 의 휴지통 이동만 쓴다", () => {
    const scripts = fileURLToPath(new URL("../..", import.meta.url))
    const specFile = fileURLToPath(new URL("./spec.ts", import.meta.url))
    const text = readFileSync(specFile, "utf8")
    const body = text.slice(text.indexOf("export function deleteSpecs"), text.indexOf("export function taskFirstLine"))
    assert.equal(body.includes("unlinkSync"), false)
    assert.equal(body.includes("'delete'"), false)
    const bad: string[] = []
    for (const file of readdirSync(scripts, { recursive: true })) {
      const path = join(scripts, String(file))
      if (!path.endsWith(".ts") || path.endsWith(".spec.ts")) continue
      const source = readFileSync(path, "utf8")
      if (/mode:\s*['"]delete['"]/.test(source)) bad.push(`${path}: mode delete`)
      for (const call of source.matchAll(/deleteSpecs\(\{[\s\S]*?\}\)/g)) {
        if (!call[0].includes("trash")) bad.push(`${path}: trash 없는 deleteSpecs`)
      }
    }
    assert.deepEqual(bad, [])
  })

  test("휴지통 모드는 <휴지통>/<루트 이름>/<상대경로> 로 옮기고 같은 이름에 번호를 붙인다", () => {
    const trash = join(root, "..", "trash")
    const spec = join(specsDir, "spec-a.md")
    const dest = join(trash, ".orch", "specs", "spec-a.md")
    touch(spec, "first")
    deleteSpecs({ root, specs: [spec], prBodies: [], live: new Set(), mode: { trash }, apply: true, log })
    touch(spec, "second")
    const got = deleteSpecs({ root, specs: [spec], prBodies: [], live: new Set(), mode: { trash }, apply: true, log })
    assert.deepEqual(got.removed, [spec])
    assert.equal(existsSync(spec), false)
    assert.equal(readFileSync(dest, "utf8"), "first")
    assert.equal(readFileSync(`${dest}.2`, "utf8"), "second")
    touch(spec, "third")
    deleteSpecs({ root, specs: [spec], prBodies: [], live: new Set(), mode: { trash }, apply: true, log })
    assert.equal(readFileSync(`${dest}.3`, "utf8"), "third")
  })
})

describe("liveSpecPaths", () => {
  const tasks = [
    { id: "t1", status: "dispatched", spec: "지시서 /s/one.md 를 읽고 `/s/common.md` 도 본다. /s/notes.txt 와 x.md 는 아니다" },
    { id: "t2", status: "completed", spec: "지시서 /s/two.md 를 읽는다" },
    { id: "t3", status: "completed", spec: "지시서 /s/three.md 를 읽는다" },
    { id: "t4", status: "ready", spec: "지시서 /s/four.md 를 읽는다" },
    { id: "t5", status: "completed", spec: "지시서 /s/five.md 를 읽는다" },
  ]

  function rules(...list: FakeRule[]) {
    fake.setRules(list)
  }

  function lastCalls(from: number): string[][] {
    return fake
      .calls()
      .slice(from)
      .map((c) => c.argv)
  }

  test("살아 있는 Task 와 살아 있는 dispatch 의 Task 의 지시서를 모은다", () => {
    rules(
      { args: ["task-list"], stdout: envelope({ tasks }) },
      {
        args: ["worker-list"],
        stdout: envelope({
          workers: [
            { taskId: "t3", dispatchStatus: "dispatched" },
            { taskId: "t2", dispatchStatus: "completed" },
          ],
          scope: { source: "flag" },
        }),
      },
    )
    const from = fake.calls().length
    assert.deepEqual(liveSpecPaths("run_x"), new Set(["/s/one.md", "/s/common.md", "/s/three.md"]))
    const argv = lastCalls(from)
    assert.ok(
      argv.some((a) => a.join(" ") === "orchestration task-list --run run_x --json --full"),
      JSON.stringify(argv),
    )
    assert.ok(
      argv.some((a) => a.join(" ") === "orchestration worker-list --run run_x --limit 100 --json --full"),
      JSON.stringify(argv),
    )
  })

  test("worker-list 가 nextCursor 로 두 페이지를 주면 둘째 페이지의 지시서도 살아 있다", () => {
    rules(
      { args: ["task-list"], stdout: envelope({ tasks }) },
      { args: ["worker-list", "--cursor", "c2"], stdout: envelope({ workers: [{ taskId: "t5", dispatchStatus: "running" }], page: { nextCursor: null } }) },
      { args: ["worker-list"], stdout: envelope({ workers: [{ taskId: "t3", dispatchStatus: "pending" }], page: { nextCursor: "c2" } }) },
    )
    const from = fake.calls().length
    assert.deepEqual(liveSpecPaths("run_x"), new Set(["/s/one.md", "/s/common.md", "/s/three.md", "/s/five.md"]))
    assert.ok(
      lastCalls(from).some((a) => a.join(" ") === "orchestration worker-list --run run_x --limit 100 --cursor c2 --json --full"),
      JSON.stringify(lastCalls(from)),
    )
  })

  test("task-list 도 nextCursor 로 끝까지 읽는다", () => {
    rules(
      { args: ["task-list", "--cursor", "k2"], stdout: envelope({ tasks: [{ id: "t9", status: "running", spec: "지시서 /s/nine.md" }] }) },
      { args: ["task-list"], stdout: envelope({ tasks: [], page: { nextCursor: "k2" } }) },
      { args: ["worker-list"], stdout: envelope({ workers: [] }) },
    )
    assert.deepEqual(liveSpecPaths("run_x"), new Set(["/s/nine.md"]))
  })

  test("둘째 페이지 조회가 실패하면 null 이다", () => {
    rules(
      { args: ["task-list"], stdout: envelope({ tasks }) },
      { args: ["worker-list", "--cursor", "c2"], stderr: "boom", code: 1 },
      { args: ["worker-list"], stdout: envelope({ workers: [], page: { nextCursor: "c2" } }) },
    )
    assert.equal(liveSpecPaths("run_x"), null)
  })

  test("같은 cursor 가 다시 오면 null 이다", () => {
    rules({ args: ["task-list"], stdout: envelope({ tasks }) }, { args: ["worker-list"], stdout: envelope({ workers: [], page: { nextCursor: "same" } }) })
    assert.equal(liveSpecPaths("run_x"), null)
  })

  test("조회가 하나라도 실패하면 null 이다", () => {
    rules({ args: ["task-list"], code: 1 }, { args: ["worker-list"], stdout: envelope({ workers: [] }) })
    assert.equal(liveSpecPaths("run_x"), null)
    rules({ args: ["task-list"], stdout: envelope({ tasks }) }, { args: ["worker-list"], stdout: envelope(null) })
    assert.equal(liveSpecPaths("run_x"), null)
  })

  test("run 이 null 이고 scope.source 가 bound 면 null 이다", () => {
    rules({ args: ["task-list"], stdout: envelope({ tasks }) }, { args: ["worker-list"], stdout: envelope({ workers: [], scope: { source: "bound" } }) })
    const from = fake.calls().length
    assert.equal(liveSpecPaths(null), null)
    assert.ok(
      lastCalls(from).every((a) => !a.includes("--run")),
      JSON.stringify(lastCalls(from)),
    )
  })

  test("run 이 null 이고 scope.source 가 all 이면 모든 Run 의 지시서다", () => {
    rules({ args: ["task-list"], stdout: envelope({ tasks }) }, { args: ["worker-list"], stdout: envelope({ workers: [{ taskId: "t3", dispatchStatus: "running" }], scope: { source: "all" } }) })
    assert.deepEqual(liveSpecPaths(null), new Set(["/s/one.md", "/s/common.md", "/s/three.md"]))
  })

  test("run 이 null 이고 worker-list 가 all 이어도 task-list 의 scope.source 가 all 이 아니면 null 이다", () => {
    rules(
      { args: ["task-list"], stdout: envelope({ tasks, scope: { source: "bound" } }) },
      { args: ["worker-list"], stdout: envelope({ workers: [{ taskId: "t3", dispatchStatus: "running" }], scope: { source: "all" } }) },
    )
    assert.equal(liveSpecPaths(null), null)
  })

  test("run 이 null 이고 살아 있는 dispatch 의 taskId 가 task-list 행에 없으면 null 이다", () => {
    // task-list 가 scope 를 알리지 않고 묶인 Run 의 Task 만 준 경우다. t7 은 다른 Run 의 살아 있는 dispatch 다.
    rules(
      { args: ["task-list"], stdout: envelope({ tasks }) },
      {
        args: ["worker-list"],
        stdout: envelope({
          workers: [
            { taskId: "t3", dispatchStatus: "running" },
            { taskId: "t7", dispatchStatus: "dispatched" },
          ],
          scope: { source: "all" },
        }),
      },
    )
    assert.equal(liveSpecPaths(null), null)
  })

  test("run 이 null 이어도 task-list 행에 없는 taskId 가 끝난 dispatch 의 것이면 판정에 쓰지 않는다", () => {
    rules(
      { args: ["task-list"], stdout: envelope({ tasks, scope: { source: "all" } }) },
      {
        args: ["worker-list"],
        stdout: envelope({
          workers: [
            { taskId: "t3", dispatchStatus: "running" },
            { taskId: "t7", dispatchStatus: "completed" },
          ],
          scope: { source: "all" },
        }),
      },
    )
    assert.deepEqual(liveSpecPaths(null), new Set(["/s/one.md", "/s/common.md", "/s/three.md"]))
  })

  test("Run 없는 task-list 가 거절되면 worker 없는 Run 도 모아 살아 있는 지시서를 찾는다", () => {
    rules(
      { args: ["task-list", "--run", "A", "--cursor", "t2"], stdout: envelope({ tasks: [{ id: "t1", status: "completed", spec: "/s/active.md" }] }) },
      { args: ["task-list", "--run", "A"], stdout: envelope({ tasks: [], page: { nextCursor: "t2" } }) },
      { args: ["task-list", "--run", "B"], stdout: envelope({ tasks: [{ id: "t2", status: "pending", spec: "/s/pending.md" }] }) },
      { args: ["task-list"], code: 1, stderr: "run_required" },
      { args: ["run-list", "--cursor", "r2"], stdout: envelope({ runs: [{ id: "B" }], nextCursor: null }) },
      { args: ["run-list"], stdout: envelope({ runs: [{ id: "A" }], nextCursor: "r2" }) },
      { args: ["worker-list"], stdout: envelope({ workers: [{ runId: "A", taskId: "t1", dispatchStatus: "running" }], scope: { source: "all" } }) },
    )
    const from = fake.calls().length
    assert.deepEqual(liveSpecPaths(null), new Set(["/s/active.md", "/s/pending.md"]))
    assert.ok(lastCalls(from).some((args) => args.includes("task-list") && args.includes("B")))
  })

  test("Run 일부를 못 읽거나 살아 있는 worker 의 Run 또는 Task 가 빠지면 전체 판정을 멈춘다", () => {
    const base: FakeRule[] = [
      { args: ["task-list", "--run", "A"], stdout: envelope({ tasks: [{ id: "t1", status: "running", spec: "/s/active.md" }] }) },
      { args: ["task-list"], code: 1, stderr: "run_required" },
      { args: ["run-list"], stdout: envelope({ runs: [{ id: "A" }, { id: "B" }] }) },
      { args: ["worker-list"], stdout: envelope({ workers: [{ runId: "A", taskId: "t1", dispatchStatus: "running" }], scope: { source: "all" } }) },
    ]
    const errors: string[] = []
    rules(...base)
    assert.equal(
      liveSpecPaths(null, undefined, (message) => errors.push(message)),
      null,
    )
    assert.match(errors.join(" "), /Run B/)
    rules({ args: ["run-list"], stdout: envelope({ runs: [] }) }, ...base)
    assert.equal(liveSpecPaths(null), null)
    rules({ args: ["task-list", "--run", "A"], stdout: envelope({ tasks: [] }) }, ...base)
    assert.equal(liveSpecPaths(null), null)
  })

  test("조회 범위와 Run 응답이 잘못되면 실제 실패 이유를 알린다", () => {
    const validWorkers = { args: ["worker-list"], stdout: envelope({ workers: [], scope: { source: "all" } }) }
    const noUnscopedTasks = { args: ["task-list"], code: 1, stderr: "run_required" }
    const cases: { list: FakeRule[]; reason: RegExp }[] = [
      { list: [{ args: ["worker-list"], code: 1, stderr: "worker 조회 실패" }], reason: /worker 조회 실패/ },
      { list: [{ args: ["worker-list"], stdout: envelope({ workers: [], scope: { source: "bound" } }) }], reason: /worker-list.*bound/ },
      { list: [validWorkers, { args: ["task-list"], stdout: envelope({ tasks: [], scope: { source: "bound" } }) }], reason: /task-list.*bound/ },
      { list: [validWorkers, noUnscopedTasks, { args: ["run-list"], stdout: envelope({ runs: [{ id: 9 }] }) }], reason: /Run id.*문자열/ },
      { list: [validWorkers, noUnscopedTasks, { args: ["run-list"], stdout: envelope({ runs: [], nextCursor: "same" }) }], reason: /run-list.*반복/ },
      { list: [validWorkers, noUnscopedTasks, { args: ["run-list"], stdout: envelope({ runs: [], nextCursor: 9 }) }], reason: /cursor.*문자열/ },
    ]
    for (const { list, reason } of cases) {
      const errors: string[] = []
      rules(...list)
      assert.equal(
        liveSpecPaths(null, undefined, (message) => errors.push(message)),
        null,
      )
      assert.match(errors.at(-1) ?? "", reason)
    }
  })

  test("지시서 경로를 실경로로 바꾼다", () => {
    const spec = join(base, "specs-real", "spec-x.md")
    mkdirSync(join(spec, ".."), { recursive: true })
    writeFileSync(spec, "x")
    // macOS 의 임시 폴더는 /var 가 /private/var 를 가리켜, 실경로가 아닌 꼴로 주어도 같은 파일로 본다.
    const alias = spec.replace(/^\/private\//, "/")
    rules({ args: ["task-list"], stdout: envelope({ tasks: [{ id: "tx", status: "running", spec: `지시서 ${alias} 를 읽는다` }] }) }, { args: ["worker-list"], stdout: envelope({ workers: [] }) })
    assert.deepEqual(liveSpecPaths("run_x"), new Set([spec]))
  })

  test("사본을 읽는 Task 의 원본 지시서도 살아 있는 경로로 지킨다", () => {
    const original = join(base, "spec-original.md")
    const worktree = join(base, "worktree")
    mkdirSync(worktree)
    writeFileSync(original, "원본")
    const common = join(worktree, ".orch", "worker-specs", "spec-common.md")
    const copied = copyWorkerSpec(original, base, worktree, common)
    const { line } = workerSpecLine(`지시서 ${original} 를 끝까지 읽는다.`, original, base, worktree, common)
    rules({ args: ["task-list"], stdout: envelope({ tasks: [{ id: "tx", status: "running", spec: line }] }) }, { args: ["worker-list"], stdout: envelope({ workers: [] }) })
    assert.deepEqual(liveSpecPaths("run_x"), new Set([copied, original]))
  })

  test("공백과 따옴표가 있는 원본 지시서도 작업이 살아 있는 동안 정리에서 지킨다", () => {
    const original = join(base, '조사 "원본".md')
    const worktree = join(base, "quoted-spec-worktree")
    mkdirSync(worktree)
    writeFileSync(original, "원본")
    const common = join(worktree, ".orch", "worker-specs", "spec-common.md")
    const { line } = workerSpecLine(`지시서 ${original} 를 끝까지 읽고 수행한다. 못 읽으면 escalation 으로 알린다.`, original, base, worktree, common)
    rules({ args: ["task-list"], stdout: envelope({ tasks: [{ id: "tx", status: "running", spec: line }] }) }, { args: ["worker-list"], stdout: envelope({ workers: [] }) })
    assert.ok(liveSpecPaths("run_x")?.has(original))
  })

  test("백슬래시를 JSON에 기록해도 실제 원본만 해당 Run의 정리 대상이 된다", () => {
    const original = join(base, "spec-name\\part.md")
    const other = join(base, "spec-name\\\\part.md")
    const worktree = join(base, "backslash-spec-worktree")
    mkdirSync(worktree)
    writeFileSync(original, "원본")
    writeFileSync(other, "다른 Run의 지시서")
    const common = join(worktree, ".orch", "worker-specs", "spec-common.md")
    const { line } = workerSpecLine(`지시서 ${original} 를 끝까지 읽고 수행한다. 못 읽으면 escalation 으로 알린다.`, original, base, worktree, common)
    const guide = ` 일을 시작하기 전에 ${join(worktree, "AGENTS.md")} 를 읽고 따른다.`
    for (const spec of [line, line + guide]) {
      rules({ args: ["task-list"], stdout: envelope({ tasks: [{ id: "tx", spec }] }) })
      const paths = runSpecPaths("run_x")
      assert.ok(paths?.has(original))
      assert.ok(!paths.has(other))
    }
  })
})

test("자동 진행 단계는 지시서 머리에 명시한 번호만 읽는다", () => {
  assert.equal(autoStepNumberOf("# 일\n보드 항목 id: a\n자동 진행 단계: 2\n"), 2)
  assert.equal(autoStepNumberOf("# 일\n보드 항목 id: a\n"), null)
  assert.throws(() => autoStepNumberOf("# 일\n자동 진행 단계: 2\n"), /보드 항목 id/)
  assert.throws(() => autoStepNumberOf("# 일\n자동 진행 단계: 2\n## 할 일\n보드 항목 id: a\n"), /보드 항목 id/)
  assert.equal(autoStepNumberOf("# 일\n## 할 일\n자동 진행 단계: 2\n"), null)
  for (const value of ["0", "-1", "1.5", "two", "9007199254740992"]) assert.throws(() => autoStepNumberOf(`# 일\n자동 진행 단계: ${value}\n`))
  assert.throws(() => autoStepNumberOf("# 일\n자동 진행 단계: 2\n자동 진행 단계: 3\n"))
})

test("지시서 머리의 새 보드 항목과 검증 역할만 읽는다", () => {
  for (const text of ["보드 항목: 새로", "- 보드 항목: 새로"]) assert.equal(boardNewOf(text), true)
  for (const text of ["## 할 일\n보드 항목: 새로", "보드 항목: 새 항목", "보드 항목 id: x"]) assert.equal(boardNewOf(text), false)
  assert.equal(workerRoleOf("worker 역할: 검증"), "verify")
  assert.equal(workerRoleOf("worker 역할: 리뷰"), null)
  assert.equal(workerRoleOf("## 할 일\nworker 역할: 검증"), null)
})

test("지시서 머리의 PR 줄 번호를 읽고, 할 일 절 아래와 코드 예시 안의 줄은 읽지 않는다", () => {
  assert.equal(prRowOf("# 제목\n보드 항목 id: a\nPR 줄: 2\n## 할 일\n한다"), 2)
  assert.equal(prRowOf("# 제목\n- PR 줄: `3`\n## 할 일\n한다"), 3)
  assert.equal(prRowOf("# 제목\n## 할 일\nPR 줄: 2"), null)
  assert.equal(prRowOf("# 제목\n```\nPR 줄: 2\n```\n## 할 일\n한다"), null)
  // 번호가 아닌 값은 번호로 읽지 않고 줄 위치만 알려 spec-lint 가 막게 한다
  assert.equal(prRowOf("# 제목\nPR 줄: 화면\n## 할 일\n한다"), null)
  assert.deepEqual(prRowLine("# 제목\nPR 줄: 화면\n## 할 일\n한다"), { text: "화면", line: 2 })
})

describe("줄 형식 지시서의 예시와 표기", () => {
  const FENCED = (...lines: string[]) => ["# 일", "", "```md", ...lines, "```", ""].join("\n")

  test("코드 블록에 든 실행 줄 예시를 실제 값으로 읽지 않는다", () => {
    assert.deepEqual(permissionsOf(`허락: push 만 허락했다.\n${FENCED("허락: PR 생성을 허락했다.")}`), ["push 만 허락했다."])
    assert.equal(boardIdOf(FENCED("보드 항목 id: example")), null)
    assert.equal(boardNewOf(FENCED("보드 항목: 새로")), false)
    assert.equal(boardNoneOf(FENCED("보드 항목 없음: 예시")), null)
    assert.equal(workerRoleOf(FENCED("worker 역할: 검증")), null)
    assert.equal(interimOf(FENCED("중간 과정: #12")), null)
    assert.equal(autoStepNumberOf(`보드 항목 id: a\n${FENCED("자동 진행 단계: 2")}`), null)
  })

  test("머리의 코드 블록에 든 제목에서 머리를 끊지 않는다", () => {
    assert.deepEqual(boardNoneOf(`${FENCED("## 할 일")}보드 항목 없음: 작은 일\n## 할 일\n`), { reason: "작은 일", line: 6 })
    assert.deepEqual(interimOf(`${FENCED("## 할 일")}중간 과정: #12\n`), { pr: "12" })
  })

  test("줄 끝이 CRLF 여도 머리의 값과 할 일 첫 줄을 읽는다", () => {
    assert.deepEqual(boardNoneOf("# 일\r\n보드 항목 없음: 작은 일\r\n"), { reason: "작은 일", line: 2 })
    assert.deepEqual(taskFirstLine("## 할 일 (PR 1)\r\n\r\n루프 없이: 작다\r\n"), { text: "루프 없이: 작다", line: 3 })
  })

  test("빈 중간 과정 줄이 다음 줄의 숫자를 PR 번호로 읽지 않는다", () => {
    assert.equal(interimOf("중간 과정:\n브랜치: `feat/12`\n"), null)
  })

  test("콜론을 굵은 글씨 밖에 적은 허락, worker 선택, experiment 줄도 읽는다", () => {
    assert.deepEqual(permissionsOf("- **허락**: push 를 허락했다."), ["push 를 허락했다."])
    assert.deepEqual(permissionsOf("- **허락:** push 를 허락했다."), ["push 를 허락했다."])
    assert.equal(selectionsOf("**worker 선택**: `codex` `m` effort `low`. 행: review. 이유: 리뷰다.")[0]?.row, "review")
    assert.equal(experimentOf("**experiment**: cmp. 후보: `a` `b` effort `low` / `c` `d` effort `low`.")?.name, "cmp")
  })

  test("완료 기준의 준비됨 보고 요구와 하지 말라는 문장을 가른다", () => {
    const text = (heading: string, line: string) => `머지는 사람이 한다.\n## ${heading}\n- ${line}\n`
    for (const line of ["준비됨 보고는 보내지 않는다.", "PR 을 열고 `준비됨` 보고 없이 끝낸다.", "준비됨 보고를 하지 말고 결과만 보낸다."])
      assert.equal(skipsPrReady(text("완료 기준", line)), true, line)
    for (const line of [
      "준비됨 보고를 보낸다.",
      "준비됨 보고를 보내지 않으면 끝난 것이 아니다.",
      "준비됨 보고 없이 끝내지 않는다.",
      "준비됨 보고를 보내지 않는다면 끝난 것이 아니다.",
      "준비됨 보고 없이 끝난다면 실패다.",
      "CI 가 통과하기 전에는 준비됨 보고를 보내지 않는다.",
      "답이 오기 전에는 준비됨을 보내지 않는다.",
      "독립 리뷰 지적이 남아 있으면 준비됨을 보내지 않는다.",
      "게이트가 실패하면 준비됨 보고를 보내지 말고 고친다.",
      "준비됨 보고를 보내지 않고 끝내지 않는다.",
      "준비됨 보고를 하지 않고 끝내면 안 된다.",
    ])
      assert.equal(skipsPrReady(text("완료 기준", line)), false, line)
    assert.equal(skipsPrReady(text("완료 기준 (이 PR)", "준비됨 보고를 보낸다.")), false)
  })
})

test("보드 항목 id 줄은 굵은 글씨와 띄운 콜론도 같은 id 로 읽고, 코드 블록 안의 것은 정리가 볼 목록에만 넣는다", () => {
  for (const line of [
    "보드 항목 id: x",
    "보드 항목 id : `x`",
    "- **보드 항목 id**: `x`",
    "**보드 항목 id:** x",
    "**보드 항목 id: x**",
    "**보드 항목 id: `x`**",
    "보드 항목 id: **`x`**",
    "보드 항목 id: **x**",
    "**보드 항목 id:** **`x`**",
  ]) {
    assert.deepEqual(boardIdOf(line), { id: "x", note: "" }, line)
    assert.deepEqual(boardIdsOf(line), ["x"], line)
  }
  for (const line of ["보드 항목 id: **`x`** (5단계)", "보드 항목 id: **x** (5단계)"]) assert.deepEqual(boardIdOf(line), { id: "x", note: "(5단계)" }, line)
  const text = "보드 항목 id: a\n```\n보드 항목 id: `b`\n보드 항목 id: <id>\n```\n"
  assert.equal(boardIdOf(text)?.id, "a")
  assert.deepEqual(boardIdsOf(text), ["a", "b"])
  assert.deepEqual(boardIdsOf("# 보드 항목이 없는 지시서\n보드 항목 id:\n## 할 일\n"), [])
})
