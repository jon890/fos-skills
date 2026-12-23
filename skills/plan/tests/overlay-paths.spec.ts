// overlay_paths 의 명령 경계 테스트. references/monorepo.md 의 판정 순서를 임시 저장소에서 JSON 출력으로 본다.

import assert from "node:assert/strict"
import { join } from "node:path"
import { test } from "node:test"
import { OVERLAY, Repo, run, type Result } from "./fixtures.ts"

const LAYOUT = (sub: string, prefix: string) => `## 저장소 배치\n\n| 값 | 값 |\n| --- | --- |\n| docs 경로 | \`${sub}/docs/\` |\n| plan 접두사 | \`${prefix}\` |\n`

type Output = { monorepo: boolean; subprojects: string[]; targets: string[]; reason: string | null; search: Record<string, string[]> }

function repo(): Repo {
  const r = new Repo("plan-overlay-", true)
  r.file(".claude/verify-overlay.md", "루트")
  r.file("CLAUDE.md", "지침")
  return r
}

function monorepo(r: Repo): void {
  r.file("frontend/.claude/plan-overlay.md", LAYOUT("frontend", "fe-"))
  r.file("frontend/.claude/verify-overlay.md", "프론트")
  r.file("backend/.claude/plan-overlay.md", LAYOUT("backend", "be-"))
  r.file("backend/CLAUDE.md", "백엔드 지침")
}

function main(r: Repo, args: string[], opts: { skill?: string; cwd?: string; input?: string } = {}): { code: number | null; out: Output | null; result: Result } {
  const result = r.run(OVERLAY, ["--skill", opts.skill ?? "verify", ...args], { input: opts.input ?? "" })
  return { code: result.code, out: result.stdout ? (JSON.parse(result.stdout) as Output) : null, result }
}

const existing = (paths: string[]) => paths.filter((p) => !p.startsWith("(없음)"))

test("이름이 바뀐 스킬은 옛 오버레이를 무시하고 새 이름만 읽는다", () => {
  // 삭제한 이름은 조각으로 구성해 현재 사용법 검색과 회귀 사례를 구분한다.
  for (const [name, old] of [
    ["plan", "planning"],
    ["implementation", ["build", "with", "teams"].join("-")],
  ]) {
    for (const scope of [null, "backend"]) {
      const r = repo()
      const directory = scope ? `${scope}/.claude` : ".claude"
      const args = scope ? ["--sub", scope] : []
      r.file(`${directory}/${old}-overlay.md`, "옛 설정")
      const { code, out, result } = main(r, args, { skill: name })
      const paths = out!.search[scope ?? "."]
      assert.equal(code, 0)
      assert.ok(!paths.some((p) => p.includes(`${old}-overlay.md`)))
      assert.ok(!existing(paths).some((p) => p.endsWith(`/${name}-overlay.md`)))
      assert.equal(result.stderr, "")
      r.file(`.claude/${name}-overlay.md`, "루트 설정")
      if (scope) r.file(`${directory}/${name}-overlay.md`, "하위 설정")
      const current = existing(main(r, args, { skill: name }).out!.search[scope ?? "."])
      assert.ok(current.includes(`${directory}/${name}-overlay.md`))
      if (scope) assert.ok(current.indexOf(`${directory}/${name}-overlay.md`) < current.indexOf(`.claude/${name}-overlay.md`))
    }
  }
})

test("docs-audit 는 옛 이름 docs-check 오버레이를 읽지 않는다", () => {
  for (const scope of [null, "backend"]) {
    const r = repo()
    const directory = scope ? `${scope}/.claude` : ".claude"
    if (scope) r.file("backend/.claude/plan-overlay.md", LAYOUT("backend", "be-"))
    r.file(`${directory}/docs-check-overlay.md`, "설정")
    const { code, out, result } = main(r, scope ? ["--sub", scope] : [], { skill: "docs-audit" })
    const label = String(scope)
    assert.equal(code, 0, label)
    assert.ok(!out!.search[scope ?? "."].some((p) => p.includes("docs-check")), label)
    assert.equal(result.stderr, "", label)
    r.file(`${directory}/docs-audit-overlay.md`, "설정")
    assert.ok(existing(main(r, scope ? ["--sub", scope] : [], { skill: "docs-audit" }).out!.search[scope ?? "."]).includes(`${directory}/docs-audit-overlay.md`), label)
  }
})

test("docs-consolidate 는 자기 오버레이가 없을 때만 docs-audit 오버레이를 읽는다", () => {
  const cases: [boolean, boolean][] = [
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ]
  for (const [own, audit] of cases) {
    const r = repo()
    if (own) r.file(".claude/docs-consolidate-overlay.md", "설정")
    if (audit) r.file(".claude/docs-audit-overlay.md", "설정")
    r.file(".claude/docs-check-overlay.md", "옛 이름")
    const { code, out, result } = main(r, [], { skill: "docs-consolidate" })
    assert.equal(code, 0)
    const paths = out!.search["."]
    const here = existing(paths)
    const label = JSON.stringify({ own, audit })
    assert.equal(here.includes(".claude/docs-consolidate-overlay.md"), own, label)
    assert.equal(here.includes(".claude/docs-audit-overlay.md"), audit && !own, label)
    assert.equal(
      paths.some((p) => p.includes("docs-audit-overlay.md")),
      !own,
      label,
    )
    assert.ok(!paths.some((p) => p.includes("docs-check")), label)
    assert.equal(result.stderr, "", label)
  }
})

test("docs-consolidate 는 하위 프로젝트와 루트에서 따로 자기 오버레이를 본다", () => {
  const r = repo()
  monorepo(r)
  r.file("backend/.claude/docs-consolidate-overlay.md", "하위")
  r.file(".claude/docs-audit-overlay.md", "루트")
  const paths = main(r, ["--sub", "backend"], { skill: "docs-consolidate" }).out!.search.backend
  assert.ok(!paths.some((p) => p.includes("backend/.claude/docs-audit-overlay.md")))
  assert.ok(paths.indexOf("backend/.claude/docs-consolidate-overlay.md") < paths.indexOf(".claude/docs-audit-overlay.md"))
  assert.ok(existing(paths).includes(".claude/docs-audit-overlay.md"))
})

test("pr-review 는 폴더마다 옛 이름 review-fix 의 설정을 먼저 내고 둘 다 읽게 한다", () => {
  const files = (directory: string) => [`${directory}review-fix-overlay.md`, `${directory}pr-review-overlay.md`]
  const r = repo()
  for (const file of files(".claude/")) r.file(file, "루트")
  assert.deepEqual(main(r, [], { skill: "pr-review" }).out!.search["."].slice(0, 3), [...files(".claude/"), "CLAUDE.md"])

  // 하위 프로젝트에 옛 설정만 있어도 그 폴더를 하위 프로젝트로 보고 읽는다
  r.file("frontend/.claude/review-fix-overlay.md", "프론트")
  const { code, out } = main(r, ["frontend/a.ts"], { skill: "pr-review" })
  assert.equal(code, 0)
  assert.deepEqual(existing(out!.search.frontend).slice(0, 3), ["frontend/.claude/review-fix-overlay.md", ...files(".claude/")])
  r.file("frontend/.claude/pr-review-overlay.md", "프론트")
  assert.deepEqual(existing(main(r, ["frontend/a.ts"], { skill: "pr-review" }).out!.search.frontend).slice(0, 4), [...files("frontend/.claude/"), ...files(".claude/")])
})

test("pr-review 의 설정이 없으면 두 이름을 모두 (없음) 으로 내고, 다른 스킬에는 옛 이름을 내지 않는다", () => {
  const r = repo()
  const missing = main(r, [], { skill: "pr-review" }).out!.search["."].filter((p) => p.endsWith("-overlay.md"))
  assert.deepEqual(missing, ["(없음) .claude/review-fix-overlay.md", "(없음) .claude/pr-review-overlay.md"])
  assert.ok(!main(r, []).out!.search["."].some((p) => p.includes("review-fix")))
})

test("단일 저장소는 이전 순서를 지킨다", () => {
  const { code, out } = main(repo(), ["src/app.ts"])
  assert.equal(code, 0)
  assert.equal(out!.monorepo, false)
  assert.deepEqual(out!.search["."].slice(0, 2), [".claude/verify-overlay.md", "CLAUDE.md"])
})

test("경로가 한 하위 프로젝트에 있으면 그것이 대상이다", () => {
  const r = repo()
  monorepo(r)
  const { code, out } = main(r, ["frontend/src/app.ts", "frontend/docs/flow.md"])
  assert.deepEqual([code, out!.targets, out!.reason], [0, ["frontend"], "paths"])
  assert.deepEqual(out!.search.frontend.slice(0, 3), ["frontend/.claude/verify-overlay.md", ".claude/verify-overlay.md", "CLAUDE.md"])
})

test("하위 프로젝트의 지침 파일은 루트 지침보다 앞선다", () => {
  const r = repo()
  monorepo(r)
  const { out } = main(r, ["backend/src/App.java"])
  assert.deepEqual(out!.search.backend.slice(0, 3), [".claude/verify-overlay.md", "backend/CLAUDE.md", "CLAUDE.md"])
})

test("경로가 여러 하위 프로젝트에 걸치면 둘 다 낸다", () => {
  const r = repo()
  monorepo(r)
  const { code, out } = main(r, ["-"], { input: "frontend/a.ts\nbackend/B.java\n" })
  assert.deepEqual([code, out!.targets], [0, ["backend", "frontend"]])
})

test("루트 경로가 섞이면 정하지 못해 1 로 끝난다", () => {
  const r = repo()
  monorepo(r)
  const { code, out } = main(r, ["frontend/a.ts", "README.md"])
  assert.deepEqual([code, out!.targets], [1, []])
})

test("plan 접두사가 하위 프로젝트를 고른다", () => {
  const r = repo()
  monorepo(r)
  const { code, out } = main(r, ["--plan", "be-plan027-login"])
  assert.deepEqual([code, out!.targets, out!.reason], [0, ["backend"], "plan"])
})

test("접두사 없는 plan 은 접두사 있는 하위 프로젝트와 맞지 않는다", () => {
  const r = repo()
  monorepo(r)
  assert.equal(main(r, ["--plan", "plan027-login"]).code, 1)
})

test("사용자가 고른 하위 프로젝트가 이기고 있어야 한다", () => {
  const r = repo()
  monorepo(r)
  const picked = main(r, ["--sub", "backend", "frontend/a.ts"])
  assert.deepEqual([picked.code, picked.out!.targets, picked.out!.reason], [0, ["backend"], "user"])
  assert.equal(main(r, ["--sub", "infra"]).code, 2)
})

test("cwd 가 하위 프로젝트 안이면 그것이 대상이다", () => {
  const r = repo()
  monorepo(r)
  assert.equal(r.run(OVERLAY, ["--skill", "verify"]).code, 1, "루트에서는 정하지 못한다")
  const done = run(OVERLAY, { cwd: join(r.root, "frontend"), args: ["--skill", "verify"] })
  const out = JSON.parse(done.stdout) as Output
  assert.deepEqual([done.code, out.targets, out.reason], [0, ["frontend"], "cwd"])
})

test("오버레이가 없는 디렉터리는 하위 프로젝트가 아니다", () => {
  const r = repo()
  r.file("scripts/.claude/settings.json", "{}")
  const { code, out } = main(r, ["scripts/x.sh"])
  assert.deepEqual([code, out!.monorepo], [0, false])
})

test("옵션: 고유 접두와 사용법 오류", () => {
  const r = repo()
  monorepo(r)
  const picked = r.run(OVERLAY, ["--skill", "verify", "--su", "backend"])
  assert.equal(picked.code, 0)
  assert.equal((JSON.parse(picked.stdout) as Output).reason, "user")
  assert.equal(r.run(OVERLAY, []).code, 2)
  assert.equal(r.run(OVERLAY, ["--skill"]).code, 2)
  assert.equal(r.run(OVERLAY, ["--skill", "verify", "--nope"]).code, 2)
  assert.equal(r.run(OVERLAY, ["--help"]).code, 0)
})

test("git 저장소 밖에서는 실행하지 못해 2 로 끝난다", () => {
  const outside = new Repo("plan-overlay-outside-")
  const done = outside.run(OVERLAY, ["--skill", "verify"])
  assert.equal(done.code, 2)
  assert.equal(done.stdout, "")
})
