// spec 스킬의 공통 양식과 plan 스킬의 양식 검사가 같은 절을 요구하는지 본다.
// 양식은 spec 이, 검사의 필수 절은 plan 의 doc-forms.ts 가 갖는다. 두 스킬은 서로 import 하지 않아 저장소 테스트가 맞춘다.

import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { adrViolations, compareDoc, type Kind, REQUIRED_ADR_ITEMS, REQUIRED_SECTIONS } from "../../skills/plan/scripts/doc-forms.ts"

const SPEC = join(import.meta.dirname, "..", "..", "skills", "spec")
const FORMS = join(SPEC, "templates", "project-docs")
const form = (name: string) => readFileSync(join(FORMS, `${name}.md`), "utf8")

// 안내 주석 자리에 내용을 적고 예시 링크의 백틱을 벗긴다. 표시는 그대로 둔다
const filled = (name: string) =>
  form(name)
    .replace(/<!--(?! 문서 양식:)[\s\S]*?-->/g, "내용.")
    .replace(/`(\[[^\]]*\]\([^)]*\))`/g, "$1")

describe("저장소 문서의 공통 양식", () => {
  for (const kind of Object.keys(REQUIRED_SECTIONS) as Kind[]) {
    test(`${kind} 양식을 채운 새 문서는 검사를 통과한다`, () => {
      assert.deepEqual(compareDoc(`docs/${kind}.md`, filled(kind), null, () => false).violations, [])
    })

    test(`${kind} 양식의 절은 검사가 요구하는 절과 같다`, () => {
      const titles = [...form(kind).matchAll(/^## (.+)$/gm)].map((found) => found[1])
      assert.deepEqual(titles, REQUIRED_SECTIONS[kind], "양식의 ## 절과 doc-forms.ts 의 REQUIRED_SECTIONS 를 함께 고친다")
    })
  }

  test("ADR 양식을 채운 새 ADR 은 검사를 통과하고, 선택 표시가 없는 항목을 검사가 요구한다", () => {
    const items = [...form("adr").matchAll(/^- \*\*(.+?)\*\*:/gm)].map((found) => found[1])
    // 결정 종류는 색인과 분류에만 쓰여 없어도 막지 않는다
    assert.deepEqual(
      items.filter((item) => item !== "decision-type"),
      REQUIRED_ADR_ITEMS,
    )
    assert.deepEqual(adrViolations("docs/adr/001-a.md", form("adr")), [])
  })

  test("규칙 문서가 양식을 모두 가리킨다", () => {
    const guide = readFileSync(join(SPEC, "references", "project-docs.md"), "utf8")
    for (const name of readdirSync(FORMS)) assert.ok(guide.includes(`(../templates/project-docs/${name})`), `project-docs.md 가 ${name} 으로 링크하지 않는다`)
  })
})
