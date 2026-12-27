// 스킬 README·CHANGELOG·변경 이력 조각 형식 검사기(scripts/check-skill-docs)의 명령 경계 테스트.
// 프로세스를 띄우지 않는다. main 에 임시 root 를 주어 부르고 stdout 바이트와 종료 코드를 본다.

import assert from "node:assert/strict"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import { captureOutput } from "../../modules/testkit/capture.ts"
import { tempDir } from "../../modules/testkit/temp.ts"
import { currentVersion, MAX_SECTIONS } from "./skill_changes.ts"
import { checkChangelog, checkReadme, checkReadmeSymbols, main, MAX_BULLET_CHARS, MAX_VERSION_BULLETS } from "./check-skill-docs.ts"
import { REPO_ROOT } from "../lib/boundary.ts"

const README = (name: string) =>
  `# ${name}\n\n반복하던 수고를 덜어 준다.\n\n## 이럴 때 쓴다\n\n- 상황\n\n## 사용 예시\n\n\`\`\`text\n## 코드 블록 안의 제목은 절이 아니다\n\`\`\`\n\n## 받는 것\n\n- 결과\n\n## 함께 쓰는 스킬\n\n- 다른 스킬\n`

const CHANGELOG = (name: string) =>
  `# CHANGELOG: ${name}\n\n## 2.1.0 (2026-10-25)\n\n- 새 명령을 더했다\n- 호환성: 옛 옵션을 지웠다\n\n## 2.0.0 (2026-10-20)\n\n- 단계를 줄였다\n\n## 1.0.0 (2026-10-01)\n\n- 처음 만들었다\n`

const SKILL_MD = '---\nmetadata:\n  version: "2.1.0"\n---\n'

function write(root: string, path: string, text: string): void {
  const target = join(root, path)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, text)
}

// skills/ 아래 demo 와 옛 배치(저장소 루트)의 legacy, 두 스킬을 둔다
function fixture(t: { after(fn: () => void): void }): string {
  const root = tempDir("skill-docs-", t)
  for (const [dir, name] of [
    ["skills/demo", "demo"],
    ["legacy", "legacy"],
  ]) {
    write(root, `${dir}/SKILL.md`, SKILL_MD)
    write(root, `${dir}/README.md`, README(name))
    write(root, `${dir}/CHANGELOG.md`, CHANGELOG(name))
  }
  return root
}

function check(root: string, args: string[] = []) {
  const done = captureOutput(() => main(args, root))
  return { code: done.result, stdout: done.stdout, stderr: done.stderr }
}

describe("check-skill-docs 명령", () => {
  test("이 저장소의 스킬과 조각은 형식을 지킨다", () => {
    const done = check(REPO_ROOT)
    assert.equal(done.stdout, "")
    assert.equal(done.code, 0, done.stderr)
  })

  test("형식을 지키면 출력 없이 0 이다", (t) => {
    const done = check(fixture(t))
    assert.equal(done.stdout, "")
    assert.equal(done.code, 0, done.stderr)
  })

  test("이름을 바꿔도 두 이름으로 같은 README 와 변경 이력 조각을 검사한다", (t) => {
    const root = fixture(t)
    write(root, "skills/demo/SKILL.md", SKILL_MD.replace("metadata:", 'name: "renamed"\nmetadata:'))
    write(root, "skills/demo/README.md", README("renamed"))
    assert.equal(check(root).code, 0)
    assert.equal(check(root, ["renamed"]).code, 0)
    write(root, "skills/demo/changes/bad.md", "# 제목\n")
    const old = check(root, ["demo"])
    assert.match(old.stdout, /skills\/demo\/changes\/bad\.md/)
    assert.deepEqual(check(root, ["renamed"]), old)
  })

  test("위반은 스킬 이름과 파일, 조각은 저장소 상대 경로로 한 줄씩 내고 1 이다", (t) => {
    const root = fixture(t)
    write(root, "skills/demo/README.md", README("demo").replace("## 사용 예시", "## 예시") + "\n## 구성\n")
    write(
      root,
      "legacy/CHANGELOG.md",
      CHANGELOG("legacy")
        .replace("## 1.0.0", "## 1.3.1")
        .replace("- 단계를 줄였다", "단계를 줄였다.\n- " + "가".repeat(161)),
    )
    write(root, "legacy/SKILL.md", SKILL_MD.replace("2.1.0", "2.2.0"))
    write(root, "skills/demo/changes/bad.md", "# 제목\n")
    const done = check(root)
    assert.equal(done.code, 1, done.stderr)
    assert.equal(
      done.stdout,
      [
        "demo/README.md: `## 구성` 절을 두지 않는다. 파일 구성은 SKILL.md 와 docstring 이 소유한다",
        "demo/README.md: 빠진 절: `## 사용 예시`",
        "legacy/CHANGELOG.md: 첫 절의 버전이 SKILL.md 의 2.2.0 과 맞지 않는다",
        "legacy/CHANGELOG.md: `## 2.0.0 (2026-10-20)`: 목록 항목이 아닌 줄이 있다",
        `legacy/CHANGELOG.md: \`## 2.0.0 (2026-10-20)\`: 160자를 넘는 항목이 있다: - ${"가".repeat(38)}…`,
        "legacy/CHANGELOG.md: `## 1.3.1 (2026-10-01)`: 고침만 적은 절은 두지 않는다",
        "skills/demo/changes/bad.md: 이름이 `<슬러그>.patch.md` 나 `<슬러그>.minor.md` 꼴이 아니다(슬러그는 영문 소문자, 숫자, 하이픈)",
        "skills/demo/changes/bad.md: 목록 항목(`- `)이 아닌 줄이 있다",
        "",
      ].join("\n"),
    )
  })

  test("스킬 이름을 주면 그 스킬과 그 스킬의 조각만 본다", (t) => {
    const root = fixture(t)
    write(root, "skills/demo/changes/bad.md", "- 하나\n")
    write(root, "legacy/README.md", README("other"))
    const legacy = check(root, ["legacy"])
    assert.equal(legacy.code, 1)
    assert.equal(legacy.stdout, "legacy/README.md: 첫 줄이 `# legacy` 이 아니다\n")
    const demo = check(root, ["demo"])
    assert.equal(demo.code, 1)
    assert.equal(demo.stdout, "skills/demo/changes/bad.md: 이름이 `<슬러그>.patch.md` 나 `<슬러그>.minor.md` 꼴이 아니다(슬러그는 영문 소문자, 숫자, 하이픈)\n")
  })

  test("스킬 폴더 밖 단위(extensions)의 조각도 인자 없이 본다", (t) => {
    const root = fixture(t)
    write(root, "extensions/board/README.md", README("board"))
    write(root, "extensions/board/CHANGELOG.md", "# CHANGELOG: board\n\n## 1.0.0 (2026-11-01)\n\n- 처음\n")
    write(root, "extensions/board/changes/x.patch.md", "- 호환성: 지웠다\n")
    const done = check(root)
    assert.equal(done.code, 1)
    assert.equal(done.stdout, "extensions/board/changes/x.patch.md: `호환성:` 항목은 `.minor.md` 조각에 적는다\n")
  })

  test("README 의 가운뎃점과 낫표는 실패로 막고 코드 블록 안은 보지 않는다", (t) => {
    const root = fixture(t)
    write(root, "skills/demo/README.md", README("demo").replace("- 상황", "- 구현·검증 흐름을 「한 번에」 본다").replace("## 코드 블록 안의 제목은 절이 아니다", "코드 블록의 예시 · 「그대로」"))
    const done = check(root)
    assert.equal(done.code, 1, done.stderr)
    assert.equal(
      done.stdout,
      ['demo/README.md: 7행 [QUOTE] 낫표: 따옴표("")나 백틱으로 바꾸거나 강조 없이 쓴다', 'demo/README.md: 7행 [DOT] 가운뎃점: 쉼표나 "와/과"로 잇거나 목록으로 나눈다', ""].join("\n"),
    )
  })

  test("스킬 폴더 아래 폴더의 README 도 같은 기호를 막는다", (t) => {
    const root = fixture(t)
    write(root, "skills/demo/driver/README.md", "# driver\n\n출력·진단을 낸다.\n")
    const done = check(root)
    assert.equal(done.code, 1, done.stderr)
    assert.match(done.stdout, /^demo\/driver\/README\.md: 3행 \[DOT\] /)
  })

  test("SKILL.md 가 없어도 CHANGELOG.md 가 있는 구성 요소는 README 절과 CHANGELOG 형식을 검사하고 버전 대조는 하지 않는다", (t) => {
    const root = fixture(t)
    write(root, "extensions/board/README.md", README("board"))
    write(root, "extensions/board/CHANGELOG.md", CHANGELOG("board"))
    write(root, "export-only-skills/checker/README.md", README("checker"))
    write(root, "export-only-skills/checker/CHANGELOG.md", CHANGELOG("checker"))
    assert.equal(check(root).stdout, "")
    write(root, "extensions/board/README.md", README("board").replace("## 사용 예시", "## 예시"))
    write(root, "export-only-skills/checker/CHANGELOG.md", CHANGELOG("checker").replace("## 2.0.0 (2026-10-20)", "## 2.0.0"))
    const done = check(root)
    assert.equal(done.code, 1, done.stderr)
    assert.equal(done.stdout, ["board/README.md: 빠진 절: `## 사용 예시`", "checker/CHANGELOG.md: `## 2.0.0`: `X.Y.Z (YYYY-MM-DD)` 꼴이 아니다", ""].join("\n"))
    assert.equal(check(root, ["board"]).stdout, "board/README.md: 빠진 절: `## 사용 예시`\n")
  })

  test("SKILL.md 가 없는 구성 요소에 README 가 없으면 1 이다", (t) => {
    const root = fixture(t)
    write(root, "extensions/board/CHANGELOG.md", CHANGELOG("board"))
    const done = check(root)
    assert.equal(done.code, 1)
    assert.match(done.stderr, /README\.md/)
  })

  test("README 가 없거나 없는 스킬 이름이면 1 이다", (t) => {
    const root = fixture(t)
    assert.equal(check(root, ["missing"]).code, 1)
    rmSync(join(root, "skills/demo/README.md"))
    assert.equal(check(root).code, 1)
  })
})

// 아래는 함수의 세부 판정이다. 명령 경계 사례와 달리 구현 파일을 import 한다

describe("checkReadme", () => {
  const readme = README("demo")
  test("맞는 README 는 통과한다", () => assert.deepEqual(checkReadme("demo", readme), []))
  test("빠진 절", () => assert.ok(checkReadme("demo", readme.replace("## 사용 예시", "## 예시")).some((p) => p.includes("`## 사용 예시`"))))
  test("절 순서", () => {
    const swapped = readme.replace("## 이럴 때 쓴다", "## TMP").replace("## 받는 것", "## 이럴 때 쓴다").replace("## TMP", "## 받는 것")
    assert.ok(checkReadme("demo", swapped).some((p) => p.includes("순서")))
  })
  test("파일 구성 절", () => assert.ok(checkReadme("demo", readme + "\n## 구성\n\n- `SKILL.md`\n").some((p) => p.includes("`## 구성`"))))
  test("첫 문단 없음", () => assert.ok(checkReadme("demo", readme.replace("반복하던 수고를 덜어 준다.\n", "")).some((p) => p.includes("첫 문단"))))
  test("제목이 다름", () => assert.ok(checkReadme("other", readme).length > 0))
})

describe("checkReadmeSymbols", () => {
  test("기호가 없으면 통과한다", () => assert.deepEqual(checkReadmeSymbols(README("demo")), []))
  test("에이전트 지침 폴더 안에 있어도 README 는 경고로 낮추지 않는다", () => {
    const problems = checkReadmeSymbols("# demo\n\n구현·검증을 본다.\n")
    assert.equal(problems.length, 1)
    assert.match(problems[0], /^3행 \[DOT\]/)
  })
  test("인라인 코드와 코드 블록 안의 기호는 보지 않는다", () => assert.deepEqual(checkReadmeSymbols("# demo\n\n`구현·검증` 과\n\n```text\n「예시」 · 표시\n```\n"), []))
})

describe("checkChangelog", () => {
  const log = CHANGELOG("demo")
  test("맞는 CHANGELOG 는 통과한다", () => assert.deepEqual(checkChangelog("demo", log, "2.1.0"), []))
  test("0.x 버전 절과 이전 번호의 이력을 함께 검사한다", () => {
    const migrated = log.replace("## 2.1.0", "## 0.3.0 (2026-11-26)\n\n- 버전 체계를 바꿨다\n\n## 2.1.0")
    assert.deepEqual(checkChangelog("demo", migrated, "0.3.0"), [])
  })
  test("버전을 올리는 코드가 읽지 못하는 첫 절은 막는다", () => {
    const board = log.replace("## 2.1.0", "##  2.1.0")
    assert.equal(currentVersion(board), "2.0.0")
    for (const version of [null, "2.1.0"]) assert.ok(checkChangelog("demo", board, version).some((p) => p.includes("꼴이 아니다")))
  })
  test("SKILL.md 와 버전이 다름", () => assert.ok(checkChangelog("demo", log, "2.2.0").some((p) => p.includes("SKILL.md"))))
  test("날짜 없는 절", () => assert.ok(checkChangelog("demo", log.replace("2.0.0 (2026-10-20)", "2.0.0"), "2.1.0").some((p) => p.includes("`## 2.0.0`"))))
  test("고침이 기록에 없어 SKILL.md 의 patch 가 더 높은 것은 통과한다", () => assert.deepEqual(checkChangelog("demo", log, "2.1.7"), []))
  test("고침만 적은 절", () => assert.ok(checkChangelog("demo", log.replace("## 2.0.0", "## 2.0.1"), "2.1.0").some((p) => p.includes("고침만"))))
  test("요약 절", () => assert.ok(checkChangelog("demo", log.replace("## 1.0.0 (2026-10-01)", "## 1.x"), "2.1.0").some((p) => p.includes("`## 1.x`"))))
  test("절 수 상한", () => {
    const sections = Array.from({ length: MAX_SECTIONS + 1 }, (_, n) => `## 0.${30 - n}.0 (2026-10-01)\n\n- 변경\n`)
    assert.deepEqual(checkChangelog("demo", `# CHANGELOG: demo\n\n${sections.join("\n")}`, "0.30.0"), ["절이 21개로 상한 20개를 넘는다"])
  })
  test("항목 수 상한", () => {
    const bullets = Array.from({ length: MAX_VERSION_BULLETS + 1 }, (_, n) => `- 항목 ${n}\n`).join("")
    assert.ok(checkChangelog("demo", log.replace("- 단계를 줄였다\n", bullets), "2.1.0").some((p) => p.includes("상한")))
  })
  test("긴 항목", () => assert.ok(checkChangelog("demo", log.replace("- 단계를 줄였다", "- " + "가".repeat(MAX_BULLET_CHARS + 1)), "2.1.0").some((p) => p.includes("자를 넘는"))))
  test("목록이 아닌 줄", () => assert.ok(checkChangelog("demo", log.replace("- 단계를 줄였다", "단계를 줄였다."), "2.1.0").some((p) => p.includes("목록 항목이 아닌"))))
  test("버전 절이 없음", () => assert.deepEqual(checkChangelog("demo", "# CHANGELOG: demo\n\n소개\n", "1.0.0"), ["버전 절이 없다"]))
})
