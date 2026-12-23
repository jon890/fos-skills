// 정리가 끝난 저장소 몫 개선 후보만 휴지통으로 옮기는 것을 본다(steps/feedback.ts). 휴지통은 임시 폴더다.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { describe, test } from "node:test"
import { exists, fx, gone, has, lacks, runSweep, sweepCalls, worktree } from "../../tests/fixtures/cleanup-sweep.ts"
import { render } from "../lib/records/feedback.ts"
import { sweepLine } from "./steps/output.ts"

const MERGED = { state: "MERGED" }
const trashed = (name: string) => join(fx.env.ORCH_FEEDBACK_TRASH!, basename(fx.repo), name)

function candidate(slug: string, status: string, target = "이 저장소"): string {
  const dir = join(fx.repo, ".orch/feedback")
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${slug}.md`)
  writeFileSync(file, render(slug, { 스킬: "orch", 대상: target, 상황: "실행", 문제: "실패", "바라는 기능": "개선", 근거: "로그", 판단: "유의미", 상태: status }))
  return file
}

describe("끝난 저장소 몫 개선 후보", () => {
  test("기각, 머지된 채택, 대표가 남은 중복 기각을 휴지통으로 옮긴다", async () => {
    fx.prViews = { "41": MERGED }
    const representative = candidate("representative", "후보")
    const files = [candidate("rejected", "기각(효과 없음)"), candidate("merged", "채택 #41"), candidate("duplicate", "기각(중복: representative)")]
    const text = readFileSync(files[1], "utf8")
    const out = await runSweep(["--apply"])
    for (const file of files) {
      gone(file, out)
      exists(trashed(basename(file)), out)
    }
    assert.equal(readFileSync(trashed("merged.md"), "utf8"), text)
    exists(representative, out)
  })

  test("열린 PR, 머지 없이 닫힌 PR, 조회하지 못한 PR, 보류, 후보는 남긴다", async () => {
    fx.prViews = { "41": MERGED, "42": { state: "OPEN" }, "43": { state: "CLOSED" } }
    const ended = candidate("merged", "채택 #41")
    const unknown = candidate("unknown", "채택 #49")
    const stay = [candidate("open", "채택 #42"), candidate("closed", "채택 #43"), unknown, candidate("held", "보류(근거 부족)"), candidate("fresh", "후보")]
    const out = await runSweep(["--apply"])
    gone(ended, out)
    for (const file of stay) exists(file, out)
    has(out, `개선 후보를 남긴다 ${unknown}: PR #49 조회 실패`)
  })

  test("core 후보, 대상 칸이 빈 후보, 읽지 못하는 파일은 끝난 상태여도 남긴다", async () => {
    fx.prViews = { "41": MERGED }
    const noTarget = candidate("no-target", "기각(효과 없음)")
    writeFileSync(noTarget, readFileSync(noTarget, "utf8").replace("- 대상: 이 저장소\n", ""))
    const emptyTarget = candidate("empty-target", "기각(효과 없음)")
    writeFileSync(emptyTarget, readFileSync(emptyTarget, "utf8").replace("- 대상: 이 저장소", "- 대상: "))
    const broken = candidate("broken", "기각(효과 없음)")
    writeFileSync(broken, "옛 메모\n- 상태: 기각(효과 없음)\n")
    const stay = [candidate("core-rejected", "기각(효과 없음)", "core 스킬"), candidate("core-merged", "채택 #41", "core 스킬"), noTarget, emptyTarget, broken]
    const out = await runSweep(["--apply"])
    for (const file of stay) exists(file, out)
    assert.equal(sweepCalls("pulls.byNumbers").length, 0)
  })

  test("휴지통에 같은 이름이 있으면 덮어쓰지 않고 두 파일을 모두 남긴다", async () => {
    mkdirSync(trashed("."), { recursive: true })
    writeFileSync(trashed("rejected.md"), "먼저 있던 파일\n")
    const file = candidate("rejected", "기각(효과 없음)")
    const text = readFileSync(file, "utf8")
    const out = await runSweep(["--apply"])
    gone(file, out)
    assert.equal(readFileSync(trashed("rejected.md"), "utf8"), "먼저 있던 파일\n")
    assert.equal(readFileSync(trashed("rejected.md.2"), "utf8"), text)
  })

  test("PR 상태는 후보 수와 관계없이 묶어 묻고, 조회가 실패하면 하나씩 다시 묻지 않고 남긴다", async () => {
    const numbers = Array.from({ length: 30 }, (_, i) => 101 + i)
    fx.prViews = Object.fromEntries(numbers.map((n) => [String(n), MERGED]))
    const files = numbers.map((n) => candidate(`merged-${n}`, `채택 #${n}`))
    const rejected = candidate("rejected", "기각(효과 없음)")
    fx.ghFailOn = ["pullRequest(number:"]
    const failed = await runSweep(["--apply"])
    for (const file of files) exists(file, failed)
    gone(rejected, failed)
    assert.deepEqual([sweepCalls("pulls.byNumbers").length, sweepCalls("pulls.viewJson").length], [1, 0])
    fx.ghFailOn = []
    const out = await runSweep(["--apply"])
    for (const file of files) gone(file, out)
    assert.equal(sweepCalls("pulls.byNumbers").length, 2)
  })

  test("워크트리 경로로 정리해도 주 checkout 이름의 휴지통 폴더로 옮긴다", async () => {
    const file = candidate("rejected", "기각(효과 없음)")
    const out = await runSweep(["--apply"], { repos: [worktree("linked")] })
    gone(file, out)
    exists(trashed("rejected.md"), out)
  })

  test("채택한 후보가 없으면 PR 을 조회하지 않는다", async () => {
    candidate("fresh", "후보")
    const rejected = candidate("rejected", "기각(효과 없음)")
    gone(rejected, await runSweep(["--apply"]))
    assert.equal(sweepCalls("pulls.byNumbers").length, 0)
  })

  test("적용하지 않으면 옮길 후보만 보여 주고 파일을 그대로 둔다", async () => {
    fx.prViews = { "41": MERGED }
    const files = [candidate("rejected", "기각(효과 없음)"), candidate("merged", "채택 #41")]
    const out = await runSweep()
    has(out, `개선 후보를 휴지통으로 옮길 것 ${files[0]}: 기각(효과 없음)`)
    has(out, `개선 후보를 휴지통으로 옮길 것 ${files[1]}: PR #41 MERGED`)
    lacks(out, "개선 후보 옮김")
    for (const file of files) exists(file, out)
  })

  test("짧은 출력은 이유에 콜론이 있어도 파일 경로를 온전히 보여 준다", () => {
    const short = (line: string) => sweepLine(line, { path: null })
    assert.equal(short("개선 후보를 휴지통으로 옮길 것 /r/a.md: 기각(중복: b)"), "WOULD-REMOVE /r/a.md")
    assert.equal(short("개선 후보 옮김 /r/a.md -> /t/a.md: 기각(중복: b)"), "REMOVED /r/a.md")
    assert.equal(short("개선 후보를 남긴다 /r/a.md: PR #49 조회 실패"), "KEPT /r/a.md PR #49 조회 실패")
  })
})
