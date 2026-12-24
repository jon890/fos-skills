// pre-commit 훅의 판단(Oxlint 와 Oxfmt 실행 명령 고르기, 내보내는 스킬 파일의 개인 도구 이름)을 함수로 직접 본다. 프로세스를 띄우지 않는다.
// 실제 git commit 으로 보는 흐름은 pre-commit.spec.ts 가 맡는다.

import assert from "node:assert/strict"
import type { spawnSync } from "node:child_process"
import { globSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { describe, test } from "node:test"
import { tempDir } from "../modules/testkit/temp.ts"
import { fragmentRefProblems, main as checkRefs, VIOLATION } from "../scripts/docs/command-refs.ts"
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
    const without = TRACKED.filter((path) => path !== "skills/pr-review/scripts/review_reply.ts")
    const fragment = "skills/pr-review/changes/a.patch.md"
    assert.deepEqual(problems("- `$SKILL_DIR/scripts/review_reply.ts` 를 써요.\n", without, fragment), [`MISSING ${fragment}:1 scripts/review_reply.ts`])
  })

  test("명령 표에 있어도 스크립트가 인덱스에 없으면 걸린다", () => {
    const without = TRACKED.filter((path) => path !== "skills/orch/scripts/wait/watch-questions.ts")
    assert.deepEqual(problems("- `orch wait questions` 를 써요.\n", without), [`MISSING ${FRAGMENT}:1 orch wait questions`])
    assert.deepEqual(problems("- `orch wait questions` 를 써요.\n"), [])
  })

  // 검사기의 main 에 git 대신 가짜를 준다. 인덱스에는 TRACKED 가 있고 조각은 하나다
  function check(fragment: string, git: { files?: string[]; intent?: string[]; dirtyTable?: boolean } = {}) {
    const run = ((_command: string, args: string[]) => {
      const list = (paths: string[]) => ({ status: 0, stdout: paths.map((path) => `${path}\0`).join("") })
      if (args[0] === "ls-files") return list([...TRACKED, ...(git.files ?? [])])
      if (args[0] === "diff" && args.includes("--quiet")) return { status: git.dirtyTable ? 1 : 0, stdout: "" }
      if (args[0] === "diff") return list(git.intent ?? [])
      return { status: 0, stdout: fragment }
    }) as unknown as typeof spawnSync
    return captureOutput(() => checkRefs([FRAGMENT], ROOT, run))
  }

  test("git add -N 만 한 스크립트는 커밋에 없으므로 가리키는 조각이 걸린다", () => {
    const script = "skills/orch/scripts/extra.ts"
    const fragment = "- `$SKILL_DIR/scripts/extra.ts` 를 써요.\n"
    assert.equal(check(fragment, { files: [script] }).result, 0)
    const done = check(fragment, { files: [script], intent: [script] })
    assert.equal(done.result, VIOLATION)
    assert.equal(done.stderr, `MISSING ${FRAGMENT}:1 scripts/extra.ts\n`)
  })

  test("명령 표가 인덱스와 다르거나 추적되지 않으면 위반이 아닌 종료 코드와 이유 한 줄을 낸다", () => {
    const dirty = check("- `orch relay` 를 써요.\n", { dirtyTable: true })
    assert.equal(dirty.result, 1)
    assert.match(dirty.stderr, /^명령 표에 스테이징하지 않은 변경이 있다: skills\/orch\/scripts\/lib\/commands\.ts\n$/)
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

  test("검사기가 건너뛴 이유를 한 줄로 내면 그 줄을 붙여 알린다", () => {
    const done = commit(FRAGMENT, { status: 1, stderr: "명령 표에 스테이징하지 않은 변경이 있다: x\n" })
    assert.equal(done.code, 0, done.stderr)
    assert.match(done.stderr, /^pre-commit: 변경 조각의 명령 참조를 검사하지 못했다\. 명령 표에 스테이징하지 않은 변경이 있다: x\n/)
  })

  test("조각이 없는 커밋과 검사기가 없는 저장소에서는 검사기를 띄우지 않는다", () => {
    assert.deepEqual(commit("docs/a.md", { status: VIOLATION }).spawned, [])
    assert.deepEqual(commit(FRAGMENT, { status: VIOLATION }, "").spawned, [])
  })
})
