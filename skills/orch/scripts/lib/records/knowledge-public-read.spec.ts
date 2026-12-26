// 원격 기본 브랜치의 고정 커밋에서 공개 문서를 읽는 길(lib/records/knowledge-public-read.ts)을 본다(스펙 REQ4, REQ10).
// git 은 lib/proc.ts 의 withRun 으로 넣은 가짜가 답한다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, mock, test } from "node:test"
import { withRun, type RunResult } from "../proc.ts"
import { readPublicDocs } from "./knowledge-public-read.ts"
import { renderDoc } from "../../core/knowledge-public.ts"

const MAIN = "a".repeat(40)
const TOPIC = "b".repeat(40)
const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false })
const fail = (stderr: string): RunResult => ({ code: 128, stdout: "", stderr, timedOut: false })

const DOC = renderDoc({ topic: "리뷰 설정", verified: "2026-12-01", context: ["설정 화면 위치는 Settings 다"], evidence: ["https://example.com/docs"] })
const NO_DATE = renderDoc({ topic: "날짜 없는 주제", verified: null, context: ["사실"], evidence: ["https://example.com/a"] })

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kp-read-"))
  mkdirSync(join(dir, "cache.git"))
  writeFileSync(join(dir, "cache.git", "HEAD"), "ref: refs/heads/main\n")
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

type Remote = { head?: string; branch?: string; fetched?: boolean; listing?: string; lsRemote?: RunResult }

function fakeGit(remote: Remote, calls: string[][]) {
  const objects = new Set<string>(remote.fetched ? [MAIN] : [])
  return (argv: string[]): RunResult => {
    calls.push(argv)
    const args = argv[1] === "--git-dir" ? argv.slice(3) : argv.slice(1)
    if (args[0] === "ls-remote") return remote.lsRemote ?? ok(`ref: refs/heads/${remote.branch ?? "main"}\tHEAD\n${remote.head ?? MAIN}\tHEAD\n`)
    if (args[0] === "cat-file" && args[1] === "-e") return objects.has(args[2].replace("^{commit}", "")) ? ok() : fail("missing")
    if (args[0] === "fetch") {
      objects.add(MAIN)
      return ok()
    }
    if (args[0] === "ls-tree") {
      assert.equal(args[2], remote.head ?? MAIN, "고정한 커밋의 트리만 읽는다")
      return ok(remote.listing ?? "")
    }
    if (args[0] === "cat-file" && args[1] === "blob") return ok(args[2] === "1".repeat(40) ? DOC : NO_DATE)
    throw new Error(`모르는 git 호출: ${argv.join(" ")}`)
  }
}

const entry = (mode: string, type: string, object: string, path: string) => `${mode} ${type} ${object}\t${path}\0`

test("기본 브랜치 고정 커밋의 공개 폴더 일반 파일(실행 권한 포함)만 읽고 심볼릭 링크와 하위 폴더는 뺀다", () => {
  const calls: string[][] = []
  const listing = [
    entry("100644", "blob", "1".repeat(40), "docs/knowledge/public/리뷰-설정.md"),
    entry("100755", "blob", "2".repeat(40), "docs/knowledge/public/날짜-없는-주제.md"),
    entry("120000", "blob", "3".repeat(40), "docs/knowledge/public/link.md"),
    entry("040000", "tree", "4".repeat(40), "docs/knowledge/public/sub"),
    entry("100644", "blob", "5".repeat(40), "docs/knowledge/public/readme.txt"),
  ].join("")
  const read = withRun(fakeGit({ listing }, calls), () => readPublicDocs({ remote: "https://example.com/fos-skills.git", gitDir: join(dir, "cache.git") }))
  assert.ok(read.ok, JSON.stringify(read))
  assert.equal(read.ok && read.commit, MAIN)
  assert.deepEqual(read.ok && read.files.map((f) => [f.path, f.verified]), [
    ["docs/knowledge/public/날짜-없는-주제.md", null],
    ["docs/knowledge/public/리뷰-설정.md", "2026-12-01"],
  ])
  assert.ok(
    calls.some((c) => c.includes("fetch") && c.includes("refs/heads/main")),
    "기본 브랜치를 받는다",
  )
})

test("문서의 순서는 언어 설정과 관계없이 같다", () => {
  const { compare } = new Intl.Collator("ko-KR")
  const korean = mock.method(String.prototype, "localeCompare", function (this: string, that: string) {
    return compare(String(this), that)
  })
  const names = ["codex-리뷰", "z-설정", "리뷰-설정"]
  const listing = names.map((name) => entry("100644", "blob", "1".repeat(40), `docs/knowledge/public/${name}.md`)).join("")
  try {
    const read = withRun(fakeGit({ listing }, []), () => readPublicDocs({ remote: "/remote.git", gitDir: join(dir, "cache.git") }))
    assert.deepEqual(read.ok && read.files.map((f) => f.key), names)
  } finally {
    korean.mock.restore()
  }
})

test("토픽 브랜치나 작업 트리의 내용이 아니라 ls-remote 가 가리킨 기본 브랜치 커밋을 쓴다", () => {
  const calls: string[][] = []
  const read = withRun(fakeGit({ branch: "trunk", fetched: true, listing: "" }, calls), () => readPublicDocs({ remote: "/remote.git", gitDir: join(dir, "cache.git") }))
  assert.deepEqual(read, { ok: true, commit: MAIN, branch: "trunk", files: [] }, "문서가 없으면 성공한 무결과다")
  assert.ok(!calls.some((c) => c.includes("fetch")), "고정 커밋이 이미 있으면 다시 받지 않는다")
})

test("원격 조회 실패는 무결과와 나눠 실패로 돌려준다", () => {
  const read = withRun(fakeGit({ lsRemote: fail("fatal: could not read") }, []), () => readPublicDocs({ remote: "/missing.git", gitDir: join(dir, "cache.git") }))
  assert.equal(read.ok, false)
  assert.match(!read.ok ? read.error : "", /원격 조회 실패/)
})

test("받은 뒤에도 고정 커밋이 없으면 다른 커밋을 쓰지 않고 실패로 돌려준다", () => {
  const read = withRun(fakeGit({ head: TOPIC }, []), () => readPublicDocs({ remote: "/remote.git", gitDir: join(dir, "cache.git") }))
  assert.deepEqual(read, { ok: false, error: "고정한 커밋을 받지 못했다" })
})

test("받을 저장소를 만들다 끊겨 빈 폴더만 남으면 다시 만든다", () => {
  const gitDir = join(dir, "cut.git")
  mkdirSync(gitDir)
  const answer = fakeGit({}, [])
  let made = false
  const runner = (argv: string[]): RunResult => {
    if (argv[1] === "init") {
      made = true
      return ok()
    }
    return made || argv[1] === "ls-remote" ? answer(argv) : fail(`fatal: not a git repository: '${gitDir}'`)
  }
  assert.equal(withRun(runner, () => readPublicDocs({ remote: "/remote.git", gitDir })).ok, true)
})

// 이 낱말이 든 git 호출만 answer 로 답하고 나머지는 fakeGit 이 답한다
function readWith(word: string, answer: RunResult, gitDir = join(dir, "cache.git")) {
  const listing = entry("100644", "blob", "1".repeat(40), "docs/knowledge/public/리뷰-설정.md")
  const git = fakeGit({ listing }, [])
  const runner = (argv: string[]): RunResult => (argv.includes(word) ? answer : argv[1] === "init" ? ok() : git(argv))
  return withRun(runner, () => readPublicDocs({ remote: "/remote.git", gitDir }))
}

test("받기와 읽기의 어느 단계가 실패해도 문서가 없는 것이 아니라 실패로 돌려준다", () => {
  const error = (word: string, answer: RunResult, gitDir?: string) => {
    const read = readWith(word, answer, gitDir)
    assert.ok(!read.ok, word)
    return read.error
  }
  assert.match(error("ls-remote", { ...fail(""), code: 124, timedOut: true }), /시간 한도를 넘겼다/)
  assert.match(error("init", fail("권한 없음"), join(dir, "new.git")), /받을 저장소를 만들지 못했다: 권한 없음/)
  assert.match(error("fetch", fail("연결 끊김")), /기본 브랜치를 받지 못했다: 연결 끊김/)
  assert.match(error("ls-tree", fail("bad tree")), /공개 폴더를 읽지 못했다: bad tree/)
  assert.match(error("blob", fail("bad blob")), /리뷰-설정\.md 를 읽지 못했다: bad blob/)
})

test("원격이 기본 브랜치 이름이나 커밋 가운데 하나만 알려 주면 읽지 못한 것이다", () => {
  for (const stdout of ["", `${MAIN}\tHEAD\n`, "ref: refs/heads/main\tHEAD\n"]) assert.deepEqual(readWith("ls-remote", ok(stdout)), { ok: false, error: "원격 기본 브랜치를 읽지 못했다" })
})

test("문서 꼴이 아닌 공개 파일도 빼지 않고 원문과 함께 돌려준다", () => {
  const read = readWith("blob", ok("# 꼴이 다른 글\n"))
  assert.deepEqual(read.ok && read.files, [{ path: "docs/knowledge/public/리뷰-설정.md", key: "리뷰-설정", text: "# 꼴이 다른 글\n", doc: null, verified: null }])
})

test("원격 이름은 넘긴 저장소 폴더에서 찾는다", () => {
  const cwds: Array<string | undefined> = []
  const git = fakeGit({}, [])
  const read = (cwd?: string) =>
    withRun(
      (argv, opts) => {
        if (argv[1] === "ls-remote") cwds.push(opts.cwd)
        return git(argv)
      },
      () => readPublicDocs({ remote: "origin", gitDir: join(dir, "cache.git"), cwd }),
    )
  read("/repo")
  read()
  assert.deepEqual(cwds, ["/repo", undefined])
})
