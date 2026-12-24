// 스킬 문서가 `$SKILL_DIR/scripts/<이름>` 과 상대 링크, 새 꼴 `orch <묶음> <동작>` 으로 부르는 스크립트가 모두 있는지 본다.
// 문서가 orch 스크립트를 옛 진입점이나 파일 경로로 부르지 않는지도 본다(docs/features/orch/orch-cli/spec.md 의 REQ8).
//
// 문서만 고치고 스크립트를 빠뜨리거나 이름을 바꾸면, 설치한 쪽은 그 단계에서 「파일이 없다」 로 멈춘다.
// doctor의 문서 판정 함수를 직접 불러 Orca·질문·설치 환경과 분리한다.

import assert from "node:assert/strict"
import { globSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import { tempDir } from "../../modules/testkit/temp.ts"
import { checkScripts } from "../../skills/orch/scripts/doctor/orch-doctor.ts"
import { withRun } from "../../skills/orch/scripts/lib/proc.ts"
import { entryNames, oldCallFinder } from "./command-refs.ts"

const ROOT = join(import.meta.dirname, "..", "..")
// 기록이라 옛 꼴이 남는 곳. 기능 문서, 변경 이력, ADR
const SKIP = ["docs/features/orch/orch-cli/", "skills/orch/CHANGELOG.md", "docs/adr/"]

// 보드의 요청문(코디네이터에게 보내는 글)에서 orch 스크립트를 파일로 부르는 줄. 요청문은 Markdown 이 아니라 경로 꼴이 다르다.
// `//` 주석이 가리키는 경로는 보지 않는다
function oldPromptCalls(rel: string, text: string, joined: string): string[] {
  const prompt = new RegExp(`skills/orch/scripts/(?:[a-z]+/)?(?:${joined})\\.ts|(?<![\\p{L}\\p{N}_])(?:${joined})\\.ts 답장`, "u")
  return text.split("\n").flatMap((row, i) => (prompt.test(row.replace(/(?:^|\s)\/\/.*$/, "")) ? [`${rel}:${i + 1}: ${row.trim().slice(0, 120)}`] : []))
}

describe("문서가 부르는 스크립트", () => {
  const skills = [...globSync("skills/*/SKILL.md", { cwd: ROOT }), ...globSync("export-only-skills/*/SKILL.md", { cwd: ROOT })].map((p) => dirname(p)).sort()

  test("스킬이 있다", () => assert.ok(skills.length > 0))

  for (const skill of skills) {
    test(`${skill} 의 문서가 부르는 스크립트가 있다`, () => {
      const done = withRun(
        (argv) => assert.fail(`문서 판정이 외부 명령을 불렀다: ${argv.join(" ")}`),
        () => checkScripts(join(ROOT, skill)),
      )
      assert.equal(done.code, 0, done.lines.join("\n"))
      assert.match(done.lines.join("\n"), /^OK-SCRIPTS \d+$/)
    })
  }

  test("없는 파일은 문서와 줄 번호를 알리고 파일을 만들면 통과한다", (t) => {
    const skill = tempDir("doc-script-refs-", t)
    writeFileSync(join(skill, "SKILL.md"), "# 임시 스킬\n`$SKILL_DIR/scripts/missing.ts`\n")
    assert.deepEqual(checkScripts(skill), { code: 1, lines: ["MISSING SKILL.md:2 scripts/missing.ts"] })
    mkdirSync(join(skill, "scripts"))
    writeFileSync(join(skill, "scripts/missing.ts"), "")
    assert.deepEqual(checkScripts(skill), { code: 0, lines: ["OK-SCRIPTS 1"] })
  })

  test("보드 요청문은 어느 따옴표로 쓰고 줄의 어디에서 시작해도 옛 꼴을 잡고, 주석의 경로는 잡지 않는다", () => {
    const call = "node skills/orch/scripts/merge/merge_queue.ts 로 돌려 줘."
    const rows = [`'${call}',`, `"${call}",`, `\`${call}\`,`, `...(rows.length ? ["${call}"] : []),`, `// ${call}`, `run() // "x" 는 ${call}`]
    assert.deepEqual(
      oldPromptCalls("a.js", rows.map((row) => `  ${row}`).join("\n"), "merge_queue"),
      rows.slice(0, 4).map((row, i) => `a.js:${i + 1}: ${row}`),
    )
  })

  test("문서는 orch 를 새 꼴로 부른다", () => {
    const scripts = globSync("skills/orch/scripts/**/*", { cwd: ROOT })
    const oldCalls = oldCallFinder(scripts)
    const joined = entryNames(scripts)
    assert.ok(joined.split("|").includes("merge_queue"))
    const files = ["README.md", ...["skills", "export-only-skills", "docs", "extensions"].flatMap((top) => globSync(`${top}/**/*.md`, { cwd: ROOT }))]
    const found: string[] = []
    for (const rel of files) {
      if (SKIP.some((skip) => rel.startsWith(skip)) || rel.includes("/tests/")) continue
      found.push(...oldCalls(rel, readFileSync(join(ROOT, rel), "utf8")))
    }
    const register = "extensions/work-board/hooks/register.js"
    found.push(...oldPromptCalls(register, readFileSync(join(ROOT, register), "utf8"), joined))
    assert.deepEqual(found, [], "orch 는 `orch <묶음> <동작>` 으로 부른다. 호환 설명이면 그 줄이나 윗줄에 orch-compat 를 둔다")
  })
})
