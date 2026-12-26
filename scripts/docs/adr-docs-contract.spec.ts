// spec, technical-design, implementation, verify, pr-review, docs-audit 가 같은 검사기 adr-docs.ts 를 부르고,
// 지운 옛 ADR 검사기를 부르는 문서가 남지 않았는지 본다. 여러 스킬에 걸친 계약이라 저장소 테스트에 둔다.
// plan 은 팀으로 내보내는 스킬이라 그 tests/ 는 자기 폴더 밖을 읽지 않는다(scripts/team-export/exported-imports.spec.ts).

import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { keepSection } from "../../skills/plan/hooks/adr-write.ts"

const SKILLS = fileURLToPath(new URL("../../skills/", import.meta.url))
const read = (path: string) => readFileSync(`${SKILLS}${path}`, "utf8")
const OLD = "check_adr_layout"

describe("adr-docs.ts 를 부르는 스킬 문서", () => {
  const callers: [string, RegExp][] = [
    ["spec/SKILL.md", /adr-docs\.ts" check --changed-since "\$BASE"/],
    ["technical-design/SKILL.md", /adr-docs\.ts" write-index[\s\S]*adr-docs\.ts" check --changed-since "\$BASE"/],
    ["technical-design/references/adr-rules.md", /adr-docs\.ts" write-index[\s\S]*adr-docs\.ts" check --changed-since "\$BASE"/],
    ["implementation/SKILL.md", /adr-docs\.ts" check --changed-since "\$BASE"/],
    ["implementation/references/step-finish.md", /adr-docs\.ts" check --changed-since "\$BASE"/],
    ["verify/SKILL.md", /adr-docs\.ts" check --changed-since "\$BASE"/],
    ["pr-review/references/fix.md", /adr-docs\.ts" check --changed-since "\$BASE"/],
    ["docs-audit/SKILL.md", /adr-docs\.ts" check --scope "\$SCOPE"/],
  ]
  for (const [path, call] of callers) {
    test(`${path} 가 검사기를 부르고 옛 검사기를 부르지 않는다`, () => {
      const text = read(path)
      assert.match(text, call)
      assert.ok(!text.includes(OLD), `${path} 에 ${OLD} 가 남았다`)
    })
  }

  test("부르는 문서는 ADR 인자를 조립하지 않는다. 검사기가 루트 plan 오버레이를 직접 읽는다", () => {
    for (const [path] of [...callers, ["plan/references/monorepo.md"]]) {
      const text = read(path)
      for (const line of text.split("\n").filter((l) => /adr-docs\.ts" (check|write-index)/.test(l))) {
        assert.ok(!/\$ADR_(ARGS|DIRS)|--adr-dir|--archive-dir-name|--flat|--delete|--index/.test(line), `${path} 의 호출 줄이 오버레이 값을 인자로 넘긴다: ${line}`)
      }
      assert.ok(!/\$ADR_(ARGS|DIRS)/.test(text), `${path} 에 옛 인자 표기가 남았다`)
    }
  })

  test("인자 만드는 법은 plan 의 monorepo.md 한 곳에 있다", () => {
    const text = read("plan/references/monorepo.md")
    for (const row of ["ADR 폴더", "ADR 색인 생성", "ADR 대체 배치", "ADR 폴더 주제", "ADR 개정 방식", "기능 폴더 배치", "기능 영역", "기능 폴더 제외"])
      assert.match(text, new RegExp(`^\\| ${row} \\|.*adr-docs\\.ts`, "m"))
    assert.ok(!text.includes(OLD))
  })

  test("작성 훅은 adr-rules.md 의 남길 조건과 옮길 자리의 표를 읽는다", async () => {
    const section = (await keepSection(`${SKILLS}technical-design/references/adr-rules.md`)) ?? ""
    assert.match(section, /^3\. 코드와 설정만 읽어서는/m)
    assert.match(section, /^\| 제품, 화면, 운영 정책과 업무 규칙 \| .*도메인 규칙 자리/m)
    assert.doesNotMatch(section, /\]\(|^## /m)
  })

  test("옛 검사기 파일이 없다", () => {
    assert.equal(existsSync(`${SKILLS}plan/scripts/${OLD}.py`), false)
  })
})
