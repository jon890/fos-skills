// pre-commit 훅의 판단(Oxlint 와 Oxfmt 실행 명령 고르기, 내보내는 스킬 파일의 개인 도구 이름)을 함수로 직접 본다. 프로세스를 띄우지 않는다.
// 실제 git commit 으로 보는 흐름은 pre-commit.spec.ts 가 맡는다.

import assert from "node:assert/strict"
import type { spawnSync } from "node:child_process"
import { globSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { describe, test } from "node:test"
import { tempDir } from "../modules/testkit/temp.ts"
import { fragmentRefProblems, VIOLATION } from "../scripts/docs/command-refs.ts"
import { captureOutput } from "../modules/testkit/capture.ts"
import { main, neutralFindings, oxfmtRunner, oxlintRunner } from "./pre-commit.ts"

const enoent = Object.assign(new Error("spawnSync oxlint ENOENT"), { code: "ENOENT" })

describe("pre-commit 의 Oxlint 실행 명령", () => {
  test("전역 oxlint 가 없으면 CI 와 같은 고정 버전 npx 로 돌린다", () => {
    assert.deepEqual(oxlintRunner({ error: enoent, status: null, stdout: "", stderr: "" }), { command: "npx", args: ["-y", "oxlint@1.97.0"] })
  })

  test("전역 oxlint 의 버전이 다르면 고정 버전 npx 로 돌린다", () => {
    assert.deepEqual(oxlintRunner({ status: 0, stdout: "Version: 1.10.0\n", stderr: "" }), { command: "npx", args: ["-y", "oxlint@1.97.0"] })
  })

  test("전역 oxlint 가 지정 버전이면 그것을 쓴다", () => {
    assert.deepEqual(oxlintRunner({ status: 0, stdout: "Version: 1.97.0\n", stderr: "" }), { command: "oxlint", args: [] })
  })

  test("전역 oxlint 가 버전 확인에서 실패하면 이유를 내고 막는다", () => {
    assert.deepEqual(oxlintRunner({ status: 3, stdout: "", stderr: "깨진 설치\n" }), { error: "pre-commit: Oxlint 실행에 실패했다. 깨진 설치" })
  })
})

describe("pre-commit 의 Oxfmt 실행 명령", () => {
  test("전역 oxfmt 가 없으면 형식 검사를 건너뛰지 않고 CI 와 같은 고정 버전 npx 로 돌린다", () => {
    assert.deepEqual(oxfmtRunner({ error: enoent, status: null, stdout: "", stderr: "" }), { command: "npx", args: ["-y", "oxfmt@0.82.0"] })
  })

  test("전역 oxfmt 의 버전이 다르면 고정 버전 npx 로 돌린다", () => {
    assert.deepEqual(oxfmtRunner({ status: 0, stdout: "Version: 0.10.0\n", stderr: "" }), { command: "npx", args: ["-y", "oxfmt@0.82.0"] })
  })

  test("전역 oxfmt 가 지정 버전이면 그것을 쓴다", () => {
    assert.deepEqual(oxfmtRunner({ status: 0, stdout: "Version: 0.82.0\n", stderr: "" }), { command: "oxfmt", args: [] })
  })

  test("전역 oxfmt 가 버전 확인에서 실패하면 이유를 내고 막는다", () => {
    assert.deepEqual(oxfmtRunner({ status: 3, stdout: "", stderr: "깨진 설치\n" }), { error: "pre-commit: Oxfmt 실행에 실패했다. 깨진 설치" })
  })
})

describe("pre-commit 의 내보내는 스킬 파일 개인 도구 이름 검사", () => {
  function repo(): string {
    const root = tempDir("pre-commit-neutral-")
    const files: Record<string, string> = {
      "scripts/team-export/export-to-team.ts": "export const SHARED_SKILLS = ['shared']\n",
      "skills/shared/SKILL.md": "공용\n",
      "skills/orch/SKILL.md": "개인\n",
    }
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), text)
    }
    return root
  }
  const LIST = "scripts/team-export/export-to-team.ts"
  // 인덱스의 내용. 내보내기 목록은 따로 주지 않으면 공용 스킬 shared 하나다
  const staged =
    (blobs: Record<string, string>, list: string | null = "export const SHARED_SKILLS = ['shared']\n") =>
    (path: string) =>
      path === LIST && !(path in blobs) ? (list === null ? null : Buffer.from(list)) : path in blobs ? Buffer.from(blobs[path]) : null

  test("내보내는 스킬 문서의 스테이징된 내용에 orch 가 있으면 줄과 이름을 낸다", () => {
    const blobs = { "skills/shared/SKILL.md": "첫 줄\n`orch pr reply` 로 회신한다\n" }
    assert.deepEqual(neutralFindings(repo(), Object.keys(blobs), staged(blobs)), { findings: ["skills/shared/SKILL.md:2: orch"], unreadable: [] })
  })

  test("내보내지 않는 스킬, 변경 조각, 스킬 밖 파일은 보지 않는다", () => {
    const blobs = { "skills/orch/SKILL.md": "orch\n", "skills/shared/changes/a.patch.md": "- orch 안내\n", "docs/a.md": "orch\n" }
    assert.deepEqual(neutralFindings(repo(), Object.keys(blobs), staged(blobs)), { findings: [], unreadable: [] })
  })

  test("스테이징된 내용을 읽지 못한 내보내는 파일은 따로 알린다", () => {
    assert.deepEqual(neutralFindings(repo(), ["skills/shared/SKILL.md"], staged({})), { findings: [], unreadable: ["skills/shared/SKILL.md"] })
  })

  test("인덱스에 내보내기 목록 파일이 없는 저장소에서는 보지 않는다", () => {
    assert.deepEqual(neutralFindings(repo(), ["skills/shared/SKILL.md"], staged({ "skills/shared/SKILL.md": "orch\n" }, null)), { findings: [], unreadable: [] })
  })

  test("작업 트리의 목록이 아니라 스테이징된 내보내기 목록으로 대상과 금지 이름을 정한다", () => {
    const root = repo()
    writeFileSync(join(root, LIST), "export const SHARED_SKILLS = ['shared']\n")
    mkdirSync(join(root, "skills/plan"))
    const blobs = { "skills/shared/SKILL.md": "`plan` 이 맡는다\n", "skills/plan/SKILL.md": "orch 를 쓴다\n" }
    const list = "export const SHARED_SKILLS = ['shared', 'plan']\n"
    assert.deepEqual(neutralFindings(root, Object.keys(blobs), staged(blobs, list)), { findings: ["skills/plan/SKILL.md:1: orch"], unreadable: [] })
  })

  test("내보내기 목록을 읽지 못하면 검사하지 못한 이유를 돌려준다", () => {
    const result = neutralFindings(repo(), ["skills/shared/SKILL.md"], staged({ "skills/shared/SKILL.md": "orch\n" }, "// 목록 없음\n"))
    assert.match(result.skipped ?? "", /SHARED_SKILLS/)
    assert.deepEqual(result.findings, [])
  })
})

describe("pre-commit 의 변경 조각 명령 참조 검사", () => {
  const ROOT = join(import.meta.dirname, "..")
  const FRAGMENT = "skills/orch/changes/refs-test.patch.md"
  // 인덱스의 파일 목록을 흉내 낸다. 작업 트리의 파일 목록이다
  const TRACKED = globSync(["skills/**/*", "export-only-skills/**/*"], { cwd: ROOT, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)))
  const problems = (text: string, tracked = TRACKED, path = FRAGMENT) => fragmentRefProblems(tracked, [path], () => text)

  test("조각이 동작 없는 orch 명령을 적으면 CI 와 같은 MISSING 줄을 낸다", () => {
    assert.deepEqual(problems("- `orch relay` 로 알려요.\n"), [`MISSING ${FRAGMENT}:1 orch relay`])
  })

  test("조각이 없는 스크립트를 가리키거나 orch 를 파일 경로로 부르면 줄을 낸다", () => {
    assert.deepEqual(problems("- `$SKILL_DIR/scripts/no-such.ts` 를 써요.\n"), [`MISSING ${FRAGMENT}:1 scripts/no-such.ts`])
    assert.match(problems("- `$SKILL_DIR/scripts/doctor/orch-doctor.ts` 를 써요.\n").join("\n"), /^OLD-CALL .*refs-test\.patch\.md:1: /)
  })

  test("있는 명령과 있는 스크립트를 적은 조각은 통과한다", () => {
    assert.deepEqual(problems("- `orch relay --help` 와 `$SKILL_DIR/scripts/doctor` 를 안내해요.\n"), [])
  })

  test("스크립트가 있는지는 작업 트리가 아니라 인덱스 목록으로 본다", () => {
    // 작업 트리에 없어도 인덱스에 있으면 통과하고, 작업 트리에 있어도 인덱스에 없으면 걸린다
    assert.deepEqual(problems("- `$SKILL_DIR/scripts/extra.ts` 를 써요.\n", [...TRACKED, "skills/orch/scripts/extra.ts"]), [])
    const without = TRACKED.filter((path) => path !== "skills/test-speed/scripts/bench.ts")
    const fragment = "skills/test-speed/changes/a.patch.md"
    assert.deepEqual(problems("- `$SKILL_DIR/scripts/bench.ts` 를 써요.\n", without, fragment), [`MISSING ${fragment}:1 scripts/bench.ts`])
  })

  test("작업 트리에서만 지운 명령 스크립트는 인덱스에 있으면 통과한다", () => {
    const deleted = () => false
    assert.deepEqual(
      fragmentRefProblems(TRACKED, [FRAGMENT], () => "- `orch board show x` 를 써요.\n", deleted),
      [],
    )
  })

  test("스테이징된 내용을 읽지 못한 조각은 따로 알린다", () => {
    assert.deepEqual(
      fragmentRefProblems(TRACKED, [FRAGMENT], () => null),
      [`${FRAGMENT}: 스테이징된 내용을 읽지 못했다`],
    )
  })

  function commit(staged: string, result: { status: number | null; stderr?: string; error?: Error }, checker = "scripts/docs/command-refs.ts") {
    const spawned: string[][] = []
    const run = ((command: string, args: string[]) => {
      if (command !== "git") {
        spawned.push([command, ...args])
        return { stderr: "", ...result }
      }
      if (args[0] === "diff") return { status: 0, stdout: `:000000 100644 0000000 1234567 A\0${staged}\0` }
      if (args[0] === "ls-files") return { status: 0, stdout: args.includes("scripts/docs/command-refs.ts") ? checker : "" }
      return { status: 0, stdout: "- 고쳐요.\n" }
    }) as unknown as typeof spawnSync
    const done = captureOutput(() => main([], run))
    return { code: done.result, stderr: done.stderr, spawned }
  }

  test("검사기가 위반을 알리면 그 줄을 내고 커밋을 막는다", () => {
    const done = commit(FRAGMENT, { status: VIOLATION, stderr: "MISSING a:1 orch relay\n" })
    assert.equal(done.code, 1)
    assert.match(done.stderr, /^MISSING a:1 orch relay\n.*커밋하지 않았다/)
    assert.deepEqual(done.spawned, [[process.execPath, "scripts/docs/command-refs.ts", FRAGMENT]])
  })

  test("검사기가 실행되지 못하면 커밋을 막지 않고 검사하지 못했다고 한 줄로 알린다", () => {
    for (const result of [
      { status: 1, stderr: "file:///x.ts:3\n  const =\n\nSyntaxError: Unexpected token\n    at y\n" },
      { status: null, error: new Error("spawn 실패") },
    ]) {
      const done = commit(FRAGMENT, result)
      assert.equal(done.code, 0, done.stderr)
      assert.match(done.stderr, /^pre-commit: 변경 조각의 명령 참조를 검사하지 못했다\. (SyntaxError: Unexpected token|spawn 실패)\n/)
    }
  })

  test("조각이 없는 커밋과 검사기가 없는 저장소에서는 검사기를 띄우지 않는다", () => {
    assert.deepEqual(commit("docs/a.md", { status: VIOLATION }).spawned, [])
    assert.deepEqual(commit(FRAGMENT, { status: VIOLATION }, "").spawned, [])
  })
})
