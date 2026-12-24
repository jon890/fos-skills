// 스킬 변경 이력 조각(scripts/release/skill_changes.ts)의 검사와 버전 상향을 임시 폴더와 Git 로그 표본으로 본다.
// 명령으로 보는 사례는 bump-plugin-version.spec.ts, check-skill-docs.spec.ts 에 있다. 여기는 함수의 세부 판정이다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, renameSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { beforeEach, describe, test } from "node:test"
import { withGitExec } from "../../modules/kit/git-exec.ts"
import { tempDir } from "../../modules/testkit/temp.ts"
import { checkChangelog } from "./check-skill-docs.ts"
import { applyFragments, checkChanges, checkFragment, matchesLog, MAX_SECTIONS, nextVersion, todaySeoul, trimChangelog } from "./skill_changes.ts"
import { REPO_ROOT } from "../lib/boundary.ts"

const SKILL_MD = '---\nname: orch\nmetadata:\n  version: "5.15.0"\n---\n본문\n'
const CHANGELOG = "# CHANGELOG: orch\n\n## 5.15.0 (2026-11-01)\n\n- 앞 변경\n"
const BOARD_LOG = "# CHANGELOG: work-board\n\n소개 문단.\n\n## 1.4.0 (2026-11-01)\n\n- 앞 변경\n"

describe("checkFragment", () => {
  test("맞는 조각은 통과한다", () => {
    assert.deepEqual(checkFragment("fix-typo.patch.md", "- 문구를 고쳤다\n\n"), [])
    assert.deepEqual(checkFragment("add-queue.minor.md", "- 하나\n- 둘\n"), [])
  })

  for (const name of ["fix.md", "fix.major.md", "Fix.patch.md", "fix_x.patch.md", ".patch.md"]) {
    test(`틀린 이름 ${name}`, () =>
      assert.ok(
        checkFragment(name, "- a\n").some((p) => p.includes("이름")),
        name,
      ))
  }

  test("목록이 아닌 줄, 빈 조각, 빈 항목, 개수, 길이, 호환성", () => {
    assert.ok(checkFragment("a.patch.md", "# 제목\n- a\n").some((p) => p.includes("항목(`- `)이 아닌")))
    assert.ok(checkFragment("a.patch.md", "\n").some((p) => p.includes("항목이 없다")))
    for (const text of ["- 정상\n- \n", "- 정상\n-   \n- 둘\n"]) {
      assert.ok(
        checkFragment("a.patch.md", text).some((p) => p.includes("내용이 빈 항목")),
        JSON.stringify(text),
      )
    }
    assert.ok(checkFragment("a.patch.md", Array.from({ length: 6 }, (_, n) => `- 항목 ${n}\n`).join("")).some((p) => p.includes("6개")))
    assert.ok(checkFragment("a.patch.md", `- ${"가".repeat(161)}\n`).some((p) => p.includes("160자")))
    assert.deepEqual(checkFragment("a.patch.md", `- ${"가".repeat(160)}\n`), [])
    assert.ok(checkFragment("a.patch.md", "- 호환성: 옵션을 지웠다\n").some((p) => p.includes("호환성")))
    assert.deepEqual(checkFragment("a.minor.md", "- 호환성: 옵션을 지웠다\n"), [])
  })

  test("길이는 코드 포인트로 센다", () => {
    assert.deepEqual(checkFragment("a.patch.md", `- ${"😀".repeat(160)}\n`), [])
  })

  test("저장소에 틀린 조각이 없다", () => assert.deepEqual(checkChanges(REPO_ROOT), []))

  test("nextVersion", () => {
    assert.equal(nextVersion("5.15.9", "patch"), "5.15.10")
    assert.equal(nextVersion("5.15.9", "minor"), "5.16.0")
  })

  test("matchesLog 는 스킬 버전의 patch 가 기록보다 높은 것만 허용한다", () => {
    assert.ok(matchesLog("0.3.0", "0.3.0"))
    assert.ok(matchesLog("0.3.12", "0.3.0"))
    assert.ok(!matchesLog("0.3.0", "0.3.1"))
    assert.ok(!matchesLog("0.4.0", "0.3.0"))
    assert.ok(!matchesLog("1.3.0", "0.3.0"))
    assert.ok(!matchesLog("", "0.3.0"))
  })

  test("todaySeoul 은 날짜다", () => assert.match(todaySeoul(), /^\d{4}-\d{2}-\d{2}$/))
})

describe("trimChangelog", () => {
  const section = (version: string, body = "- 변경") => `## ${version} (2026-11-01)\n\n${body}\n`
  const log = (...sections: string[]) => `# CHANGELOG: x\n\n소개.\n\n${sections.join("\n")}`

  test("고침만 적은 절과 요약 절을 지우고 남긴 글은 그대로 둔다", () => {
    const compat = section("0.2.3", "- 고침\n- 호환성: 옵션을 지웠다")
    const text = log(section("0.3.1"), section("0.3.0", "- 하나\n- 둘"), compat, section("0.2.1"), section("0.2.0"), "## 1.x\n\n- 요약\n")
    assert.equal(trimChangelog(text), log(section("0.3.0", "- 하나\n- 둘"), compat, section("0.2.0")))
  })

  test("남길 절이 없으면 버전을 잃지 않게 그대로 둔다", () => assert.equal(trimChangelog(log(section("0.1.1"))), log(section("0.1.1"))))

  test("고침을 뺀 뒤 최근 절만 상한까지 남기고 다시 불러도 같다", () => {
    const minors = Array.from({ length: MAX_SECTIONS + 5 }, (_, n) => section(`0.${50 - n}.0`))
    const after = trimChangelog(log(...minors.flatMap((minor, n) => [section(`0.${50 - n}.1`), minor])))
    assert.equal(after, log(...minors.slice(0, MAX_SECTIONS)))
    assert.equal(trimChangelog(after), after)
  })
})

let root = ""

function write(rel: string, text: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true })
  writeFileSync(join(root, rel), text)
}

function read(rel: string): string {
  return readFileSync(join(root, rel), "utf8")
}

function apply(...added: string[]) {
  return withGitExec(
    (args, { cwd }) => {
      assert.deepEqual(args, ["log", "--reverse", "--first-parent", "-m", "--diff-filter=A", "--name-only", "--format=", "--", "skills", "export-only-skills", "extensions"])
      assert.equal(cwd, root)
      return { code: 0, stdout: added.map((path) => `\n${path}\n`).join(""), stderr: "" }
    },
    () => applyFragments(root, "2026-11-04"),
  )
}

describe("임시 폴더의 조각", () => {
  beforeEach(() => {
    root = tempDir("skill-changes-")
    write("skills/orch/SKILL.md", SKILL_MD)
    write("skills/orch/CHANGELOG.md", CHANGELOG)
    write("skills/plan/SKILL.md", SKILL_MD.replace("orch", "plan").replace("5.15.0", "2.0.0"))
    write("skills/plan/CHANGELOG.md", CHANGELOG.replace("orch", "plan").replace("5.15.0", "2.0.0"))
    write("extensions/work-board/CHANGELOG.md", BOARD_LOG)
  })

  test("틀린 조각마다 경로와 이유를 낸다", () => {
    write("skills/orch/changes/fix.md", "- a\n")
    write("skills/plan/changes/x.minor.md", "문단\n")
    write("extensions/work-board/changes/y.patch.md", "- 호환성: 지웠다\n")
    const problems = checkChanges(root)
    assert.equal(problems.length, 3, problems.join("\n"))
    assert.ok(problems.some((p) => p.startsWith("extensions/work-board/changes/y.patch.md: ")))
    assert.ok(problems.some((p) => p.startsWith("skills/orch/changes/fix.md: 이름")))
    assert.equal(problems.filter((p) => p.startsWith("skills/plan/changes/x.minor.md: ")).length, 1)
  })

  test("changes 아래 폴더는 파일이 아니라고 낸다", () => {
    mkdirSync(join(root, "skills/orch/changes/sub"), { recursive: true })
    assert.deepEqual(checkChanges(root), ["skills/orch/changes/sub: 파일이 아니다"])
  })

  test("CHANGELOG.md 가 없는 폴더의 조각은 적용되지 않는다고 내고, 머지된 뒤에는 경고하고 남긴다", () => {
    write("skills/orhc/changes/add-queue.minor.md", "- 큐를 더했다\n")
    mkdirSync(join(root, "skills/empty/changes"), { recursive: true })

    const problem = "skills/orhc/changes/add-queue.minor.md: 폴더에 CHANGELOG.md 가 없어 적용되지 않는다"
    assert.deepEqual(checkChanges(root), [problem])
    assert.deepEqual(apply(), { applied: [], dropped: [], warnings: [`${problem}. 건너뛴다`] })
    assert.ok(existsSync(join(root, "skills/orhc/changes/add-queue.minor.md")))
  })

  test("minor 조각은 버전을 올리고 절을 쓰고 조각 폴더를 지운다", () => {
    write("skills/orch/changes/add-queue.minor.md", "- 큐를 더했다\n- 설정을 더했다\n")

    assert.deepEqual(apply(), { applied: [["orch", "5.16.0"]], dropped: [], warnings: [] })
    assert.equal(read("skills/orch/SKILL.md"), SKILL_MD.replace("5.15.0", "5.16.0"))
    assert.equal(read("skills/orch/CHANGELOG.md"), "# CHANGELOG: orch\n\n## 5.16.0 (2026-11-04)\n\n- 큐를 더했다\n- 설정을 더했다\n\n## 5.15.0 (2026-11-01)\n\n- 앞 변경\n")
    assert.ok(!existsSync(join(root, "skills/orch/changes")))
  })

  test("patch 조각은 버전과 기록을 바꾸지 않고 지운다", () => {
    write("skills/orch/changes/fix-typo.patch.md", "- 문구를 고쳤다\n")

    assert.deepEqual(apply(), { applied: [], dropped: ["skills/orch/changes/fix-typo.patch.md"], warnings: [] })
    assert.equal(read("skills/orch/SKILL.md"), SKILL_MD)
    assert.equal(read("skills/orch/CHANGELOG.md"), CHANGELOG)
    assert.ok(!existsSync(join(root, "skills/orch/changes")))
  })

  test("조각이 없는 단위의 기록도 규칙에 맞게 줄인다", () => {
    write("skills/plan/CHANGELOG.md", "# CHANGELOG: plan\n\n## 2.0.1 (2026-11-02)\n\n- 고침\n\n## 2.0.0 (2026-11-01)\n\n- 앞 변경\n\n## 1.x\n\n- 요약\n")
    assert.deepEqual(apply(), { applied: [], dropped: [], warnings: [] })
    assert.equal(read("skills/plan/CHANGELOG.md"), "# CHANGELOG: plan\n\n## 2.0.0 (2026-11-01)\n\n- 앞 변경\n")
  })

  test("기록보다 높은 스킬 버전에서 minor 를 올린다", () => {
    write("skills/orch/SKILL.md", SKILL_MD.replace("5.15.0", "5.15.7"))
    write("skills/orch/changes/a.minor.md", "- 하나\n")
    assert.deepEqual(apply().applied, [["orch", "5.16.0"]])
  })

  test("조각은 이름순이 아니라 머지 순서로 적용한다", () => {
    write("skills/orch/changes/zzz-first.minor.md", "- 먼저\n")

    write("skills/orch/changes/aaa-second.minor.md", "- 나중\n")

    assert.deepEqual(apply("skills/orch/changes/zzz-first.minor.md", "skills/orch/changes/aaa-second.minor.md").applied, [
      ["orch", "5.16.0"],
      ["orch", "5.17.0"],
    ])
    assert.ok(read("skills/orch/CHANGELOG.md").includes("## 5.17.0 (2026-11-04)\n\n- 나중\n\n## 5.16.0 (2026-11-04)\n\n- 먼저\n\n## 5.15.0"))
  })

  test("단위마다 따로 올린다", () => {
    write("skills/orch/changes/a.minor.md", "- orch\n")
    write("skills/plan/changes/b.minor.md", "- plan\n")
    write("extensions/work-board/changes/c.minor.md", "- board\n")

    assert.deepEqual(apply().applied, [
      ["orch", "5.16.0"],
      ["plan", "2.1.0"],
      ["work-board", "1.5.0"],
    ])
  })

  test("SKILL.md 가 없는 확장은 CHANGELOG 만 바꾼다", () => {
    write("extensions/work-board/changes/c.minor.md", "- board\n")

    apply()
    assert.ok(read("extensions/work-board/CHANGELOG.md").includes("소개 문단.\n\n## 1.5.0 (2026-11-04)\n\n- board\n\n## 1.4.0"))
    assert.ok(!existsSync(join(root, "extensions/work-board/SKILL.md")))
  })

  test("틀린 조각은 경고하고 남긴다", () => {
    write("skills/orch/changes/bad.minor.md", "# 제목\n")
    write("skills/plan/changes/ok.minor.md", "- 정상\n")

    const { applied, warnings } = apply()
    assert.deepEqual(applied, [["plan", "2.1.0"]])
    assert.deepEqual(warnings, ["skills/orch/changes/bad.minor.md: 목록 항목(`- `)이 아닌 줄이 있다. 건너뛴다"])
    assert.ok(existsSync(join(root, "skills/orch/changes/bad.minor.md")))
    assert.equal(read("skills/orch/SKILL.md"), SKILL_MD)
  })

  test("끝이 빈 항목인 조각은 건너뛰고 결과 CHANGELOG 는 형식 검사를 통과한다", () => {
    write("skills/orch/changes/empty.patch.md", "- valid change\n- \n")
    write("skills/plan/changes/ok.minor.md", "- 정상\n")

    const { applied, warnings } = apply()
    assert.deepEqual(applied, [["plan", "2.1.0"]])
    assert.equal(warnings.length, 1)
    assert.equal(read("skills/orch/CHANGELOG.md"), CHANGELOG)
    assert.deepEqual(checkChangelog("plan", read("skills/plan/CHANGELOG.md"), "2.1.0"), [])
  })

  test("조각이 없으면 아무것도 바꾸지 않고 두 번 불러도 같다", () => {
    assert.deepEqual(apply(), { applied: [], dropped: [], warnings: [] })
    write("skills/orch/changes/a.minor.md", "- 하나\n")

    apply()
    const after = read("skills/orch/CHANGELOG.md")
    assert.deepEqual(apply(), { applied: [], dropped: [], warnings: [] })
    assert.equal(read("skills/orch/CHANGELOG.md"), after)
  })

  test("SKILL.md 가 없고 첫 버전 절을 읽지 못하는 단위는 건너뛴다", () => {
    write("extensions/work-board/CHANGELOG.md", "# CHANGELOG: work-board\n")
    write("extensions/work-board/changes/a.minor.md", "- 하나\n")

    assert.deepEqual(apply(), { applied: [], dropped: [], warnings: ["extensions/work-board/CHANGELOG.md: 첫 버전 절을 읽을 수 없어 조각을 건너뛴다"] })
  })

  test("SKILL.md 에 version 줄이 없으면 단위를 건너뛰고 조각을 남긴다", () => {
    write("skills/orch/SKILL.md", "---\nname: orch\n---\n")
    write("skills/orch/changes/a.minor.md", "- 하나\n")

    assert.deepEqual(apply(), { applied: [], dropped: [], warnings: ["skills/orch/SKILL.md: metadata.version 줄을 찾지 못해 조각을 건너뛴다"] })
    assert.ok(existsSync(join(root, "skills/orch/changes/a.minor.md")))
    assert.equal(read("skills/orch/CHANGELOG.md"), CHANGELOG)
  })

  test("따옴표 없는 version 도 조각으로 올리고 따옴표 없는 꼴을 지킨다", () => {
    write("skills/orch/SKILL.md", SKILL_MD.replace('"5.15.0"', "5.15.0"))
    write("skills/orch/changes/a.minor.md", "- 하나\n")

    assert.deepEqual(apply(), { applied: [["orch", "5.16.0"]], dropped: [], warnings: [] })
    assert.equal(read("skills/orch/SKILL.md"), SKILL_MD.replace('"5.15.0"', "5.16.0"))
    assert.ok(!existsSync(join(root, "skills/orch/changes")))
  })

  test("머지 커밋에서 두 조각을 받은 순서대로 버전을 올린다", () => {
    const first = "skills/orch/changes/zzz.minor.md"
    const second = "skills/orch/changes/aaa.minor.md"
    write(first, "- 먼저 머지\n")
    write(second, "- 나중 머지\n")
    assert.deepEqual(apply(first, second).applied, [
      ["orch", "5.16.0"],
      ["orch", "5.17.0"],
    ])
  })

  test("폴더를 옮긴 조각은 순서를 모르니 이름순이다", () => {
    write("skills/orch/changes/zzz.minor.md", "- 먼저\n")

    write("skills/orch/changes/aaa.minor.md", "- 나중\n")

    renameSync(join(root, "skills/orch"), join(root, "skills/orch2"))

    assert.deepEqual(apply("skills/orch/changes/zzz.minor.md", "skills/orch/changes/aaa.minor.md").applied, [
      ["orch2", "5.16.0"],
      ["orch2", "5.17.0"],
    ])
  })

  test("순서를 모르는 조각은 같은 경로가 여러 번 더해진 기록에서도 아는 조각의 뒤다", () => {
    write("skills/orch/changes/aaa.minor.md", "- 순서를 모름\n")
    write("skills/orch/changes/zzz.minor.md", "- 머지 기록에 있음\n")

    const reused = "skills/orch/changes/fix-docs.minor.md"
    apply(reused, reused, reused, "skills/orch/changes/zzz.minor.md")
    assert.ok(read("skills/orch/CHANGELOG.md").includes("## 5.17.0 (2026-11-04)\n\n- 순서를 모름\n\n## 5.16.0 (2026-11-04)\n\n- 머지 기록에 있음"))
  })

  test("다시 쓴 슬러그는 마지막으로 더한 자리를 쓴다", () => {
    write("skills/orch/changes/fix-docs.minor.md", "- 옛 조각\n")

    rmSync(join(root, "skills/orch/changes/fix-docs.minor.md"))

    write("skills/orch/changes/zzz.minor.md", "- 먼저 머지\n")

    write("skills/orch/changes/fix-docs.minor.md", "- 다시 쓴 조각\n")

    assert.deepEqual(apply("skills/orch/changes/fix-docs.minor.md", "skills/orch/changes/zzz.minor.md", "skills/orch/changes/fix-docs.minor.md").applied, [
      ["orch", "5.16.0"],
      ["orch", "5.17.0"],
    ])
    assert.ok(read("skills/orch/CHANGELOG.md").includes("## 5.17.0 (2026-11-04)\n\n- 다시 쓴 조각"))
  })

  test("직접 올린 버전 위에 조각을 올린다", () => {
    write("skills/orch/CHANGELOG.md", "# CHANGELOG: orch\n\n## 5.16.0 (2026-11-02)\n\n- 직접 올림\n\n## 5.15.0 (2026-11-01)\n\n- 앞 변경\n")
    write("skills/orch/SKILL.md", SKILL_MD.replace("5.15.0", "5.16.0"))
    write("skills/orch/changes/a.minor.md", "- 조각\n")

    assert.deepEqual(apply().applied, [["orch", "5.17.0"]])
  })

  test("version 줄 뒤 빈 줄은 옛 정규식처럼 마지막 줄바꿈 앞까지 먹는다(Python 3.12 실측)", () => {
    write("skills/orch/SKILL.md", '---\nmetadata:\n  version: "5.15.0"\n\n\nname: orch\n---\n')
    write("skills/orch/changes/a.minor.md", "- 하나\n")

    apply()
    assert.equal(read("skills/orch/SKILL.md"), '---\nmetadata:\n  version: "5.16.0"\nname: orch\n---\n')
  })
})
