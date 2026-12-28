// check-diff 명령 경계 테스트. 임시 저장소에 기존 금지어를 둔 파일을 커밋하고 줄을 더한 뒤 돌린다.
// 기존 줄의 발견이 종료 코드를 올리면 이 모드를 둔 의미가 없고, 더한 줄의 발견이 「기존 줄」 로 빠지면 금지어가 통과한다. 두 방향을 함께 고정한다.
// 명령 경로는 helpers.ts 의 DIFF 상수 하나다.
import assert from "node:assert/strict"
import { mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { checkerCode } from "../scripts/check-diff.ts"
import { DiffGit } from "./diff-git.ts"
import { isExcluded, readExclusions } from "../scripts/exclude.ts"
import { CHECK, DIFF, RULES, STYLE, cleanEnv, run as runCommand, tempDir, write, type Command, type Commands } from "./helpers.ts"

const GIT_ENV = cleanEnv()
const memory = new DiffGit()

function git(cwd: string, ...args: string[]): string {
  const repo = memory.repo(cwd)
  switch (args[0]) {
    case "add":
      if (args.includes(".")) repo.addAll()
      else repo.add(args.slice(1).filter((arg) => arg !== "--"))
      return ""
    case "commit":
      repo.commit(args.some((arg) => arg.startsWith("-") && arg.includes("a")))
      return ""
    case "checkout":
      repo.checkout(args.at(-1)!, args.includes("-b"))
      return ""
    case "mv":
      repo.move(args[1], args[2])
      return ""
    default: {
      const done = memory.command(args, { cwd, env: GIT_ENV, input: "" })
      assert.equal(done.status, 0, args.join(" "))
      return String(done.stdout ?? "")
    }
  }
}

function initRepo(dir: string): string {
  memory.init(dir)
  return dir
}

const COMMANDS: Commands = { git: memory.command }
const run = (argv: string[], opts: Parameters<typeof runCommand>[1] = {}) => runCommand(argv, { ...opts, commands: COMMANDS })

const OLD = "# 문서\n\n장애를 트리아지한다.\n\n둘째 단락이다.\n"

function makeRepo() {
  const root = initRepo(tempDir())
  write(join(root, "doc.md"), OLD)
  git(root, "add", ".")
  git(root, "commit", "-q", "-m", "init")
  return root
}

const diff = (root: string, ...args: string[]) => run(DIFF, { cwd: root, env: GIT_ENV, args })

const sections = (out: string) => {
  const [fresh, old = ""] = out.split("## 기존 줄")
  return [fresh, old]
}

describe("이번 변경과 기존 줄", () => {
  for (const tracked of [true, false]) {
    test(`한글 파일명 자동 탐색 (${tracked ? "추적 중" : "새 파일"})`, () => {
      const root = makeRepo()
      const name = "한글 문서.md"
      const file = join(root, name)
      const clean = "문제 없는 문장이다.\n"
      write(file, clean)
      if (tracked) {
        git(root, "add", "--", name)
        git(root, "commit", "-qm", "add document")
      }
      write(file, clean + "\n범위 1~2 와 3~4 다.\n")
      const refused = diff(root)
      assert.equal(refused.code, 1, refused.stdout + refused.stderr)
      assert.ok(refused.stdout.includes(`${name}:3  실패 [TILDE]`), refused.stdout)

      write(file, clean + "\n범위 1-2 와 3-4 다.\n")
      const accepted = diff(root)
      assert.equal(accepted.code, 0, accepted.stdout + accepted.stderr)
    })
  }

  test("더한 단락의 TILDE 는 실패이고 기존 단락의 TILDE 는 참고다", () => {
    const root = initRepo(tempDir())
    write(join(root, "doc.md"), "기존 범위 1~2 와 3~4 다.\n")
    git(root, "add", ".")
    git(root, "commit", "-qm", "init")
    write(join(root, "doc.md"), "기존 범위 1~2 와 3~4 다.\n\n새 문장이다.\n")
    assert.equal(diff(root).code, 0)
    write(join(root, "doc.md"), "기존 범위 1~2 와 3~4 다.\n\n새 범위 5~6 와 7~8 이다.\n")
    const done = diff(root)
    assert.equal(done.code, 1, done.stdout + done.stderr)
    assert.ok(sections(done.stdout).every((part) => part.includes("실패 [TILDE]")))
  })

  test("새 엠대시만 작업 트리와 스테이징 검사에서 실패한다", () => {
    const root = initRepo(tempDir())
    const doc = join(root, "doc.md")
    const oldText = "# 기존 제목 — 부제\n"
    write(doc, oldText)
    git(root, "add", ".")
    git(root, "commit", "-qm", "init")

    write(doc, oldText + "\n새 문장이다.\n")
    assert.equal(diff(root).code, 0)
    git(root, "add", ".")
    assert.equal(diff(root, "--staged").code, 0)

    write(doc, oldText + "\n새 문장이다 — 엠대시가 있다.\n")
    const done = diff(root)
    assert.equal(done.code, 1, done.stdout + done.stderr)
    assert.ok(sections(done.stdout).every((part) => part.includes("실패 [DASH]")))
    git(root, "add", ".")
    const staged = diff(root, "--staged")
    assert.equal(staged.code, 1, staged.stdout + staged.stderr)
    assert.match(staged.stdout, /doc.md:3  실패 \[DASH\]/)
  })

  test("기존 줄의 발견은 실패로 올리지 않고 기존 줄 묶음에 둔다", () => {
    const root = makeRepo()
    write(join(root, "doc.md"), OLD + "\n새로 더한 문장이다.\n")
    const done = diff(root)
    assert.equal(done.code, 0, done.stdout + done.stderr)
    const [fresh, old] = sections(done.stdout)
    assert.ok(!fresh.includes("트리아지"))
    assert.ok(old.includes("doc.md:3"))
  })
  test("더한 줄의 금지어는 실패다", () => {
    const root = makeRepo()
    write(join(root, "doc.md"), OLD + "\n결과를 스윕한다.\n")
    const done = diff(root)
    assert.equal(done.code, 1, done.stdout)
    const [fresh, old] = sections(done.stdout)
    assert.ok(fresh.includes("doc.md:7") && fresh.includes("스윕"))
    assert.ok(old.includes("트리아지"))
  })
  test("바꾼 줄도 이번 변경이다", () => {
    const root = makeRepo()
    write(join(root, "doc.md"), OLD.replace("둘째 단락이다.", "둘째 스파이크다."))
    const done = diff(root)
    assert.equal(done.code, 1, done.stdout)
    assert.ok(sections(done.stdout)[0].includes("doc.md:5"))
  })
  test("더한 줄의 경고는 실패가 아니다", () => {
    const root = makeRepo()
    write(join(root, "doc.md"), OLD + "\n배포 + 검증을 쓴다.\n")
    const done = diff(root)
    assert.equal(done.code, 0, done.stdout)
    assert.ok(sections(done.stdout)[0].includes("인라인 + 연결"))
  })
  test("코드 블록 여부는 파일 전체로 판정한다", () => {
    const root = makeRepo()
    const text = OLD + "\n```\n첫 줄\n```\n"
    write(join(root, "doc.md"), text)
    git(root, "commit", "-qam", "fence")
    write(join(root, "doc.md"), text.replace("첫 줄", "첫 줄\n트리아지 예시"))
    const done = diff(root)
    assert.equal(done.code, 0, done.stdout)
  })
  test("출력의 꼴: 머리 둘, 발견 없음, 빈 줄, 기존 줄의 발견", () => {
    const root = makeRepo()
    write(join(root, "doc.md"), OLD + "\n새로 더한 문장이다.\n")
    assert.equal(
      diff(root).stdout,
      '## 이번 변경 (HEAD 이후 더한 줄)\n발견 없음\n\n## 기존 줄 (참고. 종료 코드에 넣지 않는다)\ndoc.md:3: 금지어 "트리아지" (열 5, 걸린 글자 "트리아지") — 권장: 분류, 분류 작업\n',
    )
  })
  test("금지어 검사기의 줄이 가독성 검사기의 줄보다 앞이다", () => {
    const root = makeRepo()
    write(join(root, "doc.md"), OLD + "\n자세한 것은 §3 에 있다.\n\n결과를 스윕한다.\n")
    const rows = sections(diff(root).stdout)[0]
      .split("\n")
      .filter((row) => row.startsWith(join("doc.md")))
    assert.deepEqual(
      rows.map((row) => (row.includes("금지어") ? "style" : "read")),
      ["style", "read"],
    )
  })
  test("바뀐 .md 가 없으면 통과 한 줄이다", () => {
    const root = makeRepo()
    assert.deepEqual(Object.values(diff(root)).slice(0, 2), [0, "통과: HEAD 이후 바뀐 .md 가 없다\n"])
  })
  test("지운 파일은 보지 않는다", () => {
    const root = makeRepo()
    rmSync(join(root, "doc.md"))
    assert.equal(diff(root).stdout, "통과: HEAD 이후 바뀐 .md 가 없다\n")
  })
  test("이름만 바꾼 파일의 기존 줄은 참고로 둔다", () => {
    const root = makeRepo()
    git(root, "mv", "doc.md", "renamed.md")
    const done = diff(root)
    assert.equal(done.code, 0, done.stdout)
    assert.ok(sections(done.stdout)[1].includes("renamed.md:3"), done.stdout)
  })
})

describe("범위", () => {
  test("--base 는 커밋한 변경을 포함한다", () => {
    const root = makeRepo()
    git(root, "checkout", "-q", "-b", "work")
    write(join(root, "doc.md"), OLD + "\n결과를 스윕한다.\n")
    git(root, "commit", "-qam", "work")
    assert.equal(diff(root).code, 0)
    assert.equal(diff(root, "--base", "main").code, 1)
  })
  test("기준 브랜치에 나중에 들어온 남의 변경은 이번 변경에 섞이지 않는다", () => {
    const root = makeRepo()
    git(root, "checkout", "-q", "-b", "work")
    write(join(root, "other.md"), "문제 없는 문장이다.\n")
    git(root, "add", ".")
    git(root, "commit", "-qm", "work")
    git(root, "checkout", "-q", "main")
    write(join(root, "doc.md"), OLD.replace("장애를 트리아지한다.", "장애를 분류한다."))
    git(root, "commit", "-qam", "main moves")
    git(root, "checkout", "-q", "work")
    assert.equal(diff(root, "--base", "main").code, 0)
  })
  test("추적하지 않는 새 파일은 모든 줄이 이번 변경이다", () => {
    const root = makeRepo()
    write(join(root, "new.md"), "장애를 트리아지한다.\n")
    const done = diff(root)
    assert.equal(done.code, 1, done.stdout)
    assert.ok(sections(done.stdout)[0].includes("new.md:1"))
  })
  test("무시한 파일은 보지 않는다", () => {
    const root = makeRepo()
    write(join(root, ".gitignore"), "skip.md\n")
    write(join(root, "skip.md"), "장애를 트리아지한다.\n")
    assert.equal(diff(root).code, 0)
  })
  test("파일을 직접 주면 그 파일만 본다", () => {
    const root = makeRepo()
    write(join(root, "new.md"), "장애를 트리아지한다.\n")
    write(join(root, "doc.md"), OLD + "\n더한 문장이다.\n")
    const done = diff(root, "doc.md")
    assert.equal(done.code, 0, done.stdout)
    assert.ok(!done.stdout.includes("new.md"))
  })
  test("하위 폴더에서 돌리면 경로는 그 폴더 기준이다", () => {
    const root = makeRepo()
    mkdirSync(join(root, "docs"))
    write(join(root, "docs", "sub.md"), "문제 없다.\n")
    git(root, "add", ".")
    git(root, "commit", "-qm", "sub")
    write(join(root, "doc.md"), OLD + "\n결과를 스윕한다.\n")
    write(join(root, "docs", "sub.md"), "결과를 스파이크한다.\n")
    const done = run(DIFF, { cwd: join(root, "docs"), env: GIT_ENV })
    assert.equal(done.code, 1)
    assert.deepEqual(
      sections(done.stdout)[0]
        .split("\n")
        .filter((row) => row.includes("금지어"))
        .map((row) => row.split(":")[0]),
      ["../doc.md", "sub.md"],
    )
  })
})

describe("옵션과 오류", () => {
  test("--base 는 접두와 = 로도 준다", () => {
    const root = makeRepo()
    git(root, "checkout", "-q", "-b", "work")
    write(join(root, "doc.md"), OLD + "\n결과를 스윕한다.\n")
    git(root, "commit", "-qam", "work")
    for (const args of [["--bas", "main"], ["--b", "main"], ["--base=main"]]) assert.equal(diff(root, ...args).code, 1, args.join(" "))
  })
  test("거듭 준 --base 는 마지막 값이다", () => {
    const root = makeRepo()
    git(root, "checkout", "-q", "-b", "work")
    write(join(root, "doc.md"), OLD + "\n결과를 스윕한다.\n")
    git(root, "commit", "-qam", "work")
    assert.equal(diff(root, "--base", "no-such-ref", "--base", "main").code, 1)
    assert.equal(diff(root, "--base", "main", "--base", "HEAD").code, 0)
  })
  test("옵션 뒤나 앞에 파일을 둘 수 있고 -- 뒤는 파일이다", () => {
    const root = makeRepo()
    write(join(root, "doc.md"), OLD + "\n결과를 스윕한다.\n")
    for (const args of [
      ["doc.md", "--base", "HEAD"],
      ["--base", "HEAD", "doc.md"],
      ["--", "doc.md"],
    ])
      assert.equal(diff(root, ...args).code, 1, args.join(" "))
  })
  test("모르는 기준은 2 다", () => {
    const done = diff(makeRepo(), "--base", "no-such-ref")
    assert.equal(done.code, 2)
    assert.ok(done.stderr.includes("check-diff: 기준을 찾지 못했다: no-such-ref"), done.stderr)
  })
  test("git 저장소 밖은 2 다", () => {
    const done = run(DIFF, { cwd: tempDir(), env: cleanEnv({ GIT_CEILING_DIRECTORIES: tempDir() }) })
    assert.equal(done.code, 2)
    assert.ok(done.stderr.includes("check-diff: git 저장소 안에서 돌린다"), done.stderr)
  })
  test("없는 대상과 .md 가 아닌 대상은 2 다", () => {
    const root = makeRepo()
    write(join(root, "a.txt"), "문장이다.\n")
    assert.ok(diff(root, "none.md").stderr.includes("check-diff: 대상이 없다: none.md"))
    assert.equal(diff(root, "none.md").code, 2)
    const txt = diff(root, "a.txt")
    assert.equal(txt.code, 2)
    assert.ok(txt.stderr.includes("check-diff: 확장자가 .md 가 아니다: a.txt"), txt.stderr)
  })
  test("모르는 옵션과 값 없는 --base 는 사용법 오류 2 다", () => {
    const root = makeRepo()
    for (const args of [["--bogus"], ["-x"], ["--base"]]) {
      const done = diff(root, ...args)
      assert.equal(done.code, 2, args.join(" "))
      assert.ok(done.stderr.includes("usage:"), done.stderr)
    }
  })
  test("--help 는 사용법을 stdout 에 내고 0 이다", () => {
    for (const flag of ["-h", "--help", "--he"]) {
      const done = diff(makeRepo(), flag)
      assert.equal(done.code, 0, flag)
      assert.ok(done.stdout.includes("usage:") && done.stdout.includes("--base"), done.stdout)
    }
  })
  test("바뀐 문서 목록을 git 에서 읽지 못하면 통과로 끝내지 않고 2 다", () => {
    const root = makeRepo()
    write(join(root, "doc.md"), OLD + "\n결과를 스윕한다.\n")
    // 인덱스가 깨지면 기준 커밋은 찾아도 파일 목록 조회만 실패한다
    for (const broken of ["diff", "ls-files"]) {
      const git: Command = (args, call) => (args[0] === broken ? { status: 128, stderr: "fatal: index file corrupt\n" } : memory.command(args, call))
      const done = runCommand(DIFF, { cwd: root, env: GIT_ENV, commands: { git } })
      assert.equal(done.code, 2, `${broken}: ${done.stdout}`)
      assert.equal(done.stdout, "")
      assert.ok(done.stderr.includes("check-diff: 바뀐 문서 목록을 읽지 못했다"), done.stderr)
    }
  })
  test("이름에 「:숫자 」 꼴이 들었거나 - 로 시작하는 파일의 발견도 그 파일의 것으로 읽는다", () => {
    for (const name of ["회의 10:30 정리.md", "-draft.md"]) {
      const root = makeRepo()
      write(join(root, name), "문제 없는 문장이다.\n\n결과를 스윕한다.\n")
      const done = diff(root)
      assert.equal(done.code, 1, done.stdout + done.stderr)
      assert.ok(sections(done.stdout)[0].includes(`\n${name}:3: 금지어`), done.stdout)
      const given = diff(root, `./${name}`)
      assert.equal(given.code, 1, given.stdout + given.stderr)
      assert.ok(sections(given.stdout)[0].includes(`\n./${name}:3: 금지어`), given.stdout)
    }
  })
  test("검사기가 2 로 끝나면 그 stderr 를 내고 2 다", () => {
    const root = makeRepo()
    write(join(root, "doc.md"), OLD + "\n더한 문장이다.\n")
    const done = run(DIFF, { cwd: root, env: cleanEnv({ ...GIT_ENV, KOREAN_STYLE_RULES: join(tempDir(), "없다.md") }) })
    assert.equal(done.code, 2)
    assert.ok(done.stderr.includes("매핑 표를 찾지 못했다"), done.stderr)
    assert.equal(done.stdout, "")
  })
})

describe("--staged", () => {
  test("스테이징한 TILDE 는 실패로 막고 작업 트리의 수정으로 통과하지 않는다", () => {
    const root = initRepo(tempDir())
    write(join(root, "doc.md"), "범위 1~2 와 3~4 다.\n")
    git(root, "add", ".")
    write(join(root, "doc.md"), "범위 1-2 와 3-4 다.\n")
    const done = run(DIFF, { cwd: root, env: GIT_ENV, args: ["--staged"] })
    assert.equal(done.code, 1, done.stdout + done.stderr)
    assert.ok(done.stdout.includes("실패 [TILDE]"))
  })

  const staged = (root: string, opts: { cwd?: string; env?: NodeJS.ProcessEnv; args?: string[] } = {}) =>
    run(DIFF, { cwd: opts.cwd ?? root, env: opts.env ?? GIT_ENV, args: ["--staged", ...(opts.args ?? [])] })
  const stage = (root: string, name: string, text: string) => {
    write(join(root, name), text)
    git(root, "add", "--", name)
  }

  test("더한 줄의 금지어는 1 이고 발견 줄에 권장 표현을, stderr 에 오탐일 때 할 일을 낸다. 기존 줄의 발견은 내지 않는다", () => {
    const root = makeRepo()
    stage(root, "doc.md", OLD + "\n결과를 스윕한다.\n")
    const done = staged(root)
    assert.equal(done.code, 1, done.stdout + done.stderr)
    const rows = done.stdout.trimEnd().split("\n")
    assert.equal(rows.length, 1, done.stdout)
    assert.ok(rows[0].startsWith('doc.md:7: 금지어 "스윕"') && rows[0].endsWith("— 권장: 전수 검사, 한 번에 검사, 훑기"), rows[0])
    assert.match(done.stderr, /백틱으로 감싼다.*korean-check-allow\.txt/)
    assert.ok(!done.stdout.includes("트리아지"))
  })
  test("금지어가 여러 낱말이면 발견 줄마다 그 낱말의 권장 표현을 붙이고 안내는 한 번만 낸다", () => {
    const root = makeRepo()
    stage(root, "doc.md", OLD + "\n결과를 스윕한다.\n\n결과를 트리아지한다.\n")
    const done = staged(root)
    const rows = done.stdout.trimEnd().split("\n")
    assert.match(rows[0], /금지어 "스윕".*— 권장: 전수 검사/)
    assert.match(rows[1], /금지어 "트리아지".*— 권장: 분류/)
    assert.equal(done.stderr.trimEnd().split("\n").length, 1, done.stderr)
  })
  test("더한 줄에 경고만 있으면 0 이고 경고 줄만 낸다", () => {
    const root = makeRepo()
    stage(root, "doc.md", OLD + "\n배포 + 검증을 쓴다.\n")
    const done = staged(root)
    assert.equal(done.code, 0, done.stdout + done.stderr)
    assert.ok(done.stdout.includes("doc.md:7: 경고: 인라인 + 연결"), done.stdout)
    assert.equal(done.stderr, "")
  })
  test("발견이 없거나 스테이징한 .md 가 없으면 아무것도 내지 않는다", () => {
    const root = makeRepo()
    assert.deepEqual(Object.values(staged(root)), [0, "", ""])
    stage(root, "doc.md", OLD + "\n새로 더한 문장이다.\n")
    stage(root, "a.txt", "결과를 스윕한다.\n")
    assert.deepEqual(Object.values(staged(root)), [0, "", ""])
  })
  test("제외 목록의 폴더 아래 문서는 가운뎃점이 있어도 보지 않고, 목록 밖 문서는 그대로 막는다", () => {
    const root = makeRepo()
    write(join(root, ".claude", "korean-check-exclude.txt"), "# 외부 사본\nvendor/pkg/\n")
    stage(root, "vendor/pkg/a.md", "가·나 를 쓴다.\n")
    assert.deepEqual(Object.values(staged(root)), [0, "", ""])
    stage(root, "vendor/pkg-extra/a.md", "가·나 를 쓴다.\n")
    const done = staged(root)
    assert.equal(done.code, 1, done.stdout + done.stderr)
    assert.match(done.stdout, /^vendor\/pkg-extra\/a\.md:1  실패 \[DOT\]/m)
    assert.ok(!done.stdout.includes("vendor/pkg/a.md"), done.stdout)
  })
  test("제외 목록이 없으면 모든 스테이징 문서를 보고, 잘못된 항목이 있으면 돌지 못함(2)으로 끝난다", () => {
    const root = makeRepo()
    stage(root, "vendor/pkg/a.md", "가·나 를 쓴다.\n")
    assert.equal(staged(root).code, 1)
    write(join(root, ".claude", "korean-check-exclude.txt"), "../vendor/\n")
    const done = staged(root)
    assert.equal(done.code, 2, done.stdout + done.stderr)
    assert.match(done.stderr, /저장소 기준 파일이나 디렉터리 경로를 쓴다/)
  })
  test("작업 트리가 아니라 스테이징된 내용을 본다", () => {
    const root = makeRepo()
    stage(root, "doc.md", OLD + "\n결과를 스윕한다.\n")
    write(join(root, "doc.md"), OLD + "\n결과를 검사한다.\n")
    assert.equal(staged(root).code, 1)
    const other = makeRepo()
    stage(other, "doc.md", OLD + "\n결과를 검사한다.\n")
    write(join(other, "doc.md"), OLD + "\n결과를 스윕한다.\n")
    assert.deepEqual(Object.values(staged(other)), [0, "", ""])
  })
  test("GIT_INDEX_FILE 이 가리키는 인덱스를 본다", () => {
    const root = makeRepo()
    const index = join(tempDir(), "index")
    const env = { ...GIT_ENV, GIT_INDEX_FILE: index }
    memory.repo(root).readHead(index)
    write(join(root, "doc.md"), OLD + "\n결과를 스윕한다.\n")
    memory.repo(root).add(["doc.md"], index)
    assert.deepEqual(Object.values(staged(root)), [0, "", ""])
    assert.equal(staged(root, { env }).code, 1)
  })
  test("HEAD 에 없는 새 파일 줄은 대상이고, 이름만 바꾼 파일은 막지 않는다", () => {
    const root = makeRepo()
    stage(root, "new.md", "결과를 트리아지한다.\n")
    const fresh = staged(root)
    assert.equal(fresh.code, 1, fresh.stdout)
    assert.ok(fresh.stdout.startsWith("new.md:1: 금지어"), fresh.stdout)

    const moved = makeRepo()
    mkdirSync(join(moved, "docs"))
    git(moved, "mv", "doc.md", "docs/moved.md")
    assert.deepEqual(Object.values(staged(moved)), [0, "", ""])
    write(join(moved, "docs", "moved.md"), OLD + "\n결과를 스윕한다.\n")
    git(moved, "add", ".")
    const done = staged(moved)
    assert.equal(done.code, 1, done.stdout)
    assert.ok(done.stdout.startsWith('docs/moved.md:7: 금지어 "스윕"'), done.stdout)
    assert.ok(!done.stdout.includes("트리아지"))
  })
  test("커밋이 없는 저장소의 첫 커밋도 본다", () => {
    const root = initRepo(tempDir())
    stage(root, "doc.md", "결과를 스윕한다.\n")
    assert.equal(staged(root).code, 1)
  })
  test("코드 블록 여부는 파일 전체로 판정한다", () => {
    const root = makeRepo()
    const text = OLD + "\n```\n첫 줄\n```\n"
    stage(root, "doc.md", text)
    git(root, "commit", "-qm", "fence")
    stage(root, "doc.md", text.replace("첫 줄", "첫 줄\n트리아지 예시"))
    assert.deepEqual(Object.values(staged(root)), [0, "", ""])
  })
  test("예외 파일은 평소처럼 대상 파일에서 가장 가까운 것을 읽는다. 하위 폴더의 것은 그 아래에만 듣는다", () => {
    const root = makeRepo()
    write(join(root, ".claude", "korean-check-allow.txt"), "스윕 작전\n")
    write(join(root, "sub", ".claude", "korean-check-allow.txt"), "트리아지 센터\n")
    stage(root, "top.md", "스윕 작전을 본다.\n")
    stage(root, "sub/in.md", "트리아지 센터를 본다.\n")
    stage(root, "sub/deep/in.md", "트리아지 센터를 본다.\n")
    assert.deepEqual(Object.values(staged(root)), [0, "", ""])
    stage(root, "top.md", "스윕 작전과 트리아지 센터를 본다.\n")
    const done = staged(root)
    assert.equal(done.code, 1, done.stdout)
    assert.ok(done.stdout.startsWith('top.md:1: 금지어 "트리아지"'), done.stdout)
  })
  test("하위 폴더에서 돌려도 경로는 저장소 루트 기준이다", () => {
    const root = makeRepo()
    stage(root, "docs/sub.md", "결과를 스윕한다.\n")
    const done = staged(root, { cwd: join(root, "docs") })
    assert.equal(done.code, 1)
    assert.ok(done.stdout.startsWith("docs/sub.md:1: 금지어"), done.stdout)
  })
  test("이름에 금지어라는 낱말이 든 파일의 경고는 실패가 아니다", () => {
    const root = makeRepo()
    stage(root, "금지어-목록.md", "배포 + 검증을 쓴다.\n")
    const done = staged(root)
    assert.equal(done.code, 0, done.stdout)
    assert.ok(done.stdout.includes("경고"), done.stdout)
  })
  test("DB 문맥 패턴은 1 이고 발견 줄에 고칠 말을 낸다", () => {
    const root = makeRepo()
    stage(root, "db.md", ["DB", "표를 만든다."].join(" ") + "\n")
    const done = staged(root)
    assert.equal(done.code, 1, done.stdout)
    assert.match(done.stdout, /DB 의 표는 테이블, 칸은 컬럼으로/)
  })
  test("이름에 glob 글자가 든 파일도 그 파일만 본다", () => {
    const root = makeRepo()
    stage(root, "a[1].md", "문제 없는 문장이다.\n")
    stage(root, "a1.md", "문제 없는 문장이다.\n")
    git(root, "commit", "-qm", "two")
    stage(root, "a[1].md", "문제 없는 문장이다.\n\n결과를 스윕한다.\n")
    const done = staged(root)
    assert.equal(done.code, 1, done.stdout)
    assert.ok(done.stdout.startsWith("a[1].md:3: 금지어"), done.stdout)
  })
  test("매핑 표를 가진 문서는 다른 경로의 사본이어도 검사하지 않는다", () => {
    const root = makeRepo()
    const table = ["# 규칙", "", "## 어색한 말 매핑 표", "", "| 금지 | 원어 | 권장 |", "| --- | --- | --- |", "| 가나다 | x | 라마 |", "", "## 다음 절", "", "결과를 스윕한다.", ""].join("\n")
    stage(root, "vendor/rules/korean-style.md", table)
    assert.deepEqual(Object.values(staged(root)), [0, "", ""])
    stage(root, "plain.md", "결과를 스윕한다.\n")
    assert.ok(staged(root).stdout.startsWith("plain.md:1: 금지어"))
  })
  test("심볼릭 링크는 보지 않고, 일반 파일로 바뀌면 모든 줄을 본다", () => {
    const root = makeRepo()
    symlinkSync("doc.md", join(root, "link.md"))
    git(root, "add", "link.md")
    assert.deepEqual(Object.values(staged(root)), [0, "", ""])
    git(root, "commit", "-qm", "link")
    rmSync(join(root, "link.md"))
    stage(root, "link.md", "결과를 스윕한다.\n")
    const done = staged(root)
    assert.equal(done.code, 1, done.stdout)
    assert.ok(done.stdout.startsWith("link.md:1: 금지어"), done.stdout)
  })
  test("이름에 「:숫자 」 꼴이 든 파일의 발견도 그 파일의 것으로 읽는다", () => {
    const root = makeRepo()
    stage(root, "a:1 b.md", "문제 없는 문장이다.\n\n결과를 스윕한다.\n")
    const done = staged(root)
    assert.equal(done.code, 1, done.stdout)
    assert.ok(done.stdout.startsWith("a:1 b.md:3: 금지어"), done.stdout)
  })
  test("필터와 인코딩 변환을 거치지 않고 git 에 저장된 내용을 본다", () => {
    const root = makeRepo()
    write(join(root, ".gitattributes"), "*.md filter=hide working-tree-encoding=UTF-16LE-BOM\n")
    memory.repo(root).stageBlob("enc.md", "결과를 스윕한다.\n")
    const done = staged(root)
    assert.equal(done.code, 1, done.stdout + done.stderr)
    assert.ok(done.stdout.startsWith('enc.md:1: 금지어 "스윕"'), done.stdout)
  })
  test("textconv 가 줄 수를 바꿔도 원문의 줄 번호로 더한 줄을 판정한다", () => {
    const root = makeRepo()
    write(join(root, ".gitattributes"), "*.md diff=markdown\n")
    memory.repo(root).textconv = true
    stage(root, "conv.md", "# 제목\n\n본문이다.\n")
    git(root, "commit", "-qm", "conv")
    stage(root, "conv.md", "# 제목\n\n결과를 스윕한다.\n")
    const done = staged(root)
    assert.equal(done.code, 1, done.stdout + done.stderr)
    assert.ok(done.stdout.startsWith('conv.md:3: 금지어 "스윕"'), done.stdout)
  })
  test("이름이 - 로 시작하는 파일도 옵션이 아니라 경로로 검사한다", () => {
    const root = makeRepo()
    stage(root, "-draft.md", "# 제목\n\n결과를 스윕한다.\n")
    stage(root, "plain.md", "다시 스윕한다.\n")
    const done = staged(root)
    assert.equal(done.code, 1, done.stdout + done.stderr)
    const rows = done.stdout.split("\n").filter((row) => row.includes(': 금지어 "'))
    assert.deepEqual(
      rows.map((row) => row.split(": 금지어")[0]),
      ["-draft.md:3", "plain.md:1"],
    )
  })
  test("검사기가 돌지 못하면 2 다", () => {
    const root = makeRepo()
    stage(root, "doc.md", OLD + "\n결과를 스윕한다.\n")
    const done = staged(root, { env: { ...GIT_ENV, KOREAN_STYLE_RULES: join(tempDir(), "none.md") } })
    assert.equal(done.code, 2, done.stdout + done.stderr)
    assert.equal(done.stdout, "")
  })
  test("UTF-8 이 아니던 문서를 UTF-8 로 바꾼 커밋은 막지 않고, 새 금지어는 막는다", () => {
    const root = makeRepo()
    writeFileSync(join(root, "old.md"), Buffer.from([0xb9, 0xae, 0xbc, 0xad, 0x0a])) // EUC-KR 로 쓴 "문서"
    git(root, "add", "--", "old.md")
    git(root, "commit", "-qm", "euc-kr")
    stage(root, "old.md", "문서\n")
    const clean = staged(root)
    assert.deepEqual([clean.code, clean.stdout, clean.stderr], [0, "", ""])
    stage(root, "old.md", "문서를 스윕한다\n")
    const banned = staged(root)
    assert.equal(banned.code, 1, banned.stdout + banned.stderr)
    assert.ok(banned.stdout.startsWith("old.md:1: 금지어"), banned.stdout)
  })
  test("임시 폴더를 남기지 않는다", () => {
    const root = makeRepo()
    const tmp = tempDir()
    stage(root, "doc.md", OLD + "\n결과를 스윕한다.\n")
    assert.equal(staged(root, { env: { ...GIT_ENV, TMPDIR: tmp } }).code, 1)
    assert.deepEqual(readdirSync(tmp), [])
  })
  test("다른 파일의 줄을 그대로 복사한 새 파일은 통과하고, 옆에 새로 쓴 줄은 실패한다", () => {
    const root = makeRepo()
    const source = "기존 문장이다.\n「그대로 둔 인용」을 옮긴다.\n"
    write(join(root, "source.md"), source)
    git(root, "add", "--", "source.md")
    git(root, "commit", "-qm", "source")

    stage(root, "copy.md", source)
    const copied = staged(root)
    assert.equal(copied.code, 0, copied.stdout + copied.stderr)
    const [quiet, noted = ""] = copied.stdout.split("## 옮기거나 복사한 줄")
    assert.equal(quiet.trim(), "")
    assert.match(noted, /copy\.md:2  실패 \[QUOTE\]/)
    assert.equal(copied.stderr, "")

    stage(root, "mix.md", source + "결과를 스윕한다.\n")
    const mixed = staged(root)
    assert.equal(mixed.code, 1, mixed.stdout + mixed.stderr)
    const [fresh, moved = ""] = mixed.stdout.split("## 옮기거나 복사한 줄")
    assert.match(fresh, /mix\.md:3: 금지어 "스윕"/)
    assert.ok(!fresh.includes("QUOTE"), fresh)
    assert.match(moved, /mix\.md:2  실패 \[QUOTE\]/)
    assert.match(fresh, /금지어 "스윕".*— 권장: /)
    assert.ok(!moved.includes("권장:"), moved)
  })
  test("앞뒤 공백이 다르면 같은 줄이 아니고, .md 가 아닌 파일이나 아직 커밋되지 않은 줄도 기준이 아니다", () => {
    const root = makeRepo()
    stage(root, "pad.md", "  장애를 트리아지한다.\n")
    const padded = staged(root)
    assert.equal(padded.code, 1, padded.stdout)
    assert.ok(!padded.stdout.includes("옮기거나 복사한 줄"), padded.stdout)

    const text = makeRepo()
    write(join(text, "note.txt"), "결과를 스윕한다.\n")
    git(text, "add", "--", "note.txt")
    git(text, "commit", "-qm", "txt")
    stage(text, "from-txt.md", "결과를 스윕한다.\n")
    assert.equal(staged(text).code, 1)

    const both = makeRepo()
    stage(both, "a.md", "결과를 스윕한다.\n")
    stage(both, "b.md", "결과를 스윕한다.\n")
    const done = staged(both)
    assert.equal(done.code, 1, done.stdout)
    assert.equal(done.stdout.split("\n").filter((row) => row.includes('금지어 "스윕"')).length, 2)
  })
  test("기존 파일에 덧붙인 줄도 다른 파일에 있던 줄이면 판정에서 뺀다", () => {
    const root = makeRepo()
    stage(root, "other.md", "문제 없는 문장이다.\n")
    git(root, "commit", "-qm", "other")
    stage(root, "other.md", "문제 없는 문장이다.\n장애를 트리아지한다.\n결과를 스윕한다.\n")
    const done = staged(root)
    assert.equal(done.code, 1, done.stdout + done.stderr)
    const [fresh, moved = ""] = done.stdout.split("## 옮기거나 복사한 줄")
    assert.match(fresh, /other\.md:3: 금지어 "스윕"/)
    assert.ok(!fresh.includes("트리아지"), fresh)
    assert.match(moved, /other\.md:2: 금지어 "트리아지"/)
  })
  test("상태 칸만 바꾼 색인 행의 옛 낫표는 커밋을 막지 않고 바꾸기 전 발견으로 알린다", () => {
    const root = makeRepo()
    const before = "# 색인\n\n| 번호 | 제목 | 상태 |\n| --- | --- | --- |\n| ADR-118 | 「옛 제목」 | 채택 |\n"
    stage(root, "INDEX.md", before)
    git(root, "commit", "-qm", "index")
    stage(root, "INDEX.md", before.replace("채택", "일부 대체"))
    const done = staged(root)
    assert.equal(done.code, 0, done.stdout + done.stderr)
    const [fresh, noted = ""] = done.stdout.split("## 바꾸기 전 줄에 있던 발견")
    assert.equal(fresh.trim(), "")
    assert.match(noted, /INDEX\.md:5  실패 \[QUOTE\]/)
    assert.match(noted, /INDEX\.md:5  제안 \[QUOTE\]/)
    assert.equal(done.stderr, "")
  })
  test("문장에 금지어를 넣으면 금지어만 실패하고 그 줄의 옛 낫표는 바꾸기 전 발견이다", () => {
    const root = makeRepo()
    stage(root, "note.md", "「옛 제목」을 남긴다.\n")
    git(root, "commit", "-qm", "note")
    stage(root, "note.md", "「옛 제목」을 스윕한다.\n")
    const done = staged(root)
    assert.equal(done.code, 1, done.stdout + done.stderr)
    const [fresh, noted = ""] = done.stdout.split("## 바꾸기 전 줄에 있던 발견")
    assert.match(fresh, /note\.md:1: 금지어 "스윕"/)
    assert.ok(!fresh.includes("QUOTE"), fresh)
    assert.match(noted, /note\.md:1  실패 \[QUOTE\]/)
    assert.match(fresh, /금지어 "스윕".*— 권장: /)
    assert.ok(!noted.includes("권장:"), noted)
  })
  test("새로 더한 색인 행의 낫표는 커밋을 막는다", () => {
    const root = makeRepo()
    stage(root, "INDEX.md", "| ADR-118 | 「옛 제목」 | 채택 |\n")
    git(root, "commit", "-qm", "index")
    stage(root, "INDEX.md", "| ADR-118 | 「옛 제목」 | 채택 |\n| ADR-119 | 「새 제목」 | 채택 |\n")
    const done = staged(root)
    assert.equal(done.code, 1, done.stdout + done.stderr)
    assert.match(done.stdout, /INDEX\.md:2  실패 \[QUOTE\]/)
    assert.ok(!done.stdout.includes("INDEX.md:1"), done.stdout)
    assert.ok(!done.stdout.includes("바꾸기 전 줄에 있던 발견"), done.stdout)
  })
  test("뺀 줄과 더한 줄의 수가 다르면 옛 낫표도 이번 변경으로 본다", () => {
    const root = makeRepo()
    stage(root, "INDEX.md", "| ADR-118 | 「옛 제목」 | 채택 |\n")
    git(root, "commit", "-qm", "index")
    stage(root, "INDEX.md", "| ADR-118 | 「옛 제목」 | 일부 대체 |\n| ADR-119 | 「새 제목」 | 채택 |\n")
    const done = staged(root)
    assert.equal(done.code, 1, done.stdout + done.stderr)
    assert.match(done.stdout, /INDEX\.md:1  실패 \[QUOTE\]/)
    assert.match(done.stdout, /INDEX\.md:2  실패 \[QUOTE\]/)
    assert.ok(!done.stdout.includes("바꾸기 전 줄에 있던 발견"), done.stdout)
  })
  test("이름을 바꾼 뒤 상태 칸만 바꾼 행의 옛 낫표는 커밋을 막지 않는다", () => {
    const root = makeRepo()
    const kept = Array.from({ length: 20 }, (_, i) => `그대로 두는 문장 ${i}이다.`).join("\n")
    stage(root, "old.md", `${kept}\n| ADR-118 | 「옛 제목」 | 채택 |\n`)
    git(root, "commit", "-qm", "index")
    mkdirSync(join(root, "docs"))
    git(root, "mv", "old.md", "docs/INDEX.md")
    stage(root, "docs/INDEX.md", `${kept}\n| ADR-118 | 「옛 제목」 | 일부 대체 |\n`)
    const done = staged(root)
    assert.equal(done.code, 0, done.stdout + done.stderr)
    assert.match(done.stdout, /docs\/INDEX\.md:21  실패 \[QUOTE\]/)
    assert.match(done.stdout, /바꾸기 전 줄에 있던 발견/)
  })
  test("--base 는 상태 칸만 바뀐 행의 옛 낫표도 이번 변경으로 본다", () => {
    const root = makeRepo()
    stage(root, "INDEX.md", "| ADR-118 | 「옛 제목」 | 채택 |\n")
    git(root, "commit", "-qm", "index")
    write(join(root, "INDEX.md"), "| ADR-118 | 「옛 제목」 | 일부 대체 |\n")
    const done = diff(root, "--base", "HEAD", "--", "INDEX.md")
    assert.equal(done.code, 1, done.stdout + done.stderr)
    assert.match(done.stdout, /## 이번 변경[\s\S]*INDEX\.md:1  실패 \[QUOTE\]/)
    assert.ok(!done.stdout.includes("바꾸기 전 줄에 있던 발견"), done.stdout)
  })
  test("--base 는 다른 파일에 같은 줄이 있어도 이번 변경으로 본다", () => {
    const root = makeRepo()
    write(join(root, "copy.md"), "장애를 트리아지한다.\n")
    const done = diff(root, "--base", "HEAD", "--", "copy.md")
    assert.equal(done.code, 1, done.stdout + done.stderr)
    assert.match(done.stdout, /## 이번 변경[\s\S]*copy\.md:1: 금지어 "트리아지"/)
    assert.ok(!done.stdout.includes("옮기거나 복사한 줄"), done.stdout)
  })
  test("--base 나 파일과 함께 주면 사용법 오류 2 이고, 저장소 밖도 2 다", () => {
    const root = makeRepo()
    for (const args of [["--base", "main"], ["doc.md"]]) {
      const done = staged(root, { args })
      assert.equal(done.code, 2, args.join(" "))
      assert.ok(done.stderr.includes("argument --staged: not allowed with --base or files"), done.stderr)
    }
    const outside = run(DIFF, { cwd: tempDir(), env: cleanEnv({ GIT_CEILING_DIRECTORIES: tempDir() }), args: ["--staged"] })
    assert.equal(outside.code, 2)
  })
})

describe("--staged 머지 커밋", () => {
  const staged = (root: string) => diff(root, "--staged")
  const commitOn = (root: string, branch: string, files: Record<string, string>) => {
    git(root, "checkout", "-q", branch)
    for (const [name, text] of Object.entries(files)) write(join(root, name), text)
    git(root, "add", ".")
    git(root, "commit", "-qm", branch)
  }
  // work 에서 갈라진 뒤 양쪽이 커밋했고, work 에 main 을 합치는 중이다. files 는 합친 결과다
  function merging(ours: Record<string, string>, theirs: Record<string, string>, files: Record<string, string>) {
    const root = makeRepo()
    git(root, "checkout", "-q", "-b", "work")
    commitOn(root, "main", theirs)
    commitOn(root, "work", ours)
    for (const [name, text] of Object.entries(files)) write(join(root, name), text)
    git(root, "add", ".")
    memory.repo(root).merging("main")
    return root
  }

  test("base 에서 온 줄은 막지 않고 알리지도 않는다", () => {
    const theirs = { "doc.md": OLD + "\n결과를 스윕한다.\n", "new.md": "다시 스윕한다.\n" }
    const root = merging({ "doc.md": "# 우리 문서\n" + OLD }, theirs, { ...theirs, "doc.md": "# 우리 문서\n" + theirs["doc.md"] })
    assert.deepEqual(Object.values(staged(root)), [0, "", ""])
  })
  test("충돌을 풀며 새로 쓴 줄은 막고, 어느 부모에든 있는 줄은 막지 않는다", () => {
    const root = merging({ "doc.md": OLD + "\n우리 스파이크다.\n" }, { "doc.md": OLD + "\n결과를 스윕한다.\n" }, { "doc.md": OLD + "\n우리 스파이크다.\n결과를 스윕한다.\n합치며 다시 스윕한다.\n" })
    const done = staged(root)
    assert.equal(done.code, 1, done.stdout + done.stderr)
    assert.deepEqual(
      done.stdout
        .trimEnd()
        .split("\n")
        .map((row) => row.split(": ")[0]),
      ["doc.md:9"],
    )
  })
  test("합치는 쪽 줄을 고쳤으면 그 줄에 이미 있던 발견은 바꾸기 전 발견이고 새 금지어만 막는다", () => {
    const root = merging({ "ours.md": "우리 문장이다.\n" }, { "doc.md": OLD + "\n「옛 제목」 을 남긴다.\n" }, { "doc.md": OLD + "\n「옛 제목」 을 스윕한다.\n" })
    const done = staged(root)
    assert.equal(done.code, 1, done.stdout + done.stderr)
    const [fresh, noted = ""] = done.stdout.split("## 바꾸기 전 줄에 있던 발견")
    assert.match(fresh, /doc\.md:7: 금지어 "스윕"/)
    assert.ok(!fresh.includes("QUOTE"), fresh)
    assert.match(noted, /doc\.md:7  실패 \[QUOTE\]/)
  })
  test("부모가 셋이면 모든 부모에 없는 줄만 막는다", () => {
    const root = makeRepo()
    git(root, "checkout", "-q", "-b", "work")
    git(root, "checkout", "-q", "-b", "side")
    commitOn(root, "main", { "a.md": "결과를 스윕한다.\n" })
    commitOn(root, "side", { "b.md": "새 스파이크다.\n" })
    commitOn(root, "work", { "c.md": "우리 문장이다.\n" })
    write(join(root, "a.md"), "결과를 스윕한다.\n")
    write(join(root, "b.md"), "새 스파이크다.\n")
    git(root, "add", ".")
    memory.repo(root).merging("main", "side")
    assert.deepEqual(Object.values(staged(root)), [0, "", ""])
    write(join(root, "b.md"), "새 스파이크다.\n합치며 스윕한다.\n")
    git(root, "add", ".")
    const done = staged(root)
    assert.equal(done.code, 1, done.stdout + done.stderr)
    assert.ok(done.stdout.startsWith("b.md:2: 금지어"), done.stdout)
  })
  test("합치는 커밋을 읽지 못하면 통과로 끝내지 않고 2 다", () => {
    for (const text of ["", "커밋이 아니다\n", `${"f".repeat(40)}\n`]) {
      const root = makeRepo()
      write(join(root, "doc.md"), OLD + "\n문제 없는 문장이다.\n")
      git(root, "add", ".")
      memory.repo(root).writeMergeHead(text)
      const done = staged(root)
      assert.equal(done.code, 2, JSON.stringify(text) + done.stdout)
      assert.match(done.stderr, /check-diff: 머지하는 커밋을 읽지 못했다/)
    }
    const root = makeRepo()
    write(join(root, "doc.md"), OLD + "\n문제 없는 문장이다.\n")
    git(root, "add", ".")
    const broken: Command = (args, call) => (args.includes("--git-path") ? { status: 128 } : memory.command(args, call))
    assert.equal(runCommand(DIFF, { cwd: root, env: GIT_ENV, args: ["--staged"], commands: { git: broken } }).code, 2)
  })
})

describe("BOM 이 있는 문서의 --staged", () => {
  const BOM = "\ufeff"
  test("BOM 만 붙은 기존 줄은 새 글로 보지 않고, 더한 줄은 같은 줄 번호로 막는다", () => {
    const root = initRepo(tempDir())
    const text = "장애를 트리아지한다.\n둘째 줄이다.\n"
    write(join(root, "doc.md"), text)
    git(root, "add", ".")
    git(root, "commit", "-qm", "init")
    write(join(root, "doc.md"), BOM + text)
    git(root, "add", ".")
    assert.equal(diff(root, "--staged").code, 0)
    write(join(root, "new.md"), `${BOM}---\nname: 스윕\n---\n결과를 스윕한다.\n`)
    git(root, "add", ".")
    const done = diff(root, "--staged")
    assert.equal(done.code, 1, done.stdout + done.stderr)
    assert.deepEqual(
      done.stdout
        .split("\n")
        .filter((row) => row.startsWith("new.md"))
        .map((row) => row.split(" (")[0]),
      ['new.md:4: 금지어 "스윕"'],
    )
  })
})

describe("확장자를 바꿔 옮긴 문서", () => {
  const body = OLD + "\n셋째 단락이다.\n\n넷째 단락이다.\n"

  function moved(text?: string) {
    const root = initRepo(tempDir())
    write(join(root, "prompt.txt"), body)
    git(root, "add", ".")
    git(root, "commit", "-qm", "init")
    git(root, "mv", "prompt.txt", "prompt.md")
    if (text !== undefined) {
      write(join(root, "prompt.md"), text)
      git(root, "add", "prompt.md")
    }
    return root
  }

  test("--staged: 내용 그대로 .txt 를 .md 로 옮기면 기존 금지어로 막지 않는다", () => {
    const done = diff(moved(), "--staged")
    assert.equal(done.code, 0, done.stdout + done.stderr)
    assert.equal(done.stdout, "")
  })

  test("--staged: 옮기면서 더한 금지어 줄만 실패한다", () => {
    const done = diff(moved(body + "\n새 스파이크다.\n"), "--staged")
    assert.equal(done.code, 1, done.stdout + done.stderr)
    assert.ok(done.stdout.includes("prompt.md:11"), done.stdout)
    assert.ok(!done.stdout.includes("prompt.md:3"), done.stdout)
  })

  test("--staged: 옮기면서 순서만 바꾼 원본 줄은 새 글로 보지 않는다", () => {
    const done = diff(moved(body.replace("장애를 트리아지한다.\n\n", "") + "\n장애를 트리아지한다.\n"), "--staged")
    assert.equal(done.code, 0, done.stdout + done.stderr)
  })

  test("--staged: 원본 없이 새로 만든 .md 는 모든 줄을 검사한다", () => {
    const root = makeRepo()
    write(join(root, "new.md"), "새 스파이크다.\n")
    git(root, "add", "new.md")
    const done = diff(root, "--staged")
    assert.equal(done.code, 1, done.stdout + done.stderr)
    assert.ok(done.stdout.includes("new.md:1"), done.stdout)
  })

  for (const args of [[], ["prompt.md"]]) {
    test(`--base: 옮긴 문서의 기존 줄은 참고로 두고 더한 줄만 실패한다 (${args.length ? "파일 지정" : "자동 탐색"})`, () => {
      const clean = diff(moved(), ...args)
      assert.equal(clean.code, 0, clean.stdout + clean.stderr)
      const done = diff(moved(body + "\n새 스파이크다.\n"), ...args)
      const [fresh, old] = sections(done.stdout)
      assert.equal(done.code, 1, done.stdout + done.stderr)
      assert.ok(fresh.includes("prompt.md:11") && !fresh.includes("prompt.md:3"), done.stdout)
      assert.ok(old.includes("prompt.md:3"), done.stdout)
    })
  }

  test("편집 훅: 옮긴 문서의 기존 금지어는 건수만 알린다", () => {
    const root = moved(body + "\n새 스파이크다.\n")
    const done = run(STYLE, { cwd: root, env: GIT_ENV, args: ["--hook"], input: JSON.stringify({ tool_input: { file_path: join(root, "prompt.md") } }) })
    assert.ok(done.stdout.includes("기존 줄 발견 1건"), done.stdout)
  })
})

describe("checkerCode", () => {
  const row = 'doc.md:1: 금지어 "가나" (열 1, 걸린 글자 "가나") — 설명'
  test("0 과 금지어 발견 줄이 있는 1 은 그대로다", () => {
    assert.equal(checkerCode({ status: 0, signal: null }, []), 0)
    assert.equal(checkerCode({ status: 1, signal: null }, [row]), 1)
  })
  test("발견 줄 없이 1 로 죽은 검사기는 돌지 못한 것이다", () => {
    assert.equal(checkerCode({ status: 1, signal: null }, []), 2)
    assert.equal(checkerCode({ status: 1, signal: null }, ["doc.md:1  경고 [DASH] 설명"]), 2)
  })
  test("금지어를 낸 뒤 잡지 않은 예외로 죽어도 돌지 못한 것이다", () => {
    assert.equal(checkerCode({ status: 1, signal: null, stderr: "Error: boom\n    at x (a.ts:1:1)\n\nNode.js v24.1.0\n" }, [row]), 2)
    assert.equal(checkerCode({ status: 1, signal: null, stderr: "korean-style-check: 너무 짧아 읽지 않는다\n" }, [row]), 1)
  })
  test("띄우지 못했거나 신호로 끝났거나 다른 코드면 돌지 못한 것이다", () => {
    assert.equal(checkerCode({ status: null, signal: null, error: new Error("E2BIG") }, []), 2)
    assert.equal(checkerCode({ status: null, signal: "SIGKILL" }, []), 2)
    assert.equal(checkerCode({ status: 2, signal: null }, []), 2)
    assert.equal(checkerCode({ status: 13, signal: null }, []), 2)
  })
})

describe("check --diff, --staged", () => {
  // check.ts 가 기준과 파일 인자를 check-diff 로 넘기고 그 종료 코드와 출력을 그대로 내는지 본다
  const check = (args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) => run(CHECK, { ...opts, args })
  const diff = (root: string, ...args: string[]) => check(["--diff", ...args], { cwd: root, env: GIT_ENV })

  test("기본 기준은 HEAD 다. 기존 줄의 발견은 실패가 아니다", () => {
    const root = makeRepo()
    write(join(root, "doc.md"), OLD + "\n새로 더한 문장이다.\n")
    const done = diff(root)
    assert.equal(done.code, 0, done.stdout)
    assert.ok(done.stdout.startsWith("## 이번 변경 (HEAD 이후 더한 줄)\n"))
  })
  test("더한 줄의 금지어는 1 이다", () => {
    const root = makeRepo()
    write(join(root, "doc.md"), OLD + "\n결과를 스윕한다.\n")
    assert.equal(diff(root).code, 1)
  })
  test("첫 인자는 기준이고 -- 뒤나 기준 바로 뒤가 파일이다", () => {
    const root = makeRepo()
    git(root, "checkout", "-q", "-b", "work")
    write(join(root, "doc.md"), OLD + "\n결과를 스윕한다.\n")
    write(join(root, "other.md"), "결과를 스파이크한다.\n")
    git(root, "add", ".")
    git(root, "commit", "-qm", "work")
    assert.equal(diff(root, "main").code, 1)
    const only = diff(root, "main", "--", "doc.md")
    assert.ok(only.stdout.includes("(main 이후 더한 줄)") && only.stdout.includes("doc.md:7") && !only.stdout.includes("other.md"), only.stdout)
    const plain = diff(root, "main", "other.md")
    assert.ok(plain.stdout.includes("other.md:1") && !plain.stdout.includes("doc.md:7"), plain.stdout)
    const headOnly = diff(root, "--", "doc.md")
    assert.ok(headOnly.stdout.includes("(HEAD 이후 더한 줄)"), headOnly.stdout)
  })
  test("모르는 기준과 저장소 밖은 2 다", () => {
    assert.equal(diff(makeRepo(), "no-such-ref").code, 2)
    const outside = check(["--diff"], { cwd: tempDir(), env: cleanEnv({ GIT_CEILING_DIRECTORIES: tempDir() }) })
    assert.equal(outside.code, 2)
  })
  test("--staged 는 스테이징한 내용의 더한 줄을 보고 check-diff 의 종료 코드와 출력을 그대로 낸다", () => {
    const root = makeRepo()
    assert.deepEqual(Object.values(check(["--staged"], { cwd: root, env: GIT_ENV })), [0, "", ""])
    write(join(root, "doc.md"), OLD + "\n결과를 스윕한다.\n")
    git(root, "add", ".")
    const done = check(["--staged"], { cwd: root, env: GIT_ENV })
    assert.equal(done.code, 1, done.stdout + done.stderr)
    assert.ok(done.stdout.startsWith('doc.md:7: 금지어 "스윕"') && done.stdout.includes("— 권장: "), done.stdout)
    assert.equal(check(["--staged", "--base", "main"], { cwd: root, env: GIT_ENV }).code, 2)
  })
})

describe("편집 훅의 바꾼 줄 범위", () => {
  // korean-style-check --hook 이 저장소 안 파일은 git diff HEAD 로 더하거나 바꾼 줄만 발견으로 알리는지 본다
  const style = (args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string } = {}) => run(STYLE, { ...opts, args })
  const hook = (payload: unknown, env?: NodeJS.ProcessEnv) => style(["--hook"], { input: typeof payload === "string" ? payload : JSON.stringify(payload), env })
  const rowsOf = (stdout: string) => (JSON.parse(stdout).hookSpecificOutput.additionalContext as string).split("\n").slice(1)
  const QUOTE_ROW = '실패 [QUOTE] 낫표: 따옴표("")나 백틱으로 바꾸거나 강조 없이 쓴다'
  const DOT_ROW = '실패 [DOT] 가운뎃점: 쉼표나 "와/과"로 잇거나 목록으로 나눈다'

  // 저장소 안 파일은 git diff HEAD 의 더하거나 바꾼 줄만 발견으로 알린다. 저장소 밖은 위를 그대로 따른다.
  const committed = (before: string, after: string) => {
    const root = initRepo(tempDir())
    const path = write(join(root, "doc.md"), before)
    git(root, "add", ".")
    git(root, "commit", "-q", "-m", "init")
    write(path, after)
    return path
  }
  test("더한 줄의 금지어는 알리고 커밋된 줄의 금지어는 건수만 알린다", () => {
    const before = "장애를 트리아지한다.\n깨끗한 문장이다.\n"
    const path = committed(before, `${before}결과를 스윕한다.\n`)
    const done = hook({ tool_input: { file_path: path } }, GIT_ENV)
    assert.equal(done.code, 0)
    const rows = rowsOf(done.stdout)
    assert.deepEqual(rows, [`${path}:3: 금지어 "스윕" (열 5, 걸린 글자 "스윕") — 권장: 전수 검사, 한 번에 검사, 훑기`, "기존 줄 발견 1건. 이번 변경이 아니라 고치지 않는다."])
    assert.ok(!done.stdout.includes("트리아지"))
  })
  test("이번 변경 줄이 깨끗하면 커밋된 금지어 문장은 없고 건수만 있다", () => {
    const path = committed("장애를 트리아지한다.\n결과를 스윕한다.\n깨끗한 문장이다.\n", "장애를 트리아지한다.\n결과를 스윕한다.\n깨끗한 문장이다. 끝.\n")
    const done = hook({ tool_input: { file_path: path } }, GIT_ENV)
    assert.equal(done.code, 0)
    const rows = rowsOf(done.stdout)
    assert.deepEqual(rows, ["기존 줄 발견 2건. 이번 변경이 아니라 고치지 않는다."])
    assert.ok(!done.stdout.includes("트리아지"))
    assert.ok(!done.stdout.includes("스윕"))
  })
  test("바꾼 줄의 금지어는 알리고 바꾸지 않은 줄은 건수로 남긴다", () => {
    const path = committed("장애를 트리아지한다.\n둘째 단락이다.\n", "장애를 트리아지한다.\n둘째 스파이크다.\n")
    const done = hook({ tool_input: { file_path: path } }, GIT_ENV)
    const rows = rowsOf(done.stdout)
    assert.ok(rows[0].startsWith(`${path}:2: 금지어 "스파이크"`), rows[0])
    assert.equal(rows[1], "기존 줄 발견 1건. 이번 변경이 아니라 고치지 않는다.")
    assert.ok(!done.stdout.includes("트리아지"))
  })
  test("이번 변경의 경고는 알리고 커밋된 금지어는 건수에 넣는다", () => {
    const path = committed("장애를 트리아지한다.\n", "장애를 트리아지한다.\n배포 + 검증을 한다.\n")
    const done = hook({ tool_input: { file_path: path } }, GIT_ENV)
    const rows = rowsOf(done.stdout)
    assert.match(rows[0], /:2: 경고: 인라인/)
    assert.equal(rows[1], "기존 줄 발견 1건. 이번 변경이 아니라 고치지 않는다.")
    assert.ok(!done.stdout.includes("트리아지"))
  })
  test("추적하지 않는 새 파일은 모든 줄의 금지어를 알린다", () => {
    const root = initRepo(tempDir())
    write(join(root, "keep.md"), "문제 없는 문장이다.\n")
    git(root, "add", ".")
    git(root, "commit", "-q", "-m", "init")
    const path = write(join(root, "new.md"), "장애를 트리아지한다.\n")
    const done = hook({ tool_input: { file_path: path } }, GIT_ENV)
    const rows = rowsOf(done.stdout)
    assert.equal(rows[0], `${path}:1: 금지어 "트리아지" (열 5, 걸린 글자 "트리아지") — 권장: 분류, 분류 작업`)
    assert.equal(rows.length, 1)
  })
  test("커밋이 없어 diff 를 구하지 못하면 파일 전체를 알린다", () => {
    const root = initRepo(tempDir())
    const path = write(join(root, "doc.md"), "장애를 트리아지한다.\n깨끗한 문장이다.\n")
    git(root, "add", ".")
    const done = hook({ tool_input: { file_path: path } }, GIT_ENV)
    const rows = rowsOf(done.stdout)
    assert.equal(rows[0], `${path}:1: 금지어 "트리아지" (열 5, 걸린 글자 "트리아지") — 권장: 분류, 분류 작업`)
    assert.ok(!rows.some((row) => row.startsWith("기존 줄 발견")))
  })
  test("상대 경로는 그 파일의 diff 로 보고 손대지 않은 줄은 건수만 알린다", () => {
    const root = initRepo(tempDir())
    const path = write(join(root, "nested", "doc.md"), "장애를 트리아지한다.\n깨끗한 문장이다.\n")
    git(root, "add", ".")
    git(root, "commit", "-q", "-m", "init")
    write(path, "장애를 트리아지한다.\n깨끗한 문장이다.\n결과를 스윕한다.\n")
    const relative = join("nested", "doc.md")
    const done = style(["--hook"], { input: JSON.stringify({ tool_input: { file_path: relative } }), env: GIT_ENV, cwd: root })
    assert.equal(done.code, 0)
    const rows = rowsOf(done.stdout)
    assert.deepEqual(rows, [`${relative}:3: 금지어 "스윕" (열 5, 걸린 글자 "스윕") — 권장: 전수 검사, 한 번에 검사, 훑기`, "기존 줄 발견 1건. 이번 변경이 아니라 고치지 않는다."])
    assert.ok(!done.stdout.includes("트리아지"))
  })
  test("바꾼 줄의 낫표와 가운뎃점은 제안과 함께 알리고 기존 줄의 낫표는 제안 없이 건수에 한 번만 센다", () => {
    const before = "기존 「낫표」 줄이다.\n깨끗한 줄이다.\n"
    const path = committed(before, `${before}새 「설정」 과 설계·구현이다.\n`)
    const done = hook({ tool_input: { file_path: path } }, GIT_ENV)
    assert.equal(done.code, 0)
    assert.deepEqual(rowsOf(done.stdout), [
      `${path}:3  ${QUOTE_ROW}`,
      `${path}:3  제안 [QUOTE] 고쳐 쓴 줄: 새 "설정" 과 설계·구현이다.`,
      `${path}:3  ${DOT_ROW}`,
      `${path}:3  제안 [DOT] 쉼표로 바꾼 예, "와/과" 나 목록이 맞으면 그쪽으로 고친다: 새 "설정" 과 설계, 구현이다.`,
      "기존 줄 발견 1건. 이번 변경이 아니라 고치지 않는다.",
    ])
    assert.ok(!done.stdout.includes("낫표」"))
  })
  test("코드 블록에 더한 금지어는 알리지 않고 커밋된 줄은 건수만 남긴다", () => {
    const before = "장애를 트리아지한다.\n"
    const path = committed(before, `${before}\`\`\`\n트리아지 예시\n\`\`\`\n`)
    const done = hook({ tool_input: { file_path: path } }, GIT_ENV)
    const rows = rowsOf(done.stdout)
    assert.deepEqual(rows, ["기존 줄 발견 1건. 이번 변경이 아니라 고치지 않는다."])
    assert.ok(!done.stdout.includes("트리아지"))
  })
})

// 목록 해석은 scripts/exclude.ts 가 맡는다. 커밋 훅(check-diff.ts --staged)도 같은 함수를 쓴다.
function repositoryMarkdownFiles(root: string, tracked = git(root, "ls-files", "-z", "--", "*.md")): string[] {
  const exclusions = readExclusions(root)
  return tracked.split("\0").filter((name) => name && name.split("/").at(-1) !== "CHANGELOG.md" && !isExcluded(name, exclusions))
}

describe("저장소 제외 목록", () => {
  function makeRepo() {
    const root = initRepo(tempDir())
    for (const name of ["owned.md", "with space.md", "CHANGELOG.md", "plugins/team-plugin/skills/nhncloud-cli/references/rds-mysql.md", "plugins/team-plugin/skills/nhncloud-cli-extra/owned.md"])
      write(join(root, name), "장애를 트리아지한다.\n")
    git(root, "add", ".")
    return root
  }
  const exclude = (root: string, text: string) => write(join(root, ".claude", "korean-check-exclude.txt"), text)

  test("목록이 없으면 소유 문서와 패키지 문서를 모두 남기고 CHANGELOG 는 뺀다", () => {
    const files = repositoryMarkdownFiles(makeRepo())
    assert.ok(files.includes("owned.md") && files.includes("with space.md"))
    assert.ok(files.includes("plugins/team-plugin/skills/nhncloud-cli/references/rds-mysql.md"))
    assert.ok(!files.includes("CHANGELOG.md"))
  })
  test("디렉터리 제외는 형제 디렉터리와 소유 문서를 숨기지 않는다", () => {
    const root = makeRepo()
    exclude(root, "# 외부 패키지 사본\n\nplugins/team-plugin/skills/nhncloud-cli/\n")
    const files = repositoryMarkdownFiles(root)
    assert.ok(!files.includes("plugins/team-plugin/skills/nhncloud-cli/references/rds-mysql.md"))
    assert.ok(files.includes("plugins/team-plugin/skills/nhncloud-cli-extra/owned.md") && files.includes("owned.md"))
  })
  test("파일 제외 뒤에도 직접 넘기면 검사한다", () => {
    const root = makeRepo()
    exclude(root, "with space.md\n")
    const files = repositoryMarkdownFiles(root)
    assert.ok(!files.includes("with space.md") && files.includes("owned.md"))
    assert.equal(run(STYLE, { args: [join(root, "with space.md")] }).code, 1)
  })
  test("잘못된 제외 항목은 문서를 숨기지 않고 실패한다", () => {
    const root = makeRepo()
    for (const entry of ["/tmp/", "../", ".", "./", "plugins/../", "**/*.md"]) {
      exclude(root, `${entry}\n`)
      assert.throws(() => repositoryMarkdownFiles(root), /저장소 기준/, entry)
    }
  })
})

describe("이 저장소의 문서", () => {
  test("추적 중인 .md 가 자기 규칙을 지킨다", (t) => {
    const inventory = process.env.RUN_TESTS_MARKDOWN_FILES
    if (!inventory) return t.skip("저장소 파일 목록은 scripts/run-tests.ts 가 넘긴다")
    const root = join(import.meta.dirname, "..", "..", "..")
    const files = repositoryMarkdownFiles(root, readFileSync(inventory, "utf8"))
    assert.ok(files.length > 0, "검사할 .md 를 찾지 못했다")
    const done = run(STYLE, { cwd: root, env: cleanEnv({ KOREAN_STYLE_RULES: RULES }), args: files })
    assert.equal(done.code, 0, done.stdout)
  })
})
