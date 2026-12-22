// check_skill_structure 의 명령 경계 테스트. 규칙마다 걸리는 표본과 걸리지 않는 표본, 출력 꼴과 종료 코드를 본다.

import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { Repo, type Result } from "./helpers.ts"

const FM = "---\nname: s\ndescription: 표본\n---\n"
const GOAL = "**목표: 표본 스킬이 끝나면 결과 파일이 있다.**\n"

// 세 층을 갖춘 표본. 단계 이름과 절 이름이 같다
function good(extra = ""): string {
  return `${FM}\n# s\n\n${GOAL}\n## 워크플로우 개요\n\n| 단계 | 이름 | 통과 조건 | reference |\n| --- | --- | --- | --- |\n| 1 | 준비 | 입력이 있다 | |\n| 2 | 실행 | 종료 코드가 0 이다 | |\n\n## 1. 준비\n\n준비한다.\n\n## 2. 실행\n\n실행한다.\n${extra}`
}

function check(files: Record<string, string>, args: string[] = []): Result {
  const r = new Repo("hc-ss-")
  for (const [rel, text] of Object.entries(files)) r.file(rel, text)
  return r.run("check_skill_structure", [r.root, ...args])
}

const warns = (done: Result, rule: string) => done.stdout.split("\n").filter((l) => l.startsWith("STRUCTURE-WARN ") && l.split(" ")[2] === rule)

describe("출력과 종료 코드", () => {
  test("세 층을 갖춘 SKILL.md 는 경고 0건 요약만 내고 0 으로 끝난다", () => {
    const done = check({ "skills/s/SKILL.md": good() })
    assert.equal(done.code, 0, done.stderr)
    assert.equal(done.stdout, "스킬 구조 경고 0건 (SKILL.md 1개)\n")
  })

  test("경고가 있어도 STRUCTURE-WARN 파일:줄 규칙 설명 꼴로 내고 0 으로 끝난다", () => {
    const done = check({ "skills/s/SKILL.md": `${FM}\n# s\n\n본문만 있다\n` })
    assert.equal(done.code, 0)
    assert.equal(done.stdout, "STRUCTURE-WARN skills/s/SKILL.md:6 goal 본문 앞 5줄 안에 `**목표:` 한 줄이 없다\n스킬 구조 경고 1건 (SKILL.md 1개)\n")
  })

  test("범위 안에 SKILL.md 가 없으면 안내를 표준 오류로 내고 3 으로 끝난다", () => {
    const done = check({ "CLAUDE.md": "# 지침\n" })
    assert.equal(done.code, 3)
    assert.equal(done.stdout, "")
    assert.ok(done.stderr.includes("범위 안에 SKILL.md 가 없다"))
  })

  test("범위 경로가 없으면 2 로 끝난다", () => {
    const done = check({ "skills/s/SKILL.md": good() }, ["--scope", "zzz"])
    assert.equal(done.code, 2)
    assert.ok(done.stderr.includes("범위 경로가 없다: zzz"))
  })
})

describe("goal 규칙", () => {
  test("목표 줄이 본문 앞 5줄 밖에 있으면 걸린다", () => {
    const done = check({ "skills/s/SKILL.md": `${FM}\n# s\n\n가\n\n나\n\n다\n\n라\n\n${GOAL}` })
    assert.equal(warns(done, "goal").length, 1, done.stdout)
  })

  test("제목 바로 밑의 목표 줄은 걸리지 않는다", () => {
    assert.equal(warns(check({ "skills/s/SKILL.md": good() }), "goal").length, 0)
  })
})

describe("overview-late 규칙", () => {
  test("개요 표가 본문 40줄 뒤에 있으면 걸린다", () => {
    const filler = "설명 줄이다.\n".repeat(40)
    const text = good().replace("## 워크플로우 개요\n", `${filler}## 워크플로우 개요\n`)
    const done = check({ "skills/s/SKILL.md": text })
    assert.equal(warns(done, "overview-late").length, 1, done.stdout)
  })

  test("개요 표가 앞 40줄 안에 있거나 개요 표가 없으면 걸리지 않는다", () => {
    assert.equal(warns(check({ "skills/s/SKILL.md": good() }), "overview-late").length, 0)
    assert.equal(check({ "skills/s/SKILL.md": `${FM}\n# s\n\n${GOAL}\n## 명령\n\n목록이다.\n` }).stdout, "스킬 구조 경고 0건 (SKILL.md 1개)\n")
  })
})

describe("section 규칙", () => {
  test("`## N.` 절이 하나도 없으면 개요 표 머리에서 한 번 알린다", () => {
    const text = good().replace("## 1. 준비", "## 준비").replace("## 2. 실행", "## 실행")
    const done = check({ "skills/s/SKILL.md": text })
    assert.deepEqual(warns(done, "section"), ["STRUCTURE-WARN skills/s/SKILL.md:12 section 개요 표의 2단계에 맞는 `## N. 이름` 절이 하나도 없다"])
  })

  test("빠진 절, 이름이 다른 절, 표에 없는 절을 각각 알린다", () => {
    const text = good().replace("## 2. 실행", "## 2. 돌리기").replace("## 1. 준비", "## 3. 덤")
    const done = check({ "skills/s/SKILL.md": text })
    const lines = warns(done, "section")
    assert.equal(lines.length, 3, done.stdout)
    assert.ok(lines.some((l) => l.includes('1단계 "준비" 에 맞는 `## 1. 준비` 절이 없다')))
    assert.ok(lines.some((l) => l.includes('절 이름 "돌리기" 이 개요 표 2단계 이름 "실행" 과 다르다')))
    assert.ok(lines.some((l) => l.includes("`## 3.` 절에 맞는 개요 표 행이 없다")))
  })

  test("표의 번호와 이름이 절과 하나씩 맞으면 걸리지 않는다", () => {
    assert.equal(warns(check({ "skills/s/SKILL.md": good() }), "section").length, 0)
  })
})

describe("step-list 규칙", () => {
  test("개요 표 뒤에 단계 수와 같은 번호 목록이 있으면 걸린다", () => {
    const done = check({ "skills/s/SKILL.md": good("\n## 절차\n\n1. 준비한다.\n   이어지는 설명이다.\n2. 실행한다.\n") })
    assert.equal(warns(done, "step-list").length, 1, done.stdout)
  })

  test("개수가 다른 번호 목록은 걸리지 않는다", () => {
    const done = check({ "skills/s/SKILL.md": good("\n## 참고\n\n1. 하나\n2. 둘\n3. 셋\n") })
    assert.equal(warns(done, "step-list").length, 0, done.stdout)
  })
})

describe("long-line, long-cell 규칙", () => {
  test("200자를 넘는 줄과 150자를 넘는 표 칸은 걸린다", () => {
    const text = good(`\n${"가".repeat(201)}\n\n| 가 | 나 |\n| --- | --- |\n| ${"나".repeat(151)} | 짧다 |\n`)
    const done = check({ "skills/s/SKILL.md": text })
    assert.equal(warns(done, "long-line").length, 1, done.stdout)
    assert.deepEqual(
      warns(done, "long-cell").map((l) => l.split(" ").slice(3).join(" ")),
      ["1번째 칸이 151자다(기준 150자)"],
    )
  })

  test("기준값 그대로인 줄과 칸, 코드 블록 안의 긴 줄은 걸리지 않는다", () => {
    const text = good(`\n${"가".repeat(200)}\n\n| 가 |\n| --- |\n| ${"나".repeat(150)} |\n\n\`\`\`bash\necho ${"x".repeat(300)}\n\`\`\`\n`)
    const done = check({ "skills/s/SKILL.md": text })
    assert.equal(warns(done, "long-line").length + warns(done, "long-cell").length, 0, done.stdout)
  })

  test("인라인 코드 안의 세로줄은 표 칸을 나누지 않는다", () => {
    const text = good(`\n| 명령 |\n| --- |\n| \`a | ${"b".repeat(150)}\` |\n`)
    assert.equal(warns(check({ "skills/s/SKILL.md": text }), "long-cell").length, 1)
  })
})

describe("verdict-codes 규칙", () => {
  const codes = (n: number) => Array.from({ length: n }, (_, i) => `- \`CODE-${String.fromCharCode(65 + i)}\` 면 다음으로 간다.`).join("\n")

  test("대문자 판정 코드가 10종 이상이면 처음 나온 줄에서 한 번 알린다", () => {
    const done = check({ "skills/s/SKILL.md": good(`\n${codes(10)}\n`) })
    const lines = warns(done, "verdict-codes")
    assert.equal(lines.length, 1, done.stdout)
    assert.ok(lines[0].includes("10종이다(기준 10종, 예: CODE-A, CODE-B, CODE-C)"), lines[0])
  })

  test("9종이거나 코드 블록 안에만 있거나 UTF-8 처럼 숫자로 이은 낱말은 걸리지 않는다", () => {
    assert.equal(warns(check({ "skills/s/SKILL.md": good(`\n${codes(9)}\nUTF-8 ADR-023 SHA-256\n`) }), "verdict-codes").length, 0)
    assert.equal(warns(check({ "skills/s/SKILL.md": good(`\n\`\`\`text\n${codes(12)}\n\`\`\`\n`) }), "verdict-codes").length, 0)
  })
})

describe("dup-sentence 규칙", () => {
  const SAME = "각 단계는 진입할 때 해당 reference 를 읽고 수행한다고 적어 둔다."

  test("다른 SKILL.md 에 같은 문장이 있으면 양쪽에서 상대 위치와 함께 알린다", () => {
    const done = check({ "skills/a/SKILL.md": good(`\n${SAME}\n`), "skills/b/SKILL.md": good(`\n- **${SAME}**\n`) })
    const lines = warns(done, "dup-sentence")
    assert.equal(lines.length, 2, done.stdout)
    assert.ok(lines[0].startsWith("STRUCTURE-WARN skills/a/SKILL.md:25 dup-sentence 같은 문장이 skills/b/SKILL.md:25 에도 있다"), lines[0])
  })

  test("범위를 좁혀도 범위 밖 SKILL.md 와 비교하고 범위 안 파일만 알린다", () => {
    const done = check({ "skills/a/SKILL.md": good(`\n${SAME}\n`), "skills/b/SKILL.md": good(`\n${SAME}\n`) }, ["--scope", "skills/a"])
    const lines = warns(done, "dup-sentence")
    assert.equal(lines.length, 1, done.stdout)
    assert.ok(lines[0].includes("skills/a/SKILL.md:25"))
    assert.ok(done.stdout.endsWith("(SKILL.md 1개)\n"))
  })

  test("30자 미만 문장, 같은 파일 안의 반복, SKILL.md 가 아닌 파일과의 일치는 걸리지 않는다", () => {
    const done = check({
      "skills/a/SKILL.md": good(`\n짧은 문장이다.\n${SAME}\n${SAME}\n`),
      "skills/b/SKILL.md": good("\n짧은 문장이다.\n"),
      "skills/b/references/x.md": `${SAME}\n`,
    })
    assert.equal(warns(done, "dup-sentence").length, 0, done.stdout)
  })
})
