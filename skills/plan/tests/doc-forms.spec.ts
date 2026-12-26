// 문서 양식 검사를 git 메모리 저장소에서 명령으로 돌린다. 문서마다 지킨 예와 어긴 예, 남은 절의 규칙을 본다.
// plan 은 팀으로 내보내는 스킬이라 Node 내장 모듈과 자기 폴더만 import 한다.

import assert from "node:assert/strict"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import { git, run as runCommand, SCRIPTS_DIR, tempDir } from "./helpers.ts"

type Files = Record<string, string>

function write(root: string, files: Files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
}

function commit(root: string, message: string) {
  git(root, "add", "-A")
  git(root, "commit", "-qm", message, "--allow-empty")
}

function repo(files: Files) {
  const root = tempDir("doc-forms-")
  git(root, "init", "-q", "-b", "main")
  git(root, "config", "user.email", "t@example.com")
  git(root, "config", "user.name", "t")
  write(root, { "src/Order.java": "class Order {}\n", "db/migration/V1__init.sql": "select 1;\n", "src/order.schema.ts": "export {}\n", ...files })
  commit(root, "init")
  git(root, "checkout", "-q", "-b", "work")
  return root
}

function call(root: string, script: string, ...args: string[]) {
  const done = runCommand([process.execPath, join(SCRIPTS_DIR, script)], { cwd: root, args })
  const mine = done.stdout.split("PR 밖 위반:")[0]
  return { code: done.code, out: mine.split("\n").filter(Boolean), all: done.stdout, err: done.stderr }
}

const check = (root: string) => call(root, "adr-docs.ts", "check", "--changed-since", "main")

// 기준 저장소에 before 를, 작업 브랜치에 after 를 커밋하고 검사한다
function changed(before: Files, after: Files) {
  const root = repo(before)
  write(root, after)
  commit(root, "work")
  return check(root)
}

const added = (files: Files) => changed({}, files)
const codes = (out: string[]) => out.map((line) => line.split(" ")[1])

const mark = (kind: string, ...remaining: string[]) =>
  remaining.length ? `\n<!-- 문서 양식: ${kind}\n남은 절:\n${remaining.map((key) => `- ${key}\n`).join("")}-->\n` : `\n<!-- 문서 양식: ${kind} -->\n`

const STRUCTURE = `# 코드 구조

## 디렉터리 배치

| 폴더 | 넣는 것 |
| --- | --- |
| \`src/\` | 실행 코드 |

### 새 파일을 둘 자리

- \`src/main.ts\` 는 옮기지 않는다.

## 의존 방향

안쪽만 import 한다.

## 이름 규칙

| 종류 | 이름 |
| --- | --- |
| \`*.spec.ts\` | 테스트 |
`

const SCHEMA = (rows: string) => `# 저장 형식

## 관리 원칙

형식을 바꾸면 마이그레이션을 더한다.

## 저장 형식 목차

| 담는 것 | 정의 |
| --- | --- |
${rows}
`

const PRD = "# 제품\n\n## 제품 목적과 대상\n\n가족.\n\n## 주요 사용자 시나리오\n\n기록한다.\n\n## 제품 범위와 성공 기준\n\n기록이 남는다.\n"
const FLOW = "# 흐름\n\n## 주요 상호작용\n\n주문이 결제로 간다.\n\n## 상세 설계\n\n없음: 기능 하나만 있다.\n"
const GLOSSARY = "# 용어집\n\n**회차**:\n한 번의 실행.\n"
const ADR =
  "# ADR-001: 작업 큐로 Redis 를 쓴다\n\n- **status**: `accepted`\n- **결정**: Redis 를 쓴다.\n- **맥락**: 작업 큐가 필요하다.\n- **대안 기각**:\n  - Kafka. 익숙하지 않다.\n- **감당할 것**: 재처리를 직접 만든다.\n"

describe("새 문서는 양식을 지키면 통과하고 어기면 막는다", () => {
  const good: [string, string, string][] = [
    ["제품 문서", "docs/prd.md", PRD + mark("prd")],
    ["구조 문서", "docs/code-architecture.md", STRUCTURE + mark("code-architecture")],
    ["JPA 엔티티로 가는 스키마 목차", "docs/data-schema.md", SCHEMA("| 주문 | [Order](../src/Order.java) |") + mark("data-schema")],
    ["형식 정의 파일로 가는 스키마 목차", "docs/data-schema.md", SCHEMA("| 주문 | [형식](../src/order.schema.ts) |") + mark("data-schema")],
    ["마이그레이션 폴더로 가는 스키마 목차", "docs/data-schema.md", SCHEMA("| 주문 | [SQL](../db/migration/) |") + mark("data-schema")],
    ["다른 저장소의 정의 파일로 가는 스키마 목차", "docs/data-schema.md", SCHEMA("| 주문 | [SQL](https://git.example.com/a/b/schema.sql) |") + mark("data-schema")],
    ["흐름 문서", "docs/flow.md", FLOW + mark("flow")],
    ["용어집", "docs/glossary.md", GLOSSARY + mark("glossary")],
    ["하위 프로젝트의 용어집", "backend/docs/glossary.md", GLOSSARY + mark("glossary")],
    ["폴더 이름이 docs 인 하위 프로젝트의 용어집", "apps/docs/docs/glossary.md", GLOSSARY + mark("glossary")],
    ["ADR", "docs/adr/001-queue.md", ADR],
  ]
  for (const [name, path, text] of good)
    test(`통과한다: ${name}`, () => {
      const r = added({ [path]: text })
      assert.equal(r.code, 0, r.all + r.err)
    })

  const bad: [string, string, string, string, RegExp][] = [
    ["제품 문서에 정해진 절이 없다", "docs/prd.md", PRD.replace("## 주요 사용자 시나리오", "## 할 일") + mark("prd"), "FORM_SECTION", /^docs\/prd\.md:1: .*주요 사용자 시나리오 → /],
    ["제품 문서의 정해진 절이 비었다", "docs/prd.md", PRD.replace("가족.", "<!-- 누구의 문제인가 -->") + mark("prd"), "FORM_SECTION", /^docs\/prd\.md:3: .*비었다/],
    [
      "구조 문서의 표에 파일을 적었다",
      "docs/code-architecture.md",
      STRUCTURE.replace("| `src/` |", "| `src/OrderService.java` |") + mark("code-architecture"),
      "FORM_FILE",
      /^docs\/code-architecture\.md:7: .*OrderService\.java → .*머리 주석/,
    ],
    ["구조 문서의 표에 SQL 파일을 적었다", "docs/code-architecture.md", STRUCTURE.replace("| `src/` |", "| V1__init.sql |") + mark("code-architecture"), "FORM_FILE", /:7: /],
    [
      "구조 문서의 표가 클래스마다 역할을 적었다",
      "docs/code-architecture.md",
      STRUCTURE.replace("| 폴더 |", "| 클래스 |").replace("| `src/` |", "| OrderService |") + mark("code-architecture"),
      "FORM_FILE",
      /:7: .*OrderService/,
    ],
    [
      "구조 문서의 폴더 그림에 파일을 적었다",
      "docs/code-architecture.md",
      STRUCTURE.replace("안쪽만 import 한다.", "```\nsrc/\n├── order/\n└── main.ts  # 진입\n```") + mark("code-architecture"),
      "FORM_FILE",
      /:18: .*main\.ts/,
    ],
    [
      "스키마 문서에 필드 표를 적었다",
      "docs/data-schema.md",
      SCHEMA("| 주문 | [Order](../src/Order.java) |") + "\n### 주문\n\n| 필드 | 뜻 |\n| --- | --- |\n| id | 번호 |\n" + mark("data-schema"),
      "FORM_FIELD",
      /필드 표/,
    ],
    [
      "스키마 문서에 테이블 정의를 적었다",
      "docs/data-schema.md",
      SCHEMA("| 주문 | [Order](../src/Order.java) |").replace("## 저장", "```sql\nCREATE TABLE a (id INT);\n```\n\n## 저장") + mark("data-schema"),
      "FORM_FIELD",
      /:7: /,
    ],
    [
      "스키마 문서에 JSON 표본을 적었다",
      "docs/data-schema.md",
      SCHEMA("| 주문 | [Order](../src/Order.java) |").replace("## 저장", '```json\n{"id": 1}\n```\n\n## 저장') + mark("data-schema"),
      "FORM_FIELD",
      /:7: /,
    ],
    ["스키마 목차의 행에 링크가 없다", "docs/data-schema.md", SCHEMA("| 주문 | Order |") + mark("data-schema"), "FORM_DEFINITION", /:11: .*주문 → /],
    ["스키마 목차가 설명 문서만 가리킨다", "docs/data-schema.md", SCHEMA("| 주문 | [설명](guide.md) |") + mark("data-schema"), "FORM_DEFINITION", /주문 → /],
    ["흐름 문서에 상세 설계 절이 없다", "docs/flow.md", FLOW.replace("## 상세 설계", "## 기타") + mark("flow"), "FORM_SECTION", /상세 설계 → /],
    ["용어집에 용어가 없다", "docs/glossary.md", "# 용어집\n\n나중에 쓴다.\n" + mark("glossary"), "FORM_TERM", /:1: /],
    ["ADR 에 기각한 대안이 없다", "docs/adr/001-queue.md", ADR.replace(/- \*\*대안 기각[\s\S]*않다\.\n/, ""), "FORM_ADR", /대안 기각 → /],
    ["스키마 목차의 링크를 백틱으로 감쌌다", "docs/data-schema.md", SCHEMA("| 주문 | `[Order](../src/Order.java)` |") + mark("data-schema"), "FORM_DEFINITION", /주문 → /],
    [
      "구분 줄이 하이픈 하나인 필드 표",
      "docs/data-schema.md",
      SCHEMA("| 주문 | [Order](../src/Order.java) |") + "\n### 주문\n\n| 필드 | 뜻 |\n| - | - |\n| id | 번호 |\n" + mark("data-schema"),
      "FORM_FIELD",
      /필드 표/,
    ],
    ...[
      '```mermaid\nerDiagram\n  ORDER["주문 표"] {\n    int id\n  }\n```',
      "```mermaid\nerDiagram\n  주문 {\n    int id\n  }\n```",
      "```java\npublic final class A {\n```",
      "```ts\nexport default interface A {\n```",
    ].map((block): [string, string, string, string, RegExp] => [
      `스키마 문서에 형식을 적은 코드: ${block.split("\n").at(-4)?.trim() || block.split("\n")[1]}`,
      "docs/data-schema.md",
      SCHEMA("| 주문 | [Order](../src/Order.java) |").replace("## 저장", `${block}\n\n## 저장`) + mark("data-schema"),
      "FORM_FIELD",
      /:7: /,
    ]),
    ["표시가 없다", "docs/prd.md", PRD, "FORM_MARKER", /문서 양식: prd/],
    ["새 문서가 남은 절을 적었다", "docs/code-architecture.md", STRUCTURE.replace("| `src/` |", "| `a.ts` |") + mark("code-architecture", "디렉터리 배치"), "FORM_REMAINING", /더할 수 없다/],
  ]
  for (const [name, path, text, code, line] of bad)
    test(`막는다: ${name}`, () => {
      const r = added({ [path]: text })
      const hit = r.out.find((one) => one.includes(` ${code} `) && line.test(one))
      assert.ok(hit, r.all + r.err)
      assert.equal(r.code, 1)
    })
})

describe("막지 않아야 하는 변경", () => {
  const legacy = "# 옛 구조\n\n| `a.ts` | 가 |\n| --- | --- |\n| `b.ts` | 나 |\n"

  test("문서를 고치지 않은 PR 은 옮긴 문서가 양식을 어겨도 통과한다", () => {
    const r = changed({ "docs/prd.md": `# 제품\n${mark("prd")}` }, { "src/a.ts": "export {}\n" })
    assert.equal(r.code, 0, r.all)
    assert.doesNotMatch(r.err, /FORM_/)
  })

  test("문서가 없는 저장소는 만들라고 하지 않는다", () => assert.equal(added({ "README.md": "# 저장소\n" }).code, 0))

  test("아직 옮기지 않은 문서를 고치면 경고 한 줄만 나온다", () => {
    const r = changed({ "docs/code-architecture.md": legacy }, { "docs/code-architecture.md": `${legacy}| \`c.ts\` | 다 |\n` })
    assert.equal(r.code, 0, r.all)
    assert.equal(r.err.match(/FORM_NOT_MOVED/g)?.length, 1)
  })

  test("용어집을 docs/glossary.md 가 아닌 자리에 만들면 옮길 자리를 알리고 막는다", () => {
    const places: [string, string][] = [
      ["GLOSSARY.md", "docs/glossary.md"],
      ["backend/GLOSSARY.md", "backend/docs/glossary.md"],
      ["docs/domain/terms.md", "docs/glossary.md"],
    ]
    for (const [path, place] of places) {
      const r = added({ [path]: GLOSSARY + mark("glossary") })
      assert.equal(r.code, 1, path)
      assert.deepEqual(codes(r.out), ["FORM_PLACE"], path)
      assert.ok(r.out[0].startsWith(`${path}:1: `) && r.out[0].includes(` ${place} 하나다`), r.out[0])
    }
  })

  test("전부터 있던 루트 용어집은 고치면 막고, 고치지 않으면 통과한다", () => {
    const before = { "GLOSSARY.md": GLOSSARY }
    assert.deepEqual(codes(changed(before, { "GLOSSARY.md": `${GLOSSARY}\n**주문**:\n살 것.\n` }).out), ["FORM_PLACE"])
    assert.equal(changed(before, { "README.md": "# 저장소\n" }).code, 0)
  })

  test("루트 용어집을 docs/glossary.md 로 옮기면 내용을 다시 써도 통과한다", () => {
    for (const text of [GLOSSARY, "# 말\n\n- **주문**: 살 것을 모아 한 번에 보내는 단위다.\n"]) {
      const root = repo({ "GLOSSARY.md": GLOSSARY })
      git(root, "rm", "-q", "GLOSSARY.md")
      write(root, { "docs/glossary.md": text })
      commit(root, "move")
      const r = check(root)
      assert.equal(r.code, 0, r.all)
      assert.match(r.err, /docs\/glossary\.md:1: FORM_NOT_MOVED/)
    }
  })

  test("기능 폴더와 양식 폴더의 같은 이름 문서는 보지 않는다", () => {
    const r = added({ "docs/features/order/flow.md": "# 주문 흐름\n", "templates/docs/prd.md": "# 양식\n" })
    assert.equal(r.code, 0, r.all)
    assert.doesNotMatch(r.err, /FORM_/)
  })

  test("기존 ADR 을 고치거나 보관 폴더로 옮기면 새 양식을 요구하지 않는다", () => {
    const old = "# ADR-001: 옛 결정\n\n- **status**: `accepted`\n- **결정**: 가\n"
    assert.equal(changed({ "docs/adr/001-a.md": old }, { "docs/adr/001-a.md": `${old}- **맥락**: 나\n` }).code, 0)
    const root = repo({ "docs/adr/001-a.md": old })
    mkdirSync(join(root, "docs/adr/superseded"))
    renameSync(join(root, "docs/adr/001-a.md"), join(root, "docs/adr/superseded/001-a.md"))
    assert.deepEqual(
      codes(check(root).out).filter((code) => code === "FORM_ADR"),
      [],
    )
  })

  test("스키마를 바꾸는 예로 적은 ALTER TABLE 은 통과한다", () => {
    const text = SCHEMA("| 주문 | [Order](../src/Order.java) |").replace("## 저장", "```sql\nALTER TABLE a ADD b INT;\n```\n\n## 저장")
    assert.equal(added({ "docs/data-schema.md": text + mark("data-schema") }).code, 0)
  })

  test("구조 문서의 표가 ADR 이나 설명 문서로 링크하면 통과한다", () => {
    const text = STRUCTURE.replace("| `src/` | 실행 코드 |", "| [배치 결정](adr/001-queue.md) | 이유 |")
    const r = added({ "docs/code-architecture.md": text + mark("code-architecture"), "docs/adr/001-queue.md": ADR })
    assert.equal(r.code, 0, r.all)
  })

  test("파일이 파일을 부르는 순서를 그린 그림은 통과한다", () => {
    const text = STRUCTURE.replace("안쪽만 import 한다.", "```\npage.tsx  서버\n  └─ *Client.tsx  화면\n       └─ components/ui/\n```")
    const r = added({ "docs/code-architecture.md": text + mark("code-architecture") })
    assert.equal(r.code, 0, r.all)
  })

  test("구분 줄이 하이픈 하나인 스키마 목차는 통과한다", () => {
    const text = SCHEMA("| 주문 | [Order](../src/Order.java) |").replace("| --- | --- |", "| - | - |")
    assert.equal(added({ "docs/data-schema.md": text + mark("data-schema") }).code, 0)
  })

  test("하위 목록 앞에 빈 줄을 둔 ADR 은 통과한다", () => {
    const r = added({ "docs/adr/001-queue.md": ADR.replace("- **대안 기각**:\n", "- **대안 기각**:\n\n") })
    assert.equal(r.code, 0, r.all)
  })

  test("주석 안의 코드 블록은 보지 않는다", () => {
    const text = SCHEMA("| 주문 | [Order](../src/Order.java) |").replace("## 저장", "<!--\n```sql\nCREATE TABLE a (id INT);\n```\n-->\n\n## 저장")
    const r = added({ "docs/data-schema.md": text + mark("data-schema") })
    assert.equal(r.code, 0, r.all)
  })

  test("코드 블록 안의 표시는 예시로 보고 읽지 않는다", () => assert.equal(added({ "docs/guide.md": `# 안내\n\n\`\`\`\n${mark("prd")}\`\`\`\n` }).code, 0))
})

describe("하위 프로젝트와 다른 자리의 문서", () => {
  test("하위 프로젝트의 docs 폴더도 같은 양식으로 막는다", () => {
    const r = added({ "backend/docs/prd.md": `# 백엔드\n${mark("prd")}` })
    assert.equal(r.code, 1)
    assert.match(r.out[0], /^backend\/docs\/prd\.md:/)
  })

  test("루트 스키마 목차가 하위 프로젝트의 목차를 가리키면 통과한다", () => {
    const child = SCHEMA("| 주문 | [Order](../../src/Order.java) |") + mark("data-schema")
    const r = added({ "backend/docs/data-schema.md": child, "docs/data-schema.md": SCHEMA("| 백엔드 | [목차](../backend/docs/data-schema.md) |") + mark("data-schema") })
    assert.equal(r.code, 0, r.all)
  })

  test("다른 이름의 문서는 표시에 적은 종류로 검사한다", () => {
    const r = added({ "docs/reference/structure.md": `# 구조\n${mark("code-architecture")}` })
    assert.deepEqual([...new Set(codes(r.out))], ["FORM_SECTION"])
  })

  test("파일 이름과 다른 종류를 적으면 막는다", () => assert.deepEqual(codes(added({ "docs/prd.md": PRD + mark("flow") }).out), ["FORM_MARKER"]))
})

describe("남은 절은 줄어들기만 한다", () => {
  const doc = (rows: string, ...remaining: string[]) => `${STRUCTURE}\n## 옛 목록\n\n설명.\n\n| 이름 | 역할 |\n| --- | --- |\n${rows}${mark("code-architecture", ...remaining)}`
  const path = "docs/code-architecture.md"
  const two = "| `a.ts` | 가 |\n| `b.ts` | [나](adr/001-b.md) |\n"
  const other: Files = { "docs/adr/001-b.md": "# ADR-001: 나\n", "docs/adr/superseded/001-b.md": "# ADR-001: 나\n" }
  const from = (after: string, before = doc(two, "옛 목록")) => changed({ ...other, [path]: before }, { [path]: after })

  test("목록에 있는 절을 줄이면 통과한다", () => {
    const r = from(doc("| `a.ts` | 가 |\n", "옛 목록"))
    assert.equal(r.code, 0, r.all)
  })

  test("목록에 있는 절에 파일 행을 더하면 막는다", () => {
    const r = from(doc(`${two}| \`c.ts\` | 다 |\n`, "옛 목록"))
    assert.match(r.out.join("\n"), /옛 목록 → 위반이 2건에서 3건으로 늘었다/)
    assert.equal(r.code, 1)
  })

  test("목록에 있는 절에 문장만 더해도 막는다", () => assert.match(from(doc(two, "옛 목록").replace("설명.", "설명. 더 적는다.")).out.join("\n"), /글자 수가 .* 늘었다/))

  test("링크 주소만 길어지면 통과한다", () => {
    const r = from(doc(two.replace("adr/001-b.md", "adr/superseded/001-b.md"), "옛 목록"))
    assert.equal(r.code, 0, r.all)
  })

  test("다 고친 절이 목록에 남으면 지우라고 알리고, 지우면 통과한다", () => {
    const fixed = "| `src/a/` | 가 |\n"
    assert.match(from(doc(fixed, "옛 목록")).out.join("\n"), /옛 목록 → 다 고쳤다/)
    assert.equal(from(doc(fixed)).code, 0)
  })

  test("깨끗하던 절에 파일을 적고 목록에 올리면 막는다", () => {
    const after = doc(two, "옛 목록", "디렉터리 배치").replace("| `src/` |", "| `src/a.ts` |")
    assert.match(from(after).out.join("\n"), /디렉터리 배치 → 남은 절을 새로 더할 수 없다/)
  })

  test("고치지 않고 목록에서만 지우면 막는다", () => assert.deepEqual(codes(from(doc(two)).out), ["FORM_FILE", "FORM_FILE"]))

  test("표시를 지우면 막는다", () => assert.match(from(doc(two).replace(/<!--[\s\S]*-->/, "")).out.join("\n"), /FORM_MARKER .*되돌린다/))

  test("처음 옮길 때는 기준에 있던 위반만 목록에 둘 수 있다", () => {
    const before = doc(two).replace(/<!--[\s\S]*-->/, "")
    assert.equal(from(doc(two, "옛 목록"), before).code, 0)
    assert.match(from(doc(two, "옛 목록", "디렉터리 배치").replace("| `src/` |", "| `src/a.ts` |"), before).out.join("\n"), /디렉터리 배치 → 남은 절을 새로/)
  })

  test("처음 옮길 때 절의 이름과 자리를 바꿔도 옛 줄 그대로면 목록에 둘 수 있다", () => {
    const before = doc(two)
      .replace(/<!--[\s\S]*-->/, "")
      .replace("## 옛 목록", "## 디렉터리 책임")
    const moved = doc(two, "이름 규칙 > 옛 목록").replace("## 옛 목록", "### 옛 목록")
    assert.equal(from(moved, before).code, 0)
    assert.match(from(moved.replace("| `b.ts` |", "| `c.ts` |"), before).out.join("\n"), /옛 목록 → 남은 절을 새로/)
    assert.match(from(moved.replace("설명.", "설명. 옮기면서 더 적는다."), before).out.join("\n"), /글자 수가 .* 늘었다/)
  })

  test("처음 옮길 때 같은 이름의 절은 일부 행만 고치거나 줄여도 목록에 둘 수 있다", () => {
    const before = doc(two).replace(/<!--[\s\S]*-->/, "")
    for (const rows of [two.replace("`a.ts`", "`a/`"), two.replace("| 가 |", "| |")]) {
      const r = from(doc(rows, "옛 목록"), before)
      assert.equal(r.code, 0, r.all)
    }
  })

  test("처음 옮길 때 스키마 목차의 한 행에만 정의 링크를 더해도 나머지는 목록에 둘 수 있다", () => {
    const file = "docs/data-schema.md"
    const old = SCHEMA("| 주문 | 주문 엔티티의 설명 |\n| 결제 | 결제 엔티티의 설명 |")
    const next = old.replace("주문 엔티티의 설명", "[Order](../src/Order.java)") + mark("data-schema", "저장 형식 목차")
    for (const before of [old, old.replace("## 저장 형식 목차", "## 저장 위치")]) {
      const r = changed({ [file]: before }, { [file]: next })
      assert.equal(r.code, 0, r.all)
    }
  })

  test("처음 옮길 때도 남은 절의 내용이나 위반을 더하면 막는다", () => {
    const plain = (text: string) => text.replace(/<!--[\s\S]*-->/, "")
    // 표 머리가 같은 절이 또 있어도 그 절의 크기는 세지 않는다
    const twin = "\n## 다른 목록\n\n| 이름 | 역할 |\n| --- | --- |\n| `src/` | 실행 코드를 길게 설명한 행이다 |\n"
    const before = plain(doc(two)) + twin
    const after = (text: string) => text.replace("<!--", `${twin}\n<!--`)
    assert.equal(from(after(doc(two, "옛 목록")), before).code, 0)
    assert.match(from(after(doc(two, "옛 목록").replace("설명.", "설명. 새로 적은 문장이다.")), before).out.join("\n"), /글자 수가 .* 늘었다/)
    assert.match(from(after(doc("| `a.ts` | 가 |\n".repeat(3), "옛 목록")), before).out.join("\n"), /위반이 2건에서 3건으로 늘었다/)
  })

  test("처음 옮길 때 옛 절 하나를 둘로 나누며 저마다 내용을 더하면 막는다", () => {
    const before = doc(two)
      .replace(/<!--[\s\S]*-->/, "")
      .replace("## 옛 목록", "## 디렉터리 책임")
    const part = (title: string, row: string, text = "") => `\n## ${title}\n${text}\n| 이름 | 역할 |\n| --- | --- |\n${row}\n`
    const [a, b] = two.trim().split("\n")
    const split = (text: string) => STRUCTURE + part("앞", a, text) + part("뒤", b, text) + mark("code-architecture", "앞", "뒤")
    const more = "\n더 적었다.\n"
    assert.match(from(split(more), before).out.join("\n"), /모두 더한 글자 수가 .* 늘었다/)
  })

  test("다른 PR 이 옮긴 문서에 먼저 넣은 위반은 PR 밖 위반으로 알린다", () => {
    const r = from(doc(two).replace("설명.", "고친 설명."), doc(two))
    assert.equal(r.code, 0, r.all)
    assert.match(r.all, /PR 밖 위반:[\s\S]*FORM_FILE a\.ts/)
  })

  test("이름을 바꾼 문서는 옛 경로와 비교한다", () => {
    const root = repo({ ...other, [path]: doc(two, "옛 목록") })
    mkdirSync(join(root, "backend/docs"), { recursive: true })
    writeFileSync(join(root, "backend", path), doc(two.replace("](adr", "](../../docs/adr"), "옛 목록"))
    git(root, "rm", "-q", path)
    commit(root, "move")
    const r = check(root)
    assert.equal(r.code, 0, r.all)
  })
})

describe("doc-forms.ts 명령", () => {
  const path = "docs/code-architecture.md"
  const legacy = STRUCTURE.replace("| `src/` |", "| `src/a.ts` |")

  test("show 는 옮기지 않은 문서의 어긴 자리를 보이고 파일을 쓰지 않는다", () => {
    const root = repo({ [path]: legacy })
    const r = call(root, "doc-forms.ts", "show", path)
    assert.equal(r.code, 1)
    assert.match(r.out[0], /:7: FORM_FILE/)
    assert.equal(readFileSync(join(root, path), "utf8"), legacy)
  })

  test("adopt 는 남은 절을 적고, 고친 뒤 다시 부르면 목록에서 뺀다", () => {
    const root = repo({ [path]: legacy })
    assert.equal(call(root, "doc-forms.ts", "adopt", path).code, 0)
    assert.match(readFileSync(join(root, path), "utf8"), /<!-- 문서 양식: code-architecture\n남은 절:\n- 디렉터리 배치\n-->\n$/)
    assert.equal(check(root).code, 0)
    writeFileSync(join(root, path), readFileSync(join(root, path), "utf8").replace("| `src/a.ts` |", "| `src/` |"))
    assert.equal(call(root, "doc-forms.ts", "adopt", path).code, 0)
    assert.match(readFileSync(join(root, path), "utf8"), /<!-- 문서 양식: code-architecture -->\n$/)
  })

  test("adopt 는 정해진 절이 없으면 표시를 쓰지 않는다", () => {
    const root = repo({ [path]: "# 구조\n" })
    const r = call(root, "doc-forms.ts", "adopt", path)
    assert.equal(r.code, 1)
    assert.equal(readFileSync(join(root, path), "utf8"), "# 구조\n")
  })

  test("show 와 adopt 는 루트 용어집의 옮길 자리를 알리고 파일을 쓰지 않는다", () => {
    const root = repo({ "GLOSSARY.md": GLOSSARY })
    for (const command of ["show", "adopt"]) {
      const r = call(root, "doc-forms.ts", command, "GLOSSARY.md")
      assert.equal(r.code, 1)
      assert.deepEqual(codes(r.out), ["FORM_PLACE"])
    }
    assert.equal(readFileSync(join(root, "GLOSSARY.md"), "utf8"), GLOSSARY)
  })

  test("없는 문서와 모르는 종류는 실행 오류다", () => {
    const root = repo({ "docs/a.md": "# 가\n" })
    assert.equal(call(root, "doc-forms.ts", "show", "docs/none.md").code, 2)
    assert.equal(call(root, "doc-forms.ts", "show", "docs/a.md").code, 2)
    assert.equal(call(root, "doc-forms.ts", "show", "docs/a.md", "--kind", "memo").code, 2)
  })
})
