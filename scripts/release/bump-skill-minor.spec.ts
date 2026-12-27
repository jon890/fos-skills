// 스킬 minor 올림 명령(scripts/bump-skill-minor)의 테스트. 임시 폴더의 가짜 스킬로 변경 전후를 본다.
// 프로세스를 띄우지 않는다. main 에 임시 root 를 주어 부르고 stdout 과 종료 코드를 본다.

import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import { captureOutput } from "../../modules/testkit/capture.ts"
import { tempDir } from "../../modules/testkit/temp.ts"
import { checkChangelog } from "./check-skill-docs.ts"
import { main, planBump } from "./bump-skill-minor.ts"

// ── 명령 경계: 구현을 바꿀 때 이 묶음만 고친다 ──
function command(root: string, args: string[]) {
  const done = captureOutput(() => main(args, root))
  return { code: done.result, stdout: done.stdout, stderr: done.stderr }
}
// ──

const SKILL_MD = '---\nname: demo\nmetadata:\n  version: "0.3.1"\n---\n'
const CHANGELOG = "# CHANGELOG: demo\n\n## 0.3.1 (2026-10-25)\n\n- 새 명령을 더했다\n- 옵션을 더했다\n\n## 2.0.0 (2026-10-20)\n\n- 단계를 줄였다\n\n## 1.x\n\n- 처음 만들고 다듬었다\n"

function write(root: string, path: string, text: string): void {
  const target = join(root, path)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, text)
}

function read(root: string, path: string): string {
  return readFileSync(join(root, path), "utf8")
}

function fixture(t: { after(fn: () => void): void }, changelog = CHANGELOG): string {
  const root = tempDir("bump-minor-", t)
  write(root, "skills/demo/SKILL.md", SKILL_MD)
  write(root, "skills/demo/CHANGELOG.md", changelog)
  return root
}

function bump(root: string, args: string[]) {
  return command(root, ["demo", "--date", "2026-11-09", ...args])
}

describe("bump-skill-minor 명령", () => {
  test("새 스킬 이름으로 기존 폴더의 버전을 올리고 변경 이력 제목을 유지한다", (t) => {
    const root = fixture(t)
    write(root, "skills/demo/SKILL.md", SKILL_MD.replace("name: demo", "name: renamed"))
    const done = command(root, ["renamed", "--date", "2026-11-09", "--note", "옛 옵션을 지웠다", "--apply"])
    assert.equal(done.code, 0, done.stderr)
    assert.match(read(root, "skills/demo/SKILL.md"), /version: "0\.4\.0"/)
    assert.match(read(root, "skills/demo/CHANGELOG.md"), /^# CHANGELOG: demo\n\n## 0\.4\.0 /)
  })

  test("기본은 미리보기라 파일을 바꾸지 않는다", (t) => {
    const root = fixture(t)
    const done = bump(root, ["--note", "옛 옵션을 지웠다"])
    assert.equal(done.code, 0, done.stderr)
    assert.match(done.stdout, /demo: 0\.3\.1 -> 0\.4\.0/)
    assert.match(done.stdout, /미리보기만 했다/)
    assert.equal(read(root, "skills/demo/SKILL.md"), SKILL_MD)
    assert.equal(read(root, "skills/demo/CHANGELOG.md"), CHANGELOG)
  })

  test("--apply 는 버전을 올리고 새 minor 절을 더한 뒤 기록을 규칙에 맞게 줄인다", (t) => {
    const root = fixture(t)
    const done = bump(root, ["--note", "옛 옵션을 지웠다", "--apply"])
    assert.equal(done.code, 0, done.stderr)
    assert.equal(read(root, "skills/demo/SKILL.md"), SKILL_MD.replace("0.3.1", "0.4.0"))
    const after = read(root, "skills/demo/CHANGELOG.md")
    assert.equal(after, "# CHANGELOG: demo\n\n## 0.4.0 (2026-11-09)\n\n- 호환성: 옛 옵션을 지웠다\n\n## 2.0.0 (2026-10-20)\n\n- 단계를 줄였다\n")
    assert.deepEqual(checkChangelog("demo", after, "0.4.0"), [])
  })

  test("--note 가 없거나 스킬 이름이 없으면 막는다", (t) => {
    const root = fixture(t)
    const noNote = bump(root, ["--apply"])
    assert.equal(noNote.code, 1)
    assert.match(noNote.stderr, /--note 에서/)
    assert.equal(read(root, "skills/demo/SKILL.md"), SKILL_MD)
    assert.equal(command(root, []).code, 2)
    assert.equal(bump(root, ["--bogus"]).code, 2)
    assert.equal(command(root, ["demo", "--date", "내일", "--note", "x"]).code, 2)
  })

  test("남은 minor 조각은 경고만 하고 patch 조각은 알리지 않는다", (t) => {
    const root = fixture(t)
    write(root, "skills/demo/changes/later.minor.md", "- 나중 변경\n")
    write(root, "skills/demo/changes/fix.patch.md", "- 고침\n")
    const done = bump(root, ["--note", "지웠다"])
    assert.equal(done.code, 0, done.stderr)
    assert.match(done.stdout, /경고: changes\/later\.minor\.md 조각이 남아 있다/)
    assert.ok(!done.stdout.includes("fix.patch.md"))
  })

  test("planBump 는 기록의 첫 버전과 metadata.version 이 맞지 않으면 멈춘다", (t) => {
    const root = fixture(t, CHANGELOG.replace("0.3.1", "0.2.0"))
    assert.throws(() => planBump(root, "demo", { notes: ["x"] }), /첫 버전이 metadata.version 과 맞지 않는다/)
  })
})
