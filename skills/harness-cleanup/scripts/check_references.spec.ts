// check_references 가 깨진 참조를 조용히 통과시키거나 실재하는 참조를 깨졌다고 내던 결함의 회귀 테스트.

import assert from "node:assert/strict"
import { join } from "node:path"
import { describe, test } from "node:test"
import { tempDir } from "../../../modules/testkit/temp.ts"
import { homeEnv, Repo, write } from "../tests/helpers.ts"

// 깨진 참조 줄만 `파일:줄 [종류] 대상` 으로 낸다
function broken(files: Record<string, string>, home = tempDir("hc-home-")): string[] {
  const r = new Repo("hc-ref-")
  for (const [path, text] of Object.entries(files)) r.file(path, text)
  const done = r.run("check_references", [r.root], { env: homeEnv(home) })
  const found = done.stdout.split("\n").flatMap((line) => (/^ {2}\S/.test(line) ? [line.trim().replace(/ +/g, " ")] : []))
  assert.equal(done.code, found.length ? 1 : 0, done.stdout + done.stderr)
  return found
}

describe("제목", () => {
  test("코드 블록 안의 # 주석과 굵은 글씨는 제목이 아니다", () => {
    const guide = "# 지침\n\n```bash\n# 설치\nnpm ci\n**배포.**\n```\n"
    assert.deepEqual(broken({ "AGENTS.md": guide, "CLAUDE.md": '`AGENTS.md` 의 「설치」 를 따른다.\n`AGENTS.md` 의 "설치" 섹션을 따른다.\n`AGENTS.md` 의 「배포」 를 따른다.\n' }), [
      "CLAUDE.md:1 [절 제목] AGENTS.md → 「설치」",
      'CLAUDE.md:2 [섹션명] AGENTS.md → "설치"',
      "CLAUDE.md:3 [절 제목] AGENTS.md → 「배포」",
    ])
  })

  test('"섹션" 참조도 참조하는 파일 옆의 문서를 먼저 본다', () => {
    const files = { "AGENTS.md": "# 공통\n", "pkg/AGENTS.md": "# 패키지\n\n## 배포\n" }
    assert.deepEqual(broken({ ...files, "pkg/CLAUDE.md": '`AGENTS.md` 의 "배포" 섹션을 따른다.\n' }), [])
    assert.deepEqual(broken({ ...files, "pkg/CLAUDE.md": '`AGENTS.md` 의 "공통" 섹션을 따른다.\n' }), ['pkg/CLAUDE.md:1 [섹션명] AGENTS.md → "공통"'])
  })
})

describe("링크", () => {
  test("제목을 붙이거나 꺾쇠로 감싼 링크도 본다", () => {
    const text = "[가](docs/none.md \"제목\")\n[나](<docs/no ne.md>)\n[다](docs/none.md#x '제목')\n"
    assert.deepEqual(broken({ "CLAUDE.md": text }), ["CLAUDE.md:1 [링크] docs/none.md", "CLAUDE.md:2 [링크] docs/no ne.md", "CLAUDE.md:3 [링크] docs/none.md#x"])
    assert.deepEqual(broken({ "CLAUDE.md": text, "docs/none.md": "# x\n", "docs/no ne.md": "# x\n" }), [])
  })

  test("퍼센트로 적은 경로는 풀어서 찾는다", () => {
    const text = "[가](docs/my%20file.md) [나](docs/%EA%B0%80.md#x) [다](docs/%EB%82%98.md) [라](docs/50%.md)\n"
    assert.deepEqual(broken({ "CLAUDE.md": text, "docs/my file.md": "# x\n", "docs/가.md": "# x\n", "docs/50%.md": "# x\n" }), ["CLAUDE.md:1 [링크] docs/%EB%82%98.md"])
  })
})

test("백틱으로 감싼 한글 경로도 본다", () => {
  assert.deepEqual(broken({ "CLAUDE.md": "`docs/없는-가이드.md` 와 `docs/있는-가이드.md` 와 `docs/한글/없는폴더/`\n", "docs/있는-가이드.md": "# x\n" }), [
    "CLAUDE.md:1 [경로] docs/없는-가이드.md",
    "CLAUDE.md:1 [경로] docs/한글/없는폴더/",
  ])
})

test("홈의 .agents/skills 에 설치한 스킬도 설치된 스킬이다", () => {
  const home = tempDir("hc-home-")
  write(join(home, ".agents/skills/from-agents/SKILL.md"), "---\nname: from-agents\n---\n")
  assert.deepEqual(broken({ "CLAUDE.md": "`from-agents` 스킬을 쓴다.\n" }, home), [])
})
