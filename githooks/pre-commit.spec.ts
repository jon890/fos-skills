// 인덱스의 변경 조각과 코드로 커밋 허용 여부를 판단한다.
import assert from "node:assert/strict"
import type { spawnSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { beforeEach, describe, test } from "node:test"
import { captureOutput } from "../modules/testkit/capture.ts"
import { MemoryGit } from "../modules/testkit/git-memory.ts"
import { inProcessSpawn, type Command } from "../modules/testkit/inproc.ts"
import { tempDir } from "../modules/testkit/temp.ts"
import { main } from "./pre-commit.ts"

const FRAGMENT = "skills/example/changes/update.patch.md"
let repo = ""
let memory: MemoryGit
let tool: "oxlint" | "oxfmt" | undefined

function git(args: string[]): string {
  const done = memory.run(args, { cwd: repo })
  assert.equal(done.code, 0, done.stderr)
  return done.stdout
}

function write(path: string, content: string) {
  const full = join(repo, path)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
  git(["add", path])
}

const oxlint: Command = (args, { cwd }) => {
  if (args[0] === "--version") return { status: 0, stdout: "Version: 1.97.0\n" }
  assert.deepEqual(args.slice(2), ["--deny-warnings", "--", "nested/has space.ts"])
  const source = readFileSync(join(cwd, args[4]), "utf8")
  if (source === "경고가 있는 내용\n") return { status: 1, stderr: "스테이징된 파일에 경고가 있다\n" }
  return { status: 0 }
}

const oxfmt: Command = (args, { cwd }) => {
  if (args[0] === "--version") return { status: 0, stdout: "Version: 0.82.0\n" }
  assert.deepEqual(args, ["--config", ".oxfmtrc.json", "--check", "--no-error-on-unmatched-pattern", "--", "./nested/has space.mjs"])
  assert.equal(JSON.parse(readFileSync(join(cwd, args[1]), "utf8")).semi, false)
  const source = readFileSync(join(cwd, args[5]), "utf8")
  if (source === "export const value=1;\n") return { status: 1, stderr: "스테이징된 파일의 포맷이 맞지 않는다\n" }
  return { status: 0 }
}

function checkCommit() {
  const commands: Record<string, Command> = {
    git(args) {
      if (args[0] === "diff") {
        assert.deepEqual(args, ["diff", "--cached", "--raw", "--no-renames", "--diff-filter=AMT", "-z"])
        // 메모리 git 이 읽은 인덱스 경로를 일반 파일 추가의 --raw 형식으로 전달한다.
        const paths = git(["diff", "--cached", "--name-only", "--diff-filter=AMT", "-z"]).split("\0").filter(Boolean)
        const added = ":000000 100644 0000000 1234567 A"
        return { status: 0, stdout: paths.map((path) => `${added}\0${path}\0`).join("") }
      }
      const done = memory.run(args, { cwd: repo })
      assert.notEqual(done.code, 129, done.stderr)
      return { status: done.code, stdout: done.stdout, stderr: done.stderr }
    },
  }
  if (tool) commands[tool] = tool === "oxlint" ? oxlint : oxfmt
  const run = inProcessSpawn(commands) as typeof spawnSync
  return captureOutput(() => main([], run))
}

describe("pre-commit 훅", () => {
  beforeEach(() => {
    repo = tempDir("pre-commit-")
    memory = new MemoryGit()
    tool = undefined
    git(["init", "-q", "-b", "main"])
    write("base.txt", "base\n")
    git(["commit", "-q", "-m", "init"])
  })

  test("잘못된 조각을 스테이징하면 이유를 내고 커밋을 막는다", () => {
    write(FRAGMENT, "이것은 목록 항목이 아니다\n")
    const done = checkCommit()
    assert.equal(done.result, 1)
    assert.match(done.stderr, new RegExp(`${FRAGMENT}: 목록 항목`))
  })

  test("맞는 조각은 커밋한다", () => {
    write(FRAGMENT, "- 형식이 맞는 조각이다\n")
    const done = checkCommit()
    assert.equal(done.result, 0, done.stderr)
  })

  test("변경 조각이 없으면 커밋한다", () => {
    write("plain.txt", "일반 파일\n")
    const done = checkCommit()
    assert.equal(done.result, 0, done.stderr)
  })

  test("작업 트리 내용 대신 인덱스의 blob 을 검사한다", () => {
    write(FRAGMENT, "목록이 아닌 스테이징 내용\n")
    writeFileSync(join(repo, FRAGMENT), "- 작업 트리의 올바른 내용\n")
    const done = checkCommit()
    assert.equal(done.result, 1)
    assert.match(done.stderr, new RegExp(`${FRAGMENT}: 목록 항목`))
  })

  test("전역 Oxlint도 npx도 없으면 설치 안내 한 줄을 내고 커밋한다", () => {
    write("example.ts", "export const value = 1\n")
    const done = checkCommit()
    assert.equal(done.result, 0, done.stderr)
    assert.match(done.stderr, /npm install -g oxlint@1\.97\.0/)
    assert.equal(done.stderr.trim().split("\n").length, 1)
  })

  test("Oxlint는 스테이징된 TypeScript 경고를 보고 커밋을 막는다", () => {
    tool = "oxlint"
    write("nested/has space.ts", "경고가 있는 내용\n")
    writeFileSync(join(repo, "nested/has space.ts"), "수정한 내용\n")
    write("notes.md", "스테이징된 문서\n")
    const done = checkCommit()
    assert.equal(done.result, 1)
    assert.match(done.stderr, /스테이징된 파일에 경고가 있다/)
  })

  test("스테이징한 TypeScript가 검사에 통과하면 작업 트리에 경고가 있어도 커밋한다", () => {
    tool = "oxlint"
    write("nested/has space.ts", "수정한 내용\n")
    writeFileSync(join(repo, "nested/has space.ts"), "경고가 있는 내용\n")
    writeFileSync(join(repo, "unstaged.ts"), "경고가 있는 내용\n")
    const done = checkCommit()
    assert.equal(done.result, 0, done.stderr)
  })

  test("Oxfmt가 없으면 설치 안내 한 줄을 내고 커밋한다", () => {
    write(".oxfmtrc.json", '{"semi":false}\n')
    write("example.mjs", "export const value = 1\n")
    const done = checkCommit()
    assert.equal(done.result, 0, done.stderr)
    assert.match(done.stderr, /npm install -g oxfmt@0\.82\.0/)
    assert.equal(done.stderr.trim().split("\n").length, 1)
  })

  test("Oxfmt는 작업 트리에 고쳐 둔 파일도 인덱스에서 읽어 포맷이 다르면 커밋을 막는다", () => {
    tool = "oxfmt"
    write(".oxfmtrc.json", '{"semi":false}\n')
    write("nested/has space.mjs", "export const value=1;\n")
    writeFileSync(join(repo, "nested/has space.mjs"), "export const value = 1\n")
    const done = checkCommit()
    assert.equal(done.result, 1)
    assert.match(done.stderr, /스테이징된 파일의 포맷이 맞지 않는다/)
  })

  test("Oxfmt는 스테이징된 포맷 설정과 파일을 검사해 작업 트리의 수정과 상관없이 커밋한다", () => {
    tool = "oxfmt"
    write(".oxfmtrc.json", '{"semi":false}\n')
    write("nested/has space.mjs", "export const value = 1\n")
    write("notes.md", "스테이징된 문서\n")
    writeFileSync(join(repo, ".oxfmtrc.json"), '{"semi":true}\n')
    writeFileSync(join(repo, "nested/has space.mjs"), "export const value=1;\n")
    writeFileSync(join(repo, "unstaged.mjs"), "export const value=1;\n")
    const done = checkCommit()
    assert.equal(done.result, 0, done.stderr)
  })

  // spawnSync 의 기본 maxBuffer 는 1MB 라, 파일 수천 개를 스테이징하면 목록이 잘려 커밋이 막혔다
  test("스테이징 목록이 1MB 를 넘어도 읽고, 읽지 못하면 오류를 이유로 낸다", () => {
    const calls: { args: readonly string[]; maxBuffer?: number }[] = []
    const run = ((_command: string, args: readonly string[], options: { maxBuffer?: number }) => {
      calls.push({ args, maxBuffer: options.maxBuffer })
      return { status: null, stdout: "", stderr: "", error: new Error("spawnSync git ENOBUFS") }
    }) as unknown as typeof spawnSync
    const done = captureOutput(() => main([], run))
    assert.equal(done.result, 1)
    assert.match(done.stderr, /ENOBUFS/)
    assert.equal(calls[0].args[0], "diff")
    assert.ok((calls[0].maxBuffer ?? 0) >= 64 * 1024 * 1024)
  })
})
