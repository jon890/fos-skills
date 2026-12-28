// 통과한 검증이 지금 HEAD 와 기준 브랜치에서도 유효한지 본다. 이력은 git 메모리 가짜로 만들고, 가짜가 실제 git 과 같은지는 그 계약 테스트가 본다.
import assert from "node:assert/strict"
import { chmodSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { withRun } from "../proc.ts"
import type { Runner } from "../proc.ts"
import { judgeVerifiedCommit } from "./commit.ts"
import type { CommitTarget } from "./commit.ts"
import type { LandedCommit } from "./landed-commits.schema.ts"

const PLAN = "docs/features/x/tasks/plan-x"
const CARRY = { paths: [/^src\/auth\//], labels: [] }

function world(t: TestContext) {
  const dir = realpathSync(tempDir("verification-commit-", t))
  const memory = new MemoryGit()
  let clock = 1_700_000_000
  const git = (...args: string[]): string => {
    const done = memory.run(args, { cwd: dir, env: { GIT_COMMITTER_DATE: `${(clock += 60)} +0000` } })
    if (done.code !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr}`)
    return done.stdout.trim()
  }
  const w = {
    dir,
    git,
    invocationDir: dir,
    // .gitattributes 에서 -diff 를 준 파일. 가짜는 이 속성을 다루지 않아 패치의 줄 자리에 실제 git 의 답을 넣는다
    noDiff: "",
    // 기준 브랜치의 커밋을 넣은 PR 의 답. 없는 커밋은 PR 없이 push 한 것이다. asked 는 물은 커밋이다
    landed: new Map<string, LandedCommit>(),
    asked: [] as string[],
    docsGlobs: undefined as string[] | undefined,
    // 값이 null 이면 지운다
    commit(files: Record<string, string | null>, message = "작업"): string {
      for (const [file, text] of Object.entries(files)) {
        if (text === null) rmSync(join(dir, file))
        else {
          mkdirSync(dirname(join(dir, file)), { recursive: true })
          writeFileSync(join(dir, file), text)
        }
      }
      git("add", "-A")
      git("commit", "-q", "-m", message)
      return git("rev-parse", "HEAD")
    },
    // base 브랜치에 커밋하고 원격 추적 브랜치를 옮긴 뒤 feat 로 돌아온다
    base(files: Record<string, string | null>, branch = "main"): void {
      git("checkout", "-q", branch)
      w.commit(files, "기준 브랜치")
      git("update-ref", `refs/remotes/origin/${branch}`, "HEAD")
      git("checkout", "-q", "feat")
    },
    merge: (branch = "main") => git("merge", "-q", "--no-ff", "-m", `${branch} 을 합친다`, branch),
    // 양쪽이 고친 파일도 합치는 깨끗한 병합. 판정이 보는 merge-tree 의 트리를 그대로 커밋한다
    mergeBoth(): void {
      const tree = git("merge-tree", "--write-tree", "--name-only", "--no-messages", "feat", "main")
      const merged = git("commit-tree", tree, "-p", git("rev-parse", "feat"), "-p", git("rev-parse", "main"), "-m", "main 을 합친다")
      git("checkout", "-q", "main")
      git("update-ref", "refs/heads/feat", merged)
      git("checkout", "-q", "feat")
    },
    // 내용을 정해 main 을 합친 커밋을 만든다. 충돌을 풀거나 손댄 병합처럼, 부모는 병합과 같고 내용만 다르다
    mergeAs(files: Record<string, string | null>): void {
      const [ours, theirs] = [git("rev-parse", "feat"), git("rev-parse", "main")]
      w.commit(files, "합친 내용")
      git("update-ref", "refs/heads/feat", git("commit-tree", git("rev-parse", "HEAD^{tree}"), "-p", ours, "-p", theirs, "-m", "main 을 합친다"))
    },
    // broken 이 든 git 명령을 종료 코드 brokenCode 로 끝낸다
    judge(verified: string, base = "main", broken = "", carry: CommitTarget["carry"] = null, brokenCode = 1) {
      const fetched: string[] = []
      const runner: Runner = (argv, opts = {}) => {
        assert.equal(argv[0], "git", "git 밖의 명령을 부르지 않는다")
        if (broken && argv.includes(broken)) return { code: brokenCode, stdout: "", stderr: "깨졌다\n", timedOut: false }
        if (argv[3] === "--literal-pathspecs" && argv[4] === "ls-tree") {
          // 메모리 git 의 전체 트리 목록에서 요청한 폴더 바로 아래의 파일과 폴더를 만든다.
          const refAt = argv.indexOf("-z") + 1
          const tree = memory.run(["-C", dir, "ls-tree", "-r", "-z", argv[refAt]], { cwd: opts.cwd })
          if (tree.code !== 0) return tree
          const prefix = argv.includes("--full-tree") ? "" : relative(dir, argv[2])
          const folder = [prefix, argv[refAt + 2]?.replace(/\/$/, "")].filter(Boolean).join("/")
          const rootFolder = folder ? `${folder}/` : ""
          const entries = new Map<string, string>()
          for (const entry of tree.stdout.split("\0")) {
            const file = entry.slice(entry.indexOf("\t") + 1)
            if (!file || !file.startsWith(rootFolder)) continue
            const child = rootFolder + file.slice(rootFolder.length).split("/")[0]
            entries.set(child, child === file ? entry : `040000 tree ${"0".repeat(40)}\t${child}`)
          }
          return { ...tree, stdout: [...entries.values()].map((entry) => `${entry}\0`).join("") }
        }
        const done = memory.run(argv.slice(1), { cwd: opts.cwd, env: opts.env })
        if (!w.noDiff || !argv.includes("-U0") || !argv.includes(w.noDiff)) return done
        return { ...done, stdout: done.stdout.replace(/^--- [^]*$/m, `Binary files a/${w.noDiff} and b/${w.noDiff} differ\n`) }
      }
      const landed = (sha: string) => {
        w.asked.push(sha)
        const value = w.landed.get(sha)
        return value ? { ok: true as const, value } : { ok: false as const, error: "머지된 PR 이 없다" }
      }
      const configFile = join(dir, ".orch", "config.json")
      if (w.docsGlobs) {
        mkdirSync(dirname(configFile), { recursive: true })
        writeFileSync(configFile, JSON.stringify({ queue: { docs_glob: w.docsGlobs } }))
      }
      const got = withRun(runner, () => judgeVerifiedCommit({ repo: w.invocationDir, head: git("rev-parse", "feat"), base, verified, carry, landed }, (sha) => fetched.push(sha)))
      if (w.docsGlobs) rmSync(configFile)
      return { ...got, fetched }
    },
    valid(verified: string, base?: string): void {
      const got = w.judge(verified, base)
      assert.deepEqual([got.ok, got.ok && got.value], [true, null], JSON.stringify(got))
    },
    stale(verified: string, expected: RegExp, base?: string): void {
      const got = w.judge(verified, base)
      assert.ok(got.ok && expected.test(got.value ?? ""), JSON.stringify(got))
    },
    // 이어 쓰는 설정을 켠 답. 설정을 끈 저장소에서는 같은 이력이 지금처럼 다시 검증으로 막히는지도 함께 본다
    carried(verified: string, files: string[], needsBase: boolean): void {
      const got = w.judge(verified, "main", "", CARRY)
      assert.deepEqual(got.ok && got.value, { base: "main", files, needsBase }, JSON.stringify(got))
      w.stale(verified, /^기준 브랜치 main /)
    },
    refused(verified: string, expected: RegExp): void {
      const got = w.judge(verified, "main", "", CARRY)
      assert.ok(got.ok && typeof got.value === "string" && expected.test(got.value), JSON.stringify(got))
      const off = w.judge(verified)
      assert.ok(off.ok && typeof off.value === "string", JSON.stringify(off))
    },
  }
  git("init", "-q", "-b", "main", dir)
  w.commit({ "src/a.ts": "1\n2\n3\n", "src/b.ts": "b\n", "src/c.ts": "c\n", "docs/guide.md": "안내\n" }, "시작")
  git("update-ref", "refs/remotes/origin/main", "HEAD")
  git("checkout", "-q", "-b", "feat")
  return w
}

const CODE = /코드나 설정이 바뀌었거나 충돌을 푼 병합/
const LOST = /이력에 없다/
const OVERLAP = /기준 브랜치 main 가 PR 이 고친 파일을 바꿨다/
const SKILL = "skills/x/guide.md"
const MIXED = /기준 브랜치 main 와 합치면 검증하지 않은 내용이 되는 파일이 있다: skills\/x\/guide\.md\. /

// 이름 변경으로 읽힐 만큼 긴 12줄 문서. 첫 줄과 끝 줄만 바꾼다
const guide = (first = "줄 1", last = "줄 12"): string => [first, ...Array.from({ length: 10 }, (_, i) => `줄 ${i + 2}`), last].join("\n") + "\n"

describe("검증한 뒤 붙은 커밋", () => {
  test("커밋이 그대로면 유효하고, 코드 커밋이 붙으면 다시 검증한다", (t) => {
    const w = world(t)
    const verified = w.commit({ "src/a.ts": "a\n2\n3\n" })
    w.valid(verified)
    w.commit({ "src/b.ts": "b2\n" })
    w.stale(verified, CODE)
  })

  test("docs 아래의 문서와 그림만 바꾼 커밋은 유효하고, docs 아래의 설정과 스크립트, 다른 폴더의 문서는 다시 검증한다", (t) => {
    for (const [file, ok] of [
      ["docs/guide.md", true],
      ["docs/img/a.png", true],
      ["docs/build.ts", false],
      ["docs/site.json", false],
      ["src/notes.md", false],
    ] as const) {
      const w = world(t)
      const verified = w.commit({ "src/a.ts": "a\n2\n3\n" })
      w.commit({ [file]: "바꾼 글\n" })
      if (ok) w.valid(verified)
      else w.stale(verified, CODE)
    }
  })

  test("계획 폴더를 통째로 지운 커밋은 문서 커밋, 기준 브랜치 병합과 섞여도 유효하다", (t) => {
    const w = world(t)
    const index = JSON.stringify({ name: "plan-x", phases: [{ file: "phase-01.md" }] })
    const verified = w.commit({ "src/a.ts": "a\n2\n3\n", [`${PLAN}/index.json`]: index, [`${PLAN}/phase-01.md`]: "1\n" })
    w.commit({ "docs/guide.md": "고친 안내\n" })
    w.base({ "src/c.ts": "c2\n" })
    w.merge()
    w.commit({ [`${PLAN}/index.json`]: null, [`${PLAN}/phase-01.md`]: null })
    w.valid(verified)
  })

  test("계획 폴더의 일부만 지웠거나 계획이 아닌 폴더의 index.json 을 지우면 다시 검증한다", (t) => {
    const part = world(t)
    const index = JSON.stringify({ name: "plan-x", phases: [{ file: "phase-01.md" }] })
    const kept = part.commit({ [`${PLAN}/index.json`]: index, [`${PLAN}/phase-01.md`]: "1\n" })
    part.commit({ [`${PLAN}/index.json`]: null })
    part.stale(kept, CODE)
    const other = world(t)
    const config = other.commit({ "src/i18n/index.json": "{}" })
    other.commit({ "src/i18n/index.json": null })
    other.stale(config, CODE)
  })

  test("기준 브랜치만 합친 병합은 유효하고, 충돌을 풀며 고친 병합은 다시 검증한다", (t) => {
    const w = world(t)
    const verified = w.commit({ "src/a.ts": "a\n2\n3\n" })
    w.base({ "src/c.ts": "c2\n" })
    w.merge()
    w.valid(verified)

    const touched = world(t)
    const before = touched.commit({ "src/a.ts": "a\n2\n3\n" })
    touched.base({ "src/c.ts": "c2\n" })
    touched.mergeAs({ "src/c.ts": "c2\n", "src/b.ts": "병합하며 고쳤다\n" })
    touched.stale(before, CODE)

    const clash = world(t)
    const mine = clash.commit({ "src/a.ts": "a\n2\n3\n" })
    clash.base({ "src/a.ts": "b\n2\n3\n" })
    clash.mergeAs({ "src/a.ts": "a와 b\n2\n3\n" })
    clash.stale(mine, CODE)

    const documents = world(t)
    const clashing = documents.commit({ "docs/guide.md": "PR 의 안내\n" })
    documents.base({ "docs/guide.md": "기준 브랜치의 안내\n" })
    documents.mergeAs({ "docs/guide.md": "둘을 합친 안내\n" })
    documents.stale(clashing, CODE)
  })

  test("rebase 나 강제 push 로 검증한 커밋이 이력에서 빠지면 다시 검증하고, 되돌려 다시 들어오면 유효하다", (t) => {
    const w = world(t)
    const verified = w.commit({ "src/a.ts": "a\n2\n3\n" })
    w.git("checkout", "-q", "-b", "rewritten", "main")
    w.git("update-ref", "refs/heads/feat", w.commit({ "src/a.ts": "a\n2\n3\n" }, "다시 쓴 커밋"))
    w.stale(verified, LOST)
    w.git("update-ref", "refs/heads/feat", verified)
    w.valid(verified)
  })

  test("검증한 커밋이 로컬에 없으면 한 번 받아 보고, 그래도 없으면 다시 검증한다", (t) => {
    const w = world(t)
    w.commit({ "src/a.ts": "a\n2\n3\n" })
    const missing = "f".repeat(40)
    const got = w.judge(missing)
    assert.ok(got.ok && LOST.test(got.value ?? ""))
    assert.deepEqual(got.fetched, [missing])
  })

  test("검증한 커밋이 이력에 있는지 git 이 답하지 못하면 통과로 보지 않는다", (t) => {
    const w = world(t)
    const got = w.judge(w.commit({ "src/a.ts": "a\n2\n3\n" }), "main", "--is-ancestor", null, 128)
    assert.deepEqual([got.ok, !got.ok && got.error], [false, "독립 검증한 커밋을 판정하지 못했다: git merge-base 실패: 깨졌다"])
  })
})

describe("검증한 뒤 바뀐 기준 브랜치", () => {
  test("겹치는 파일이 바뀌면 합쳤는지와 관계없이 다시 검증하고, 겹치지 않으면 둘 다 유효하다", (t) => {
    for (const [file, text, together, overlaps] of [
      ["src/a.ts", "1\n2\n바꿈\n", "a\n2\n바꿈\n", true],
      ["src/c.ts", "c2\n", "c2\n", false],
    ] as const) {
      for (const merged of [false, true]) {
        const w = world(t)
        const verified = w.commit({ "src/a.ts": "a\n2\n3\n" })
        w.base({ [file]: text })
        if (merged) w.mergeAs({ [file]: together })
        if (overlaps) w.stale(verified, OVERLAP)
        else w.valid(verified)
      }
    }
  })

  test("같은 변경이 기준 브랜치에 먼저 들어와 PR diff 에서 사라져도 겹친 것으로 본다", (t) => {
    for (const merged of [false, true]) {
      const w = world(t)
      const verified = w.commit({ "src/a.ts": "a\n2\n3\n", "src/b.ts": "b2\n" })
      w.base({ "src/a.ts": "a\n2\n3\n" })
      if (merged) w.merge()
      w.stale(verified, OVERLAP)
    }
  })

  test("먼저 들어온 변경을 합친 뒤 기준 브랜치가 되돌려 PR 이 고친 파일이 통째로 사라지면 다시 검증한다", (t) => {
    const w = world(t)
    const verified = w.commit({ "src/a.ts": "a\n2\n3\n", "src/b.ts": "a 를 쓴다\n" })
    w.base({ "src/a.ts": "a\n2\n3\n" })
    w.mergeBoth()
    w.base({ "src/a.ts": "1\n2\n3\n" })
    for (const merged of [false, true]) {
      if (merged) w.mergeBoth()
      w.refused(verified, /기준 브랜치 main 와 합치면 PR 의 변경이 사라지는 파일이 있다: src\/a\.ts\. /)
    }
    assert.equal(w.git("show", "feat:src/a.ts"), "1\n2\n3", "PR 의 변경이 머지될 결과에 없다")
    // 되돌린 기준 브랜치를 합친 커밋을 다시 검증하면 풀린다
    w.valid(w.git("rev-parse", "feat"))
  })

  test("먼저 들어왔다 되돌려져 사라진 변경이 docs 아래의 문서면 유효하다", (t) => {
    const w = world(t)
    const verified = w.commit({ "docs/guide.md": "고친 안내\n", "src/b.ts": "b2\n" })
    w.base({ "docs/guide.md": "고친 안내\n" })
    w.mergeBoth()
    w.base({ "docs/guide.md": "안내\n" })
    w.valid(verified)
  })

  test("docs 아래의 문서와 그림만 겹치면 합쳤는지와 관계없이 유효하다", (t) => {
    for (const file of ["docs/guide.md", "docs/img/a.png"]) {
      for (const merged of [false, true]) {
        const w = world(t)
        w.base({ [file]: "1\n2\n3\n" })
        w.merge()
        const verified = w.commit({ "src/a.ts": "a\n2\n3\n", [file]: "PR\n2\n3\n" })
        w.base({ [file]: "1\n2\n기준\n" })
        if (merged) w.mergeAs({ [file]: "PR\n2\n기준\n" })
        w.valid(verified)
      }
    }
    const after = world(t)
    after.base({ "docs/guide.md": guide() })
    after.merge()
    const verified = after.commit({ "src/a.ts": "a\n2\n3\n" })
    after.commit({ "docs/guide.md": guide("PR 이 고친 줄") })
    after.base({ "docs/guide.md": guide("줄 1", "기준 브랜치가 고친 줄") })
    after.valid(verified)
  })

  const nested = "backend/docs/guide.md"

  function nestedOverlap(t: TestContext, files: Record<string, string> = {}, baseText = guide("줄 1", "기준 브랜치")) {
    const w = world(t)
    w.docsGlobs = ["backend/docs/*"]
    w.base({ [nested]: guide(), ...files })
    w.merge()
    const verified = w.commit({ [nested]: guide("PR"), "src/auth/token.ts": "검증한 변경\n" })
    w.base({ [nested]: baseText })
    return { w, verified }
  }

  test("설정에 맞는 하위 문서만 겹치면 다시 검증할 경로를 고친 PR 도 통과를 유지한다", (t) => {
    const { w, verified } = nestedOverlap(t)
    assert.deepEqual(w.judge(verified, "main", "", CARRY), { ok: true, value: null, fetched: [] })
    w.mergeBoth()
    w.valid(verified)
  })

  test("검증 뒤에 추가한 하위 문서 커밋에도 같은 문서 판정을 쓴다", (t) => {
    const w = world(t)
    w.docsGlobs = ["backend/docs/*"]
    w.base({ [nested]: guide() })
    w.merge()
    const verified = w.commit({ "src/a.ts": "검증한 변경\n" })
    w.commit({ [nested]: guide("PR") })
    w.base({ [nested]: guide("줄 1", "기준 브랜치") })
    w.valid(verified)
  })

  test("하위 문서와 코드가 함께 겹치면 코드 경로를 들어 다시 검증한다", (t) => {
    const { w, verified } = nestedOverlap(t)
    w.base({ "src/auth/token.ts": "기준 브랜치 변경\n" })
    w.stale(verified, /바꿨다: src\/auth\/token\.ts\. /)
  })

  test("하위 문서에서 같은 줄을 바꿔 충돌하면 다시 검증한다", (t) => {
    const { w, verified } = nestedOverlap(t, {}, guide("기준 브랜치"))
    w.stale(verified, /충돌하는 파일이 있다: backend\/docs\/guide\.md/)
  })

  test("하위 문서가 설정에 맞지 않거나 문서 설정이 없으면 다시 검증한다", (t) => {
    const { w, verified } = nestedOverlap(t)
    for (const globs of [["other/docs/*"], undefined]) {
      w.docsGlobs = globs
      w.stale(verified, OVERLAP)
    }
  })

  test("하위 문서의 상위 폴더에 스킬 지침이 있으면 다시 검증한다", (t) => {
    const { w, verified } = nestedOverlap(t, { "backend/SKILL.md": "스킬 지침\n" })
    w.stale(verified, OVERLAP)
  })

  test("스킬 지침과 같은 이름의 폴더만 있으면 하위 문서가 겹쳐도 통과를 유지한다", (t) => {
    const { w, verified } = nestedOverlap(t, { "backend/SKILL.md/example.txt": "예시\n" })
    w.valid(verified)

    const inside = world(t)
    const file = "backend/SKILL.md/docs/guide.md"
    inside.docsGlobs = ["backend/SKILL.md/docs/*"]
    inside.base({ [file]: guide(), "backend/SKILL.md/example.txt": "예시\n" })
    inside.merge()
    const edited = inside.commit({ [file]: guide("PR") })
    inside.base({ [file]: guide("줄 1", "기준 브랜치") })
    inside.valid(edited)
  })

  test("설정과 일치해도 에이전트 지침이나 문서 확장자가 아닌 파일이 겹치면 다시 검증한다", (t) => {
    for (const file of [
      "docs/AGENTS.md",
      "backend/docs/CLAUDE.md",
      "backend/docs/init.ts",
      "backend/docs/.agents/setup.md",
      "backend/.claude/docs/setup.md",
      "backend/skills/docs/setup.md",
      "backend/AGENTS.md",
      "backend/setup.local.md",
      "skills/x/README.md",
      ".github/README.md",
      "agents/reviewer.md",
      "backend/prompts/system.md",
      "backend/copilot-instructions.md",
      "backend/manual/guide.mdx",
      "backend/manual/guide.txt",
    ]) {
      const w = world(t)
      w.docsGlobs = ["*"]
      w.base({ [file]: guide() })
      w.merge()
      const verified = w.commit({ [file]: guide("PR") })
      w.base({ [file]: guide("줄 1", "기준 브랜치") })
      w.stale(verified, OVERLAP)
    }
  })

  // 병합은 이름 변경을 따라가, 옛 경로에 한 수정을 옮긴 파일에 넣는다
  test("설정에 맞으면 docs 밖의 README 와 Markdown 도 문서로 보고, 맞지 않거나 스킬 폴더에 있으면 다시 검증한다", (t) => {
    for (const file of ["README.md", "backend/README.md", "backend/manual/guide.md"]) {
      const w = world(t)
      w.docsGlobs = ["*.md"]
      w.base({ [file]: guide() })
      w.merge()
      const verified = w.commit({ [file]: guide("PR") })
      w.base({ [file]: guide("줄 1", "기준 브랜치") })
      w.valid(verified)
      w.docsGlobs = ["docs/*"]
      w.stale(verified, OVERLAP)
      w.docsGlobs = undefined
      w.stale(verified, OVERLAP)
    }
    const w = world(t)
    w.docsGlobs = ["*.md"]
    w.base({ "tool/SKILL.md": "지침\n", "tool/README.md": guide() })
    w.merge()
    const verified = w.commit({ "tool/README.md": guide("PR") })
    w.base({ "tool/README.md": guide("줄 1", "기준 브랜치") })
    w.stale(verified, OVERLAP)
  })

  test("한쪽이 문서를 스킬로 옮기고 다른 쪽이 고쳤으면 다시 검증한다", (t) => {
    const mine = world(t)
    mine.base({ "docs/guide.md": guide() })
    mine.merge()
    const moved = mine.commit({ "docs/guide.md": null, [SKILL]: guide() })
    mine.base({ "docs/guide.md": guide("고친 줄") })
    mine.stale(moved, MIXED)

    // 고친 커밋을 검증했는지, 검증한 뒤에 붙였는지와 관계없이 막는다
    for (const after of [false, true]) {
      const w = world(t)
      w.base({ "docs/guide.md": guide() })
      w.merge()
      const code = w.commit({ "src/a.ts": "a\n2\n3\n" })
      const edited = w.commit({ "docs/guide.md": guide("고친 줄") })
      w.base({ "docs/guide.md": null, [SKILL]: guide() })
      w.stale(after ? code : edited, MIXED)
    }
  })

  test("옮긴 문서를 옛 경로에 다시 만들어도 스킬에 들어간 수정을 다시 검증한다", (t) => {
    // 다른 내용으로 다시 만든 경우와 원래 내용 그대로 다시 만든 경우
    for (const again of ["옮겼다\n", guide()]) {
      for (const after of [false, true]) {
        const w = world(t)
        w.base({ "docs/guide.md": guide() })
        w.merge()
        const code = w.commit({ "src/a.ts": "a\n2\n3\n" })
        const edited = w.commit({ "docs/guide.md": guide("고친 줄") })
        const verified = after ? code : edited
        w.base({ "docs/guide.md": null, [SKILL]: guide() })
        w.mergeAs({ "docs/guide.md": null, [SKILL]: guide("고친 줄") })
        w.stale(verified, MIXED)
        w.base({ "docs/guide.md": again })
        w.stale(verified, MIXED)
        w.merge()
        w.stale(verified, MIXED)
        w.valid(w.git("rev-parse", "feat"))
      }
    }
  })

  test("검증한 뒤 기준 브랜치가 만든 문서를 PR 이 고치고 기준 브랜치가 스킬로 옮기면 다시 검증한다", (t) => {
    const w = world(t)
    const verified = w.commit({ "src/a.ts": "a\n2\n3\n" })
    w.base({ "docs/new.md": guide() })
    w.merge()
    w.commit({ "docs/new.md": guide("고친 줄") })
    w.valid(verified)
    w.base({ "docs/new.md": null, [SKILL]: guide() })
    w.stale(verified, MIXED)
  })

  test("문서를 docs 안에서 옮기거나 양쪽이 같은 문서를 만들면 유효하고, 충돌하면 다시 검증한다", (t) => {
    const inside = world(t)
    inside.base({ "docs/guide.md": guide() })
    inside.merge()
    const edited = inside.commit({ "docs/guide.md": guide("고친 줄") })
    inside.base({ "docs/guide.md": null, "docs/moved.md": guide() })
    inside.valid(edited)

    for (const [text, ok] of [
      ["새 문서\n", true],
      ["다른 문서\n", false],
    ] as const) {
      const w = world(t)
      const made = w.commit({ "docs/new.md": "새 문서\n" })
      w.base({ "docs/new.md": text })
      if (ok) w.valid(made)
      else w.stale(made, /충돌하는 파일이 있다: docs\/new\.md\. .*최신 기준 브랜치를 합친다$/)
    }

    const removed = world(t)
    const before = removed.commit({ "src/a.ts": "a\n2\n3\n" })
    removed.commit({ "docs/guide.md": null })
    removed.valid(before)
    removed.base({ "docs/guide.md": "고친 안내\n" })
    removed.stale(before, /충돌하는 파일이 있다: docs\/guide\.md\. /)
  })

  test("합친 결과를 만들지 못하면 통과로 보지 않는다", (t) => {
    const w = world(t)
    const got = w.judge(w.commit({ "src/a.ts": "a\n2\n3\n" }), "main", "merge-tree")
    assert.ok(!got.ok && /git merge-tree 실패: 깨졌다/.test(got.error), JSON.stringify(got))
  })

  test("문서와 코드가 함께 겹치면 다시 검증하고 이유에는 막는 파일만 적는다", (t) => {
    const w = world(t)
    const verified = w.commit({ "src/a.ts": "a\n2\n3\n", "docs/guide.md": "PR 의 안내\n" })
    w.base({ "src/a.ts": "1\n2\n바꿈\n", "docs/guide.md": "기준 브랜치의 안내\n" })
    w.stale(verified, /바꿨다: src\/a\.ts\. /)
  })

  test("스킬의 Markdown 과 docs 아래의 설정이 겹치면 다시 검증한다", (t) => {
    for (const file of ["skills/x/SKILL.md", "skills/x/docs/guide.md", "docs/site.json"]) {
      const w = world(t)
      const verified = w.commit({ [file]: "PR\n" })
      w.base({ [file]: "기준 브랜치\n" })
      w.stale(verified, OVERLAP)
    }
  })

  test("대소문자가 다른 지침과 코덱스 지침, 로컬 지침, 스킬 폴더의 문서도 겹치면 다시 검증한다", (t) => {
    for (const file of ["agents.md", "Claude.md", "skill.md", "AGENTS.Override.md", "GEMINI.md", "guide.local.md", ".CoDeX/guide.md", "guide.md"]) {
      const w = world(t)
      const path = `pkg/docs/${file}`
      w.docsGlobs = ["**/docs/**"]
      if (file === "guide.md") {
        w.base({ "pkg/sKiLl.md": "지침\n" })
        w.mergeBoth()
      }
      const verified = w.commit({ [path]: guide("PR 첫 줄") })
      w.base({ [path]: guide("기준 첫 줄") })
      w.stale(verified, OVERLAP)
    }
  })

  test("저장소 하위 폴더에서 검증 상태를 물어도 다른 폴더의 스킬 지침을 찾아 재검증한다", (t) => {
    const w = world(t)
    w.base({ "docs/pkg/skill.md": "지침\n", "other/a.ts": "1\n" })
    w.mergeBoth()
    const verified = w.commit({ "docs/pkg/guide.md": guide("PR 첫 줄") })
    w.base({ "docs/pkg/guide.md": guide("기준 첫 줄") })
    w.invocationDir = join(w.dir, "other")
    w.stale(verified, OVERLAP)
  })

  test("겹쳐서 막으면 기준 브랜치를 합친 커밋으로 검증해야 풀린다고 알리고, 그렇게 검증하면 유효하다", (t) => {
    const w = world(t)
    const verified = w.commit({ "src/a.ts": "a\n2\n3\n" })
    w.base({ "src/a.ts": "1\n2\n바꿈\n" })
    w.stale(verified, /기준 브랜치를 합친 커밋으로 검증해야 풀리므로, 최신 기준 브랜치를 합친다$/)
    w.mergeAs({ "src/a.ts": "a\n2\n바꿈\n" })
    w.stale(verified, OVERLAP)
    w.valid(w.git("rev-parse", "feat"))
  })

  test("검증한 뒤 지운 계획 폴더의 파일도 PR 이 고친 파일로 센다", (t) => {
    const w = world(t)
    const index = JSON.stringify({ name: "plan-x", phases: [{ file: "phase-01.md" }] })
    w.base({ [`${PLAN}/index.json`]: index, [`${PLAN}/phase-01.md`]: "1\n" })
    w.merge()
    const verified = w.commit({ "src/a.ts": "a\n2\n3\n" })
    w.commit({ [`${PLAN}/index.json`]: null, [`${PLAN}/phase-01.md`]: null })
    w.valid(verified)
    w.base({ [`${PLAN}/index.json`]: `${index}\n` })
    w.stale(verified, OVERLAP)
  })

  test("이름을 바꾼 파일은 옛 경로와 새 경로를 모두 비교한다", (t) => {
    const mine = world(t)
    const renamed = mine.commit({ "src/b.ts": null, "src/new.ts": "b\n" })
    mine.base({ "src/b.ts": "b2\n" })
    mine.stale(renamed, OVERLAP)
    const theirs = world(t)
    const edited = theirs.commit({ "src/b.ts": "b2\n" })
    theirs.base({ "src/b.ts": null, "src/new.ts": "b\n" })
    theirs.stale(edited, OVERLAP)
  })

  test("PR 의 기준 브랜치가 바뀌면 새 기준 브랜치로 다시 비교한다", (t) => {
    const w = world(t)
    w.git("branch", "release")
    const verified = w.commit({ "src/a.ts": "a\n2\n3\n" })
    w.base({ "src/a.ts": "1\n2\nrelease\n" }, "release")
    w.valid(verified)
    w.stale(verified, /기준 브랜치 release 가/, "release")
  })

  test("공통 조상을 하나로 정하지 못하거나 기준 브랜치를 읽지 못하면 통과로 보지 않는다", (t) => {
    const w = world(t)
    const mine = w.commit({ "src/a.ts": "a\n2\n3\n" })
    w.base({ "src/c.ts": "c2\n" })
    const theirs = w.git("rev-parse", "main")
    // 서로를 합쳐 공통 조상이 둘이 되게 한다
    w.git("checkout", "-q", "main")
    w.git("merge", "-q", "--no-ff", "-m", "feat 을 합친다", mine)
    w.git("update-ref", "refs/remotes/origin/main", "HEAD")
    w.git("checkout", "-q", "feat")
    w.git("merge", "-q", "--no-ff", "-m", "main 을 합친다", theirs)
    const crossed = w.judge(w.git("rev-parse", "HEAD"))
    assert.ok(!crossed.ok && /공통 조상이 2개/.test(crossed.error), JSON.stringify(crossed))
    const unknown = w.judge(w.git("rev-parse", "HEAD"), "none")
    assert.ok(!unknown.ok && /git merge-base 실패/.test(unknown.error), JSON.stringify(unknown))
  })
})

// 저장소가 queue.verification_carry_over 를 켰을 때(스펙 DECISION23). CI 와 라벨 조건은 core/merge-readiness.spec.ts 가 본다
describe("앞 통과를 이어 쓰는 설정", () => {
  const DIFFERS = /앞 통과를 이어 쓰지 못한다\. PR 이 더하고 뺀 줄이 검증한 때와 다르거나 글로 비교할 수 없다: /
  const PATHS = /앞 통과를 이어 쓰지 못한다\. 합친 결과에서 PR 이 바꾸는 파일이 검증한 때와 다르다: /

  test("기준 브랜치를 합치지 않는 설정도 위험 경로와 줄 변경, 충돌을 막는다", (t) => {
    const carry = { ...CARRY, withoutBaseMerge: true } as const
    for (const [file, pr, base, expected] of [
      ["src/auth/login.ts", guide("PR 첫 줄"), guide("줄 1", "기준 끝 줄"), /다시 검증하도록 정한 경로/],
      ["src/a.ts", guide("PR 첫 줄", "PR 끝 줄"), guide("PR 첫 줄"), DIFFERS],
      ["src/a.ts", guide("PR 첫 줄"), guide("기준 첫 줄"), /충돌하는 파일이 있다/],
    ] as const) {
      const w = world(t)
      w.base({ [file]: guide() })
      w.mergeBoth()
      const verified = w.commit({ [file]: pr })
      w.base({ [file]: base })
      const got = w.judge(verified, "main", "", carry)
      assert.ok(got.ok && typeof got.value === "string" && expected.test(got.value), JSON.stringify(got))
    }
  })

  test("기준 브랜치가 같은 파일의 다른 줄을 바꾸면 합치기 전에는 합치라고 하고, 합친 뒤에는 이어 쓴다", (t) => {
    const w = world(t)
    const verified = w.commit({ "src/a.ts": "a\n2\n3\n" })
    w.base({ "src/a.ts": "1\n2\nc\n" })
    w.carried(verified, ["src/a.ts"], true)
    w.mergeBoth()
    w.carried(verified, ["src/a.ts"], false)
  })

  test("합친 뒤 기준 브랜치가 같은 파일을 또 바꾸면 다시 합치라고 하고, 다른 파일만 바꾸면 그대로 이어 쓴다", (t) => {
    const again = world(t)
    again.base({ "src/long.ts": guide() })
    again.mergeBoth()
    const second = again.commit({ "src/long.ts": guide("고친 줄") })
    again.base({ "src/long.ts": guide("줄 1", "끝 하나") })
    again.mergeBoth()
    again.carried(second, ["src/long.ts"], false)
    again.base({ "src/b.ts": "b2\n" })
    again.carried(second, ["src/long.ts"], false)
    again.base({ "src/long.ts": guide("줄 1", "끝 둘") })
    again.carried(second, ["src/long.ts"], true)
  })

  test("겹친 파일 가운데 하나만 아직 합치지 않았어도 다시 합치라고 한다", (t) => {
    const w = world(t)
    w.base({ "src/long.ts": guide(), "src/other.ts": guide() })
    w.mergeBoth()
    const verified = w.commit({ "src/long.ts": guide("고친 줄"), "src/other.ts": guide("고친 줄") })
    w.base({ "src/long.ts": guide("줄 1", "끝 하나"), "src/other.ts": guide("줄 1", "끝 하나") })
    w.mergeBoth()
    w.carried(verified, ["src/long.ts", "src/other.ts"], false)
    w.base({ "src/other.ts": guide("줄 1", "끝 둘") })
    w.carried(verified, ["src/long.ts", "src/other.ts"], true)
  })

  test("기준 브랜치가 앞에 줄을 더해 PR 이 고친 줄의 번호만 밀리면 이어 쓴다", (t) => {
    const w = world(t)
    w.base({ "src/long.ts": guide() })
    w.mergeBoth()
    const verified = w.commit({ "src/long.ts": guide("줄 1", "고친 줄") })
    w.base({ "src/long.ts": `새 줄\n${guide()}` })
    w.carried(verified, ["src/long.ts"], true)
  })

  test("겹치는 파일이 없으면 설정을 켜도 유효하다는 답이 같다", (t) => {
    const w = world(t)
    const verified = w.commit({ "src/a.ts": "a\n2\n3\n" })
    w.base({ "src/b.ts": "b2\n" })
    assert.deepEqual(w.judge(verified, "main", "", CARRY).ok && w.judge(verified, "main", "", CARRY).value, null)
    w.valid(verified)
  })

  test("조건 1: 기준 브랜치와 충돌하면 다시 검증한다", (t) => {
    const w = world(t)
    const verified = w.commit({ "src/a.ts": "a\n2\n3\n" })
    w.base({ "src/a.ts": "다른 값\n2\n3\n" })
    w.refused(verified, /기준 브랜치 main 와 충돌하는 파일이 있다: src\/a\.ts/)
  })

  test("조건 2: 같은 변경 일부가 기준 브랜치에 먼저 들어와 PR 이 더한 줄이 달라지면 다시 검증한다", (t) => {
    const w = world(t)
    const verified = w.commit({ "src/a.ts": "a\n2\nc\n" })
    w.base({ "src/a.ts": "a\n2\n3\n" })
    w.refused(verified, DIFFERS)
    w.mergeBoth()
    w.refused(verified, DIFFERS)
  })

  test("조건 2: 같은 변경이 모두 먼저 들어와 PR 의 변경이 사라지면 다시 검증한다", (t) => {
    const w = world(t)
    const verified = w.commit({ "src/a.ts": "a\n2\n3\n", "src/b.ts": "b2\n" })
    w.base({ "src/a.ts": "a\n2\n3\n" })
    w.refused(verified, PATHS)
    w.mergeBoth()
    w.refused(verified, PATHS)
  })

  test("조건 2: 기준 브랜치에 들어왔다 되돌려진 변경이 PR 의 줄을 없앴으면, 겹쳐 보이지 않는 파일이라도 다시 검증한다", (t) => {
    const w = world(t)
    w.base({ "src/g.ts": guide(), "src/f.ts": guide() })
    w.mergeBoth()
    const verified = w.commit({ "src/g.ts": guide("PR 첫 줄", "PR 끝 줄"), "src/f.ts": guide("PR 첫 줄") })
    w.base({ "src/g.ts": guide("PR 첫 줄") })
    w.mergeBoth()
    w.base({ "src/g.ts": guide(), "src/f.ts": guide("줄 1", "기준 끝 줄") })
    w.mergeBoth()
    assert.equal(w.git("show", "feat:src/g.ts").startsWith("줄 1\n"), true, "합친 결과에서 PR 의 첫 줄이 사라진 이력이다")
    w.refused(verified, /더하고 뺀 줄이 검증한 때와 다르거나 글로 비교할 수 없다: src\/g\.ts\. /)
  })

  test("조건 2: 빼기 글자로 시작하는 줄을 지운 변경도 빠뜨리지 않고 비교한다", (t) => {
    const sql = (first: string[], last: string[]) => [...first, ...Array.from({ length: 6 }, (_, i) => `select ${i};`), ...last].join("\n") + "\n"
    const w = world(t)
    w.base({ "src/q.sql": sql(["-- 하나"], ["-- 둘"]) })
    w.mergeBoth()
    const verified = w.commit({ "src/q.sql": sql([], []) })
    w.base({ "src/q.sql": sql([], ["-- 둘"]) })
    w.refused(verified, DIFFERS)
  })

  test("조건 2: 기준 브랜치가 PR 이 고친 파일의 이름을 바꾸면 다시 검증한다", (t) => {
    const w = world(t)
    w.base({ "src/old.ts": guide() })
    w.mergeBoth()
    const verified = w.commit({ "src/old.ts": guide("고친 줄") })
    w.base({ "src/old.ts": null, "src/new.ts": guide() })
    w.refused(verified, PATHS)
    w.mergeBoth()
    w.refused(verified, PATHS)
  })

  test("조건 2: 한쪽이 문서를 스킬로 옮겨 다른 쪽의 수정이 스킬 지침에 들어가면 다시 검증한다", (t) => {
    const setup = () => {
      const w = world(t)
      w.base({ "docs/g.md": guide() })
      w.mergeBoth()
      return w
    }
    const byBase = setup()
    const edited = byBase.commit({ "docs/g.md": guide("고친 줄"), "src/a.ts": "a\n2\n3\n" })
    byBase.base({ "docs/g.md": null, [SKILL]: guide() })
    byBase.refused(edited, PATHS)
    const byPr = setup()
    const moved = byPr.commit({ "docs/g.md": null, [SKILL]: guide() })
    byPr.base({ "docs/g.md": guide("고친 줄") })
    byPr.refused(moved, DIFFERS)
  })

  test("기준 브랜치에 있던 계획 폴더를 검증한 뒤 통째로 지워도 이어 쓴다", (t) => {
    const w = world(t)
    const index = JSON.stringify({ name: "plan-x", phases: [{ file: "phase-01.md" }] })
    w.base({ [`${PLAN}/index.json`]: index, [`${PLAN}/phase-01.md`]: "1\n" })
    w.mergeBoth()
    const verified = w.commit({ "src/a.ts": "a\n2\n3\n" })
    w.commit({ [`${PLAN}/index.json`]: null, [`${PLAN}/phase-01.md`]: null })
    w.base({ "src/a.ts": "1\n2\nc\n" })
    w.carried(verified, ["src/a.ts"], true)
    w.mergeBoth()
    w.carried(verified, ["src/a.ts"], false)
  })

  test("검증한 뒤 지운 계획 폴더를 기준 브랜치도 지웠으면 겹친 것으로 세고 이어 쓴다", (t) => {
    const w = world(t)
    const [index, phase] = [`${PLAN}/index.json`, `${PLAN}/phase-01.md`]
    w.base({ [index]: JSON.stringify({ name: "plan-x", phases: [{ file: "phase-01.md" }] }), [phase]: "1\n" })
    w.mergeBoth()
    const verified = w.commit({ "src/a.ts": "a\n2\n3\n" })
    w.commit({ [index]: null, [phase]: null })
    w.base({ [index]: null, [phase]: null })
    w.carried(verified, [index], false)
  })

  test("검증 뒤에 코드 커밋이나 손댄 병합이 붙으면 이어 쓰지 않고, 문서 커밋만 붙으면 이어 쓴다", (t) => {
    const w = world(t)
    const verified = w.commit({ "src/a.ts": "a\n2\n3\n" })
    w.commit({ "docs/guide.md": "고친 안내\n" })
    w.base({ "src/a.ts": "1\n2\nc\n" })
    w.carried(verified, ["src/a.ts"], true)
    w.commit({ "src/c.ts": "c2\n" })
    w.refused(verified, CODE)
    const hand = world(t)
    const before = hand.commit({ "src/a.ts": "a\n2\n3\n" })
    hand.base({ "src/a.ts": "1\n2\nc\n" })
    hand.mergeAs({ "src/a.ts": "a\n손댄 줄\nc\n" })
    hand.refused(before, CODE)
  })

  test("조건 4: PR 이 다시 검증할 경로의 파일을 고쳤으면, 겹친 파일이 아니어도 다시 검증한다", (t) => {
    const w = world(t)
    const verified = w.commit({ "src/a.ts": "a\n2\n3\n", "src/auth/login.ts": "login\n" })
    w.base({ "src/a.ts": "1\n2\nc\n" })
    w.refused(verified, /앞 통과를 이어 쓰지 못한다\. 다시 검증하도록 정한 경로를 고쳤다: src\/auth\/login\.ts\. /)
    w.mergeBoth()
    w.refused(verified, /다시 검증하도록 정한 경로를 고쳤다/)
  })

  test("조건 4: 다시 검증할 경로가 여럿이면 하나에만 맞아도 다시 검증한다", (t) => {
    const w = world(t)
    const verified = w.commit({ "src/a.ts": "a\n2\n3\n", "src/auth/login.ts": "login\n" })
    w.base({ "src/a.ts": "1\n2\nc\n" })
    const got = w.judge(verified, "main", "", { paths: [/^migrations\//, ...CARRY.paths], labels: [] })
    assert.ok(got.ok && typeof got.value === "string" && /다시 검증하도록 정한 경로를 고쳤다: src\/auth\/login\.ts\. /.test(got.value), JSON.stringify(got))
  })

  test("조건 2: 더하고 뺀 줄이 같아도 PR 이 바꾼 실행 권한이 합친 결과의 변경에서 빠지면 다시 검증한다", (t) => {
    const w = world(t)
    w.base({ "src/run.sh": guide() })
    w.mergeBoth()
    chmodSync(join(w.dir, "src/run.sh"), 0o755)
    const verified = w.commit({ "src/run.sh": guide("고친 줄") })
    w.git("checkout", "-q", "main")
    chmodSync(join(w.dir, "src/run.sh"), 0o755)
    w.base({ "src/run.sh": guide("줄 1", "기준 끝 줄") })
    w.refused(verified, DIFFERS)
  })

  test("글로 비교할 수 없는 파일이 겹치면 다시 검증한다", (t) => {
    // git 은 NUL 이 든 파일을 줄 단위로 합치지 않아 충돌로 낸다
    for (const [mark, expected] of [
      ["\0", /충돌하는 파일이 있다/],
      ["\ufffd", DIFFERS],
    ] as const) {
      const w = world(t)
      w.base({ "src/data": `1\n2\n3\n${mark}\n` })
      w.mergeBoth()
      const verified = w.commit({ "src/data": `${mark}a\n2\n3\n${mark}\n` })
      w.base({ "src/data": `1\n2\n3\n${mark}\n끝\n` })
      w.refused(verified, expected)
    }
  })

  test("충돌 없이 합쳐져도 git 이 줄을 보여 주지 않는 파일(.gitattributes 의 -diff)이 겹치면 다시 검증한다", (t) => {
    const w = world(t)
    w.base({ "src/deps.lock": guide() })
    w.mergeBoth()
    const verified = w.commit({ "src/deps.lock": guide("고친 줄") })
    w.base({ "src/deps.lock": guide("줄 1", "기준 끝 줄") })
    w.carried(verified, ["src/deps.lock"], true)
    // 두 패치가 모두 `Binary files` 한 줄이라 무엇이 바뀌었는지 비교할 수 없다
    w.noDiff = "src/deps.lock"
    w.refused(verified, DIFFERS)
  })

  test("줄을 비교하는 git 이 실패하면 통과로 보지 않는다", (t) => {
    const w = world(t)
    const verified = w.commit({ "src/a.ts": "a\n2\n3\n" })
    w.base({ "src/a.ts": "1\n2\nc\n" })
    const got = w.judge(verified, "main", "--literal-pathspecs", CARRY)
    assert.deepEqual([got.ok, !got.ok && got.error], [false, "독립 검증한 커밋을 판정하지 못했다: git diff 실패: 깨졌다"])
  })
})

// 기준 브랜치의 자동 작업이 SKILL.md 앞머리의 version 만 올린 겹침(설계의 "버전 번호만 바뀐 겹침", DECISION29)
describe("버전 번호만 바뀐 겹침", () => {
  const FILE = "skills/x/SKILL.md"
  // SKILL.md 를 다시 검증할 경로로 두어, 겹친 것으로 세면 늘 막히게 한다
  const GUARD = { paths: [/^skills\//], labels: [] }
  const REVERIFY = /앞 통과를 이어 쓰지 못한다\. 다시 검증하도록 정한 경로를 고쳤다: skills\/x\/SKILL\.md/

  // version 은 앞머리의 값, last 는 본문의 끝 줄이다
  const skill = (version = "0.1.0", first = "줄 1", last = "줄 12", head = 'metadata:\n  version: "VERSION"'): string =>
    `---\nname: x\ndescription: |\n  설명\n${head.replace("VERSION", version)}\n---\n\n${guide(first, last)}`

  // PR 은 본문의 첫 줄을 고쳐 검증을 통과했다
  function versionWorld(t: TestContext, { start = skill(), mine = skill("0.1.0", "PR"), file = FILE } = {}) {
    const w = world(t)
    w.base({ [file]: start, "src/other.ts": guide() })
    w.merge()
    const verified = w.commit({ [file]: mine, "src/other.ts": guide("PR") })
    const judge = (carry: CommitTarget["carry"] = GUARD) => w.judge(verified, "main", "", carry)
    return {
      w,
      verified,
      judge,
      passes(needsBase: boolean, carry?: CommitTarget["carry"], over: object = {}): void {
        const got = judge(carry)
        assert.deepEqual(got.ok && got.value, { base: "main", files: [file], needsBase, versions: [file], ...over }, JSON.stringify(got))
      },
      refuses(expected: RegExp): void {
        const got = judge()
        assert.ok(got.ok && typeof got.value === "string" && expected.test(got.value), JSON.stringify(got))
      },
    }
  }

  test("버전 번호만 바뀌면 다시 검증할 경로를 고친 PR 도 이어 쓰고, 합치기 전에는 기준 브랜치를 먼저 합치라고 한다", (t) => {
    const v = versionWorld(t)
    v.w.base({ [FILE]: skill("0.2.0") })
    v.passes(true)
    v.passes(true, { ...GUARD, withoutBaseMerge: true }, { withoutBase: v.w.git("rev-parse", "main") })
    v.w.mergeBoth()
    v.passes(false)
    // 합친 뒤 버전이 또 올라도 같다
    v.w.base({ [FILE]: skill("0.3.0") })
    v.passes(true)
    v.w.mergeBoth()
    v.passes(false)
  })

  test("설정이 꺼져 있으면 버전 번호만 바뀌어도 지금처럼 다시 검증한다", (t) => {
    const v = versionWorld(t)
    v.w.base({ [FILE]: skill("0.2.0") })
    v.w.stale(v.verified, OVERLAP)
    v.w.mergeBoth()
    v.w.stale(v.verified, OVERLAP)
  })

  test("앞머리의 맨 위 단계에 적은 version 도 같게 본다", (t) => {
    const top = (version: string, first?: string) => skill(version, first, undefined, "version: VERSION")
    const v = versionWorld(t, { start: top("1.0.0"), mine: top("1.0.0", "PR") })
    v.w.base({ [FILE]: top("1.0.1") })
    v.passes(true)
  })

  test("버전과 다른 줄이 함께 바뀌거나 줄이 더해지고 빠지면 다시 검증한다", (t) => {
    const bumped = skill("0.2.0")
    for (const text of [
      skill("0.2.0", "줄 1", "기준 끝 줄"),
      bumped.replace("  설명\n", "  다른 설명\n"),
      `${bumped}더한 줄\n`,
      bumped.replace("줄 12\n", ""),
      bumped.replace("name: x\n", "name: x\nmodel: y\n"),
    ]) {
      const v = versionWorld(t)
      v.w.base({ [FILE]: text })
      v.refuses(REVERIFY)
    }
  })

  test("버전 커밋과 사람의 커밋이 섞이면 순서와 관계없이 다시 검증하고, 사람의 커밋을 되돌려 버전만 남으면 이어 쓴다", (t) => {
    const human = (version: string) => skill(version, "줄 1", "사람")
    for (const steps of [
      [skill("0.2.0"), human("0.2.0")],
      [human("0.1.0"), human("0.2.0")],
    ]) {
      const v = versionWorld(t)
      for (const text of steps) v.w.base({ [FILE]: text })
      v.refuses(REVERIFY)
      v.w.base({ [FILE]: skill("0.2.0") })
      v.passes(true)
    }
  })

  test("다시 검증할 경로를 고친 PR 에 다른 파일의 겹침이 하나라도 있으면 다시 검증하고 이유에는 그 파일만 적는다", (t) => {
    const v = versionWorld(t)
    v.w.base({ [FILE]: skill("0.2.0"), "src/other.ts": guide("줄 1", "사람") })
    v.refuses(/바꿨다: src\/other\.ts\. 앞 통과를 이어 쓰지 못한다\. 다시 검증하도록 정한 경로를 고쳤다: skills\/x\/SKILL\.md\. /)
    // 다시 검증할 경로가 아니면 지금처럼 두 파일을 함께 이어 쓴다
    const got = v.judge(CARRY)
    assert.deepEqual(got.ok && got.value, { base: "main", files: ["src/other.ts", FILE], needsBase: true, versions: [FILE] }, JSON.stringify(got))
  })

  test("기준 브랜치에 들어왔다 되돌려진 변경이 PR 의 줄을 없앴으면 버전 번호만 바뀌었어도 다시 검증한다", (t) => {
    // 일부만 사라진 경우와 통째로 사라진 경우
    for (const last of ["PR 끝 줄", "줄 12"]) {
      const v = versionWorld(t, { mine: skill("0.1.0", "PR", last) })
      v.w.base({ [FILE]: skill("0.1.0", "PR") })
      v.w.mergeBoth()
      v.w.base({ [FILE]: skill("0.2.0") })
      assert.equal(v.w.git("show", `main:${FILE}`), skill("0.2.0").trim())
      v.refuses(REVERIFY)
      v.w.mergeBoth()
      v.refuses(REVERIFY)
      const open = v.judge(CARRY)
      assert.ok(open.ok && typeof open.value === "string" && /앞 통과를 이어 쓰지 못한다/.test(open.value), JSON.stringify(open))
    }
  })

  test("PR 과 같은 변경이 버전과 함께 기준 브랜치에 먼저 들어오면, 합친 결과가 검증한 내용과 번호만 달라도 다시 검증한다", (t) => {
    const v = versionWorld(t, { mine: skill("0.1.0", "PR", "같은 끝 줄") })
    v.w.base({ [FILE]: skill("0.2.0", "줄 1", "같은 끝 줄") })
    v.refuses(REVERIFY)
  })

  test("PR 이 version 도 바꿨으면 같은 번호든 다른 번호든 다시 검증한다", (t) => {
    const same = versionWorld(t, { mine: skill("0.2.0", "PR") })
    same.w.base({ [FILE]: skill("0.2.0") })
    same.refuses(REVERIFY)
    const other = versionWorld(t, { mine: skill("0.3.0", "PR") })
    other.w.base({ [FILE]: skill("0.2.0") })
    other.refuses(/충돌하는 파일이 있다/)
  })

  test("본문이나 여러 줄 설명, 다른 키 아래의 version, 번호 꼴이 아닌 값은 버전으로 보지 않는다", (t) => {
    const at = (head: string) => (version: string, first?: string) => skill(version, first, undefined, head)
    for (const make of [
      (version: string, first?: string) => `${skill("0.1.0", first)}  version: "${version}"\n`,
      (version: string, first?: string) => `${skill("0.1.0", first)}\n---\nversion: ${version}\n---\n`,
      (version: string, first?: string) => `글\n${skill(version, first)}`,
      at("when: |\n  version: VERSION"),
      at("metadata:\n  note: |\n    version: VERSION"),
      at("engine:\n  version: VERSION"),
      at("metadata:\n  api_version: VERSION"),
      at("metadata:\n  version: vVERSION"),
      at("metadata:\n  version: VERSION # 메모"),
    ]) {
      const v = versionWorld(t, { start: make("0.1.0"), mine: make("0.1.0", "PR") })
      v.w.base({ [FILE]: make("0.2.0") })
      v.refuses(REVERIFY)
    }
    // 앞머리에 version 이 없고 본문에만 있다
    const body = (version: string, first?: string) => `${skill("", first, undefined, "model: y")}version: ${version}\n`
    const only = versionWorld(t, { start: body("0.1.0"), mine: body("0.1.0", "PR") })
    only.w.base({ [FILE]: body("0.2.0") })
    only.refuses(REVERIFY)
    // 값의 따옴표까지 바뀌면 번호만 바뀐 것이 아니다
    const quoted = versionWorld(t)
    quoted.w.base({ [FILE]: skill("0.2.0").replaceAll('"', "") })
    quoted.refuses(REVERIFY)
  })

  test("설명 글 안의 version 줄, 겹친 키, 보통의 여러 줄 꼴이 아닌 앞머리는 버전이라고 확신하지 못해 다시 검증한다", (t) => {
    for (const head of [
      // 리뷰의 재현. 실제 metadata.version 은 2.0.0 이고 바뀐 것은 설명 글이다
      '{\nname: example,\ndescription: "규칙 예시\nversion: VERSION\n설명 끝",\nmetadata: {version: 2.0.0}\n}',
      "metadata:\n  version: VERSION\n  version: 2.0.0",
      // version 꼴의 줄이 하나뿐이어도 중괄호나 닫지 않은 따옴표, 대괄호 안이다
      '{\nname: example,\ndescription: "규칙 예시\nversion: VERSION\n설명 끝"\n}',
      'name: x\ndescription: "규칙 예시\nversion: VERSION\nmodel: y"',
      'metadata:\n  note: "규칙 예시\n  version: VERSION\n  설명 끝"',
      "metadata:\n  tags: [a,\n  version: VERSION,\n  b]",
      'metadata:\n  tags:\n    - "규칙 예시\n  version: VERSION\n    설명 끝"',
      // 다른 자리에 version 이 더 있거나 metadata 가 겹친다
      'version: VERSION\nmetadata: {"version": 2.0.0}',
      "description: |\n  version: 1.0.0 을 쓴다\nmetadata:\n  version: VERSION",
      "metadata:\n  version: VERSION\nmetadata:\n  author: x",
      // 앞머리 전체가 따옴표로 묶인 글 하나다
      "  '\nmetadata:\n  version: VERSION\nmodel: y\n  '",
      // 값이 다음 줄까지 이어진다
      "version: VERSION\n  설명\nname: x",
      "metadata:\n  version: VERSION\n    설명\nname: x",
      // 값이 빈 키의 다음 줄에서 연 따옴표가 맨 왼쪽 줄로 이어진다. 느슨한 YAML 파서는 전체를 description 으로 읽는다
      'name: x\ndescription:\n  "규칙\nversion: VERSION\nmodel: y\n  끝"',
      'name: x\ndescription:\n  "규칙\nmetadata:\n  version: VERSION\nmodel: y\n  끝"',
      'name: x\nmetadata:\n  "규칙\nversion: VERSION\nmodel: y\n  끝"',
      // metadata 가 있어도 version 은 다른 키의 것이다
      "metadata:\n  author: y\nengine: |\n  version: VERSION",
    ]) {
      const make = (version: string, first?: string) => `---\n${head.replace("VERSION", version)}\n---\n\n${guide(first)}`
      const v = versionWorld(t, { start: make("1.0.0"), mine: make("1.0.0", "PR") })
      v.w.base({ [FILE]: make("1.0.1") })
      v.refuses(REVERIFY)
    }
  })

  test("이 저장소의 스킬처럼 여러 줄 설명과 한 줄 값만 있는 앞머리는 버전만 바뀌면 이어 쓴다", (t) => {
    const head = 'name: x\ndescription: |\n  "/x", "x 해 줘" 같은 요청이면 쓴다.\nallowed-tools: [Read, Bash]\nhint: "[PR]"\nmetadata:\n  author: y\n  version: "VERSION"'
    const make = (version: string, first?: string) => `---\n${head.replace("VERSION", version)}\n---\n\n${guide(first)}`
    const v = versionWorld(t, { start: make("1.0.0"), mine: make("1.0.0", "PR") })
    v.w.base({ [FILE]: make("1.0.1") })
    v.passes(true)
  })

  test("SKILL.md 가 아닌 파일은 앞머리의 version 만 바뀌어도 다시 검증한다", (t) => {
    for (const file of ["skills/x/skill.md", "skills/x/MY-SKILL.md", "skills/x/guide.md"]) {
      const v = versionWorld(t, { file })
      v.w.base({ [file]: skill("0.2.0") })
      v.refuses(/다시 검증하도록 정한 경로를 고쳤다/)
    }
  })

  test("버전과 함께 실행 권한이 바뀌면 다시 검증한다", (t) => {
    const v = versionWorld(t)
    v.w.git("checkout", "-q", "main")
    chmodSync(join(v.w.dir, FILE), 0o755)
    v.w.base({ [FILE]: skill("0.2.0") })
    v.refuses(REVERIFY)
  })

  test("PR 이나 기준 브랜치가 SKILL.md 를 새로 만들거나 지웠으면 이어 쓰지 않는다", (t) => {
    const made = world(t)
    const verified = made.commit({ [FILE]: skill() })
    made.base({ [FILE]: skill("0.2.0") })
    const both = made.judge(verified, "main", "", GUARD)
    assert.ok(both.ok && typeof both.value === "string", JSON.stringify(both))
    const removed = world(t)
    removed.base({ [FILE]: skill() })
    removed.merge()
    const gone = removed.commit({ [FILE]: null })
    removed.base({ [FILE]: skill("0.2.0") })
    const got = removed.judge(gone, "main", "", GUARD)
    assert.ok(got.ok && typeof got.value === "string", JSON.stringify(got))
  })

  test("저장소 하위 폴더에서 물어도 답이 같다", (t) => {
    const v = versionWorld(t)
    v.w.base({ [FILE]: skill("0.2.0") })
    v.w.invocationDir = join(v.w.dir, "src")
    v.passes(true)
  })

  test("봇만 바꾼 겹침과 함께 있으면 버전 파일은 봇이 바꿨는지 묻지 않는다", (t) => {
    const v = versionWorld(t)
    const carry = { ...GUARD, botOverlap: { paths: [/^src\/other\.ts$/], bots: ["app/release-bot"] } }
    v.w.base({ [FILE]: skill("0.2.0") })
    v.passes(true, carry)
    assert.deepEqual(v.w.asked, [])
    v.w.git("checkout", "-q", "main")
    const sha = v.w.commit({ "src/other.ts": guide("줄 1", "봇") })
    v.w.git("update-ref", "refs/remotes/origin/main", sha)
    v.w.git("checkout", "-q", "feat")
    v.w.landed.set(sha, { pr: 11, head: sha, opener: "app/release-bot", commits: [{ sha, author: "app/release-bot", committer: "app/release-bot" }] })
    const got = v.judge(carry)
    assert.deepEqual(got.ok && got.value, { base: "main", files: ["src/other.ts", FILE], needsBase: true, botOnly: true, versions: [FILE] }, JSON.stringify(got))
    assert.deepEqual(v.w.asked, [sha])
  })

  // 기준 브랜치에 정한 봇의 커밋을 올린다
  function byBot(w: ReturnType<typeof world>, files: Record<string, string | null>): void {
    w.base(files)
    const sha = w.git("rev-parse", "main")
    w.landed.set(sha, { pr: 11, head: sha, opener: "app/release-bot", commits: [{ sha, author: "app/release-bot", committer: "app/release-bot" }] })
  }

  test("다른 파일과 버전을 모두 봇이 바꿨으면 봇만 바꾼 겹침으로만 답한다", (t) => {
    const v = versionWorld(t)
    byBot(v.w, { [FILE]: skill("0.2.0"), "src/other.ts": guide("줄 1", "봇") })
    const got = v.judge({ ...GUARD, botOverlap: { paths: [/^(?:skills|src)\//], bots: ["app/release-bot"] } })
    assert.deepEqual(got.ok && got.value, { base: "main", files: ["src/other.ts", FILE], needsBase: true, botOnly: true }, JSON.stringify(got))
  })

  test("봇이 버전을 올렸어도 사람이 바꾼 문서가 겹쳤거나 병합이 다시 검증할 경로로 파일을 옮기면 봇만 바꾼 겹침으로 답하지 않는다", (t) => {
    const setup = () => {
      const w = world(t)
      w.base({ [FILE]: skill(), "docs/g.md": guide() })
      w.merge()
      return { w, verified: w.commit({ [FILE]: skill("0.1.0", "PR"), "docs/g.md": guide("PR") }) }
    }
    const human = setup()
    byBot(human.w, { [FILE]: skill("0.2.0") })
    human.w.base({ "docs/g.md": guide("줄 1", "사람") })
    const moved = setup()
    byBot(moved.w, { [FILE]: skill("0.2.0"), "docs/g.md": null, "docs/auth/g.md": guide() })
    for (const [{ w, verified }, paths] of [
      [human, [/^skills\//]],
      [moved, [/^skills\//, /^docs\/auth\//]],
    ] as const) {
      const got = w.judge(verified, "main", "", { paths: [...paths], labels: [], withoutBaseMerge: true, botOverlap: { paths: [/^(?:skills|docs)\//], bots: ["app/release-bot"] } })
      assert.deepEqual(got.ok && got.value, { base: "main", files: [FILE], needsBase: true, withoutBase: w.git("rev-parse", "main"), versions: [FILE] }, JSON.stringify(got))
    }
  })

  test("버전만 바꾼 파일도 봇 예외의 경로에 있으면 봇이 바꿨는지 확인하고, 봇이 아니면 버전 번호만 바뀐 겹침으로 이어 쓴다", (t) => {
    const bot = "app/release-bot"
    for (const opener of [bot, "worker"]) {
      const v = versionWorld(t)
      v.w.base({ [FILE]: skill("0.2.0") })
      const sha = v.w.git("rev-parse", "main")
      v.w.landed.set(sha, { pr: 11, head: sha, opener, commits: [{ sha, author: opener, committer: opener }] })
      const got = v.judge({ ...GUARD, botOverlap: { paths: [/^skills\//], bots: [bot] } })
      assert.deepEqual(got.ok && got.value, { base: "main", files: [FILE], needsBase: true, ...(opener === bot ? { botOnly: true } : { versions: [FILE] }) }, JSON.stringify(got))
    }
  })
})

describe("봇만 바꾼 겹침", () => {
  const BOT = "app/release-bot"
  const FILE = "api/contract.json"
  const LOGIN = "src/auth/login.ts"
  const RULE = { ...CARRY, withoutBaseMerge: true, botOverlap: { paths: [/^api\/contract\.json$/], bots: [BOT] } } as const

  // PR 은 다시 검증할 경로(login.ts)와 계약 파일의 첫 줄을 고쳐 검증을 통과했다
  function botWorld(t: TestContext) {
    const w = world(t)
    w.base({ [FILE]: guide(), [LOGIN]: "1\n", "src/other.ts": guide() })
    w.merge()
    const verified = w.commit({ [FILE]: guide("PR"), [LOGIN]: "PR\n", "src/other.ts": guide("PR") })
    let pr = 10
    return {
      w,
      verified,
      // 기준 브랜치에 PR 하나를 머지한다. merge 면 합치기 커밋, 아니면 squash 다. over 는 GitHub 의 답에서 바꿀 칸, touched 는 들어온 커밋에만 더한 내용이다
      land(
        files: Record<string, string>,
        { merge = false, author = BOT, over = {}, touched = {} }: { merge?: boolean; author?: string; over?: Partial<LandedCommit>; touched?: Record<string, string> } = {},
      ): string {
        w.git("checkout", "-q", "-b", `bot-${++pr}`, "main")
        const head = w.commit(files, "버전")
        w.git("checkout", "-q", "main")
        let sha = w.commit({ ...files, ...touched }, "버전")
        if (merge) {
          sha = w.git("commit-tree", w.git("rev-parse", "HEAD^{tree}"), "-p", w.git("rev-parse", "HEAD^"), "-p", head, "-m", "합친다")
          w.git("checkout", "-q", "feat")
          w.git("update-ref", "refs/heads/main", sha)
        }
        w.git("update-ref", "refs/remotes/origin/main", sha)
        w.git("checkout", "-q", "feat")
        w.landed.set(sha, { pr, head, opener: BOT, commits: [{ sha: head, author, committer: author }], ...over })
        return sha
      },
      judge: (carry: CommitTarget["carry"] = RULE) => w.judge(verified, "main", "", carry),
    }
  }

  const refused = (got: ReturnType<ReturnType<typeof world>["judge"]>, why: RegExp) => {
    assert.ok(got.ok && typeof got.value === "string", JSON.stringify(got))
    assert.match(got.value, why)
    assert.match(got.value, /다시 검증하도록 정한 경로를 고쳤다: src\/auth\/login\.ts/)
  }

  test("정한 파일을 정한 봇의 PR 만 바꿨으면 위험한 경로를 고친 PR 도 이어 쓰고, 예외를 적지 않으면 지금처럼 GitHub 에 묻지 않고 막는다", (t) => {
    for (const merge of [false, true]) {
      const b = botWorld(t)
      b.land({ [FILE]: guide("줄 1", "버전 2") }, { merge })
      b.land({ [FILE]: guide("줄 1", "버전 3") }, { merge })
      b.w.base({ "src/unrelated.ts": "사람\n" })
      const got = b.judge()
      assert.ok(got.ok && got.value !== null && typeof got.value === "object", JSON.stringify(got))
      assert.deepEqual([got.value.botOnly, got.value.files, got.value.withoutBase], [true, [FILE], b.w.git("rev-parse", "main")])
      assert.equal(b.w.asked.length, 2, "겹친 파일을 바꾼 커밋만 묻는다")
      b.w.asked.length = 0
      const off = b.judge({ ...CARRY, withoutBaseMerge: true })
      refused(off, /앞 통과를 이어 쓰지 못한다\. 다시 검증하도록/)
      assert.deepEqual(b.w.asked, [])
    }
  })

  test("겹친 파일이 없으면 GitHub 에 묻지 않는다", (t) => {
    const b = botWorld(t)
    b.w.base({ "src/unrelated.ts": "사람\n" })
    const got = b.judge()
    assert.deepEqual([got.ok && got.value, b.w.asked], [null, []])
  })

  test("봇이 정한 경로 밖의 파일도 겹치게 바꿨으면 GitHub 에 묻지 않고 다시 검증한다", (t) => {
    const b = botWorld(t)
    b.land({ [FILE]: guide("줄 1", "버전 2"), "src/other.ts": guide("줄 1", "봇") })
    refused(b.judge(), /봇이 바꿔도 되는 경로가 아니다: src\/other\.ts/)
    assert.deepEqual(b.w.asked, [])
  })

  test("봇과 사람이 같은 파일을 바꿨으면 순서와 관계없이 다시 검증한다. 사람이 바꾼 것을 되돌렸어도 같다", (t) => {
    const human: Partial<LandedCommit> = { opener: "worker" }
    for (const steps of [
      [
        ["사람", human],
        ["버전 2", {}],
      ],
      [
        ["버전 2", {}],
        ["사람", human],
      ],
      [
        ["사람", human],
        ["줄 12", human],
        ["버전 2", {}],
      ],
    ] as [string, Partial<LandedCommit>][][]) {
      const b = botWorld(t)
      for (const [last, over] of steps) b.land({ [FILE]: guide("줄 1", last) }, { over })
      refused(b.judge(), /연 계정\(worker\)이 정한 봇이 아니다/)
    }
  })

  test("봇 이름만 흉내 낸 커밋, 직접 push 한 커밋, 여러 커밋이 든 PR, 계정을 읽지 못한 커밋은 다시 검증한다", (t) => {
    const forged = botWorld(t)
    forged.land({ [FILE]: guide("줄 1", "버전 2") }, { author: "worker" })
    refused(forged.judge(), /커밋을 다른 계정\(worker\)이 만들었다/)

    const pushed = botWorld(t)
    pushed.w.base({ [FILE]: guide("줄 1", "버전 2") })
    refused(pushed.judge(), /넣은 PR 을 확인하지 못했다: 머지된 PR 이 없다/)

    const many = botWorld(t)
    const row = { sha: "c".repeat(40), author: BOT, committer: BOT }
    many.land({ [FILE]: guide("줄 1", "버전 2") }, { over: { commits: [row, row] } })
    refused(many.judge(), /커밋이 여럿이다/)
  })

  test("봇의 PR 을 합치는 커밋에 봇의 커밋에 없던 변경이 들었으면 다시 검증한다", (t) => {
    for (const merge of [false, true]) {
      const b = botWorld(t)
      b.land({ [FILE]: guide("줄 1", "버전 2") }, { merge, touched: { [FILE]: guide("줄 1", "버전 2").replace("줄 9", "사람") } })
      refused(b.judge(), /든 변경이 PR #11 의 커밋과 다르다: api\/contract\.json/)
    }
  })

  test("봇만 바꿨어도 PR 과 충돌하거나 PR 의 줄이 검증한 때와 달라지면 GitHub 에 묻지 않고 다시 검증한다", (t) => {
    for (const [text, expected] of [
      [guide("버전 2"), /충돌하는 파일이 있다/],
      [guide("PR", "버전 2"), /합친 결과에서 PR 이 바꾸는 파일이 검증한 때와 다르다/],
    ] as const) {
      const b = botWorld(t)
      b.land({ [FILE]: text })
      const got = b.judge()
      assert.ok(got.ok && typeof got.value === "string" && expected.test(got.value), JSON.stringify(got))
      assert.deepEqual(b.w.asked, [])
    }
  })

  test("병합이 PR 의 문서를 다시 검증할 경로로 옮기면 봇만 겹쳐도 다시 검증한다", (t) => {
    const w = world(t)
    w.base({ [FILE]: guide(), "docs/a.md": guide() })
    w.merge()
    const verified = w.commit({ [FILE]: guide("PR"), "docs/a.md": guide("PR") })
    w.base({ "docs/a.md": null, "docs/auth/a.md": guide() })
    const carry = { ...RULE, paths: [/^docs\/auth\//], labels: [] }
    w.base({ [FILE]: guide("줄 1", "버전 2") })
    const got = w.judge(verified, "main", "", carry)
    assert.ok(got.ok && typeof got.value === "string" && /앞 통과를 이어 쓰지 못한다\. 다시 검증하도록 정한 경로를 고쳤다: docs\/auth\/a\.md/.test(got.value), JSON.stringify(got))
    assert.deepEqual(w.asked, [])
  })

  test("PR 이 기준 브랜치가 아닌 브랜치에서 갈라져 공통 조상이 첫 부모 이력에 없으면 GitHub 에 묻지 않고 다시 검증한다", (t) => {
    const w = world(t)
    w.base({ [FILE]: guide(), [LOGIN]: "1\n" })
    w.git("checkout", "-q", "-b", "side", "main")
    const side = w.commit({ "src/side.ts": "옆\n" })
    w.git("checkout", "-q", "main")
    w.commit({ "src/main.ts": "기준\n" })
    w.git("merge", "-q", "--no-ff", "-m", "side 를 합친다", "side")
    w.git("update-ref", "refs/heads/feat", side)
    w.git("checkout", "-q", "feat")
    const verified = w.commit({ [FILE]: guide("PR"), [LOGIN]: "PR\n" })
    w.base({ [FILE]: guide("줄 1", "버전 2") })
    refused(w.judge(verified, "main", "", RULE), /공통 조상이 기준 브랜치의 첫 부모 이력에 없다/)
    assert.deepEqual(w.asked, [])
  })

  test("라벨 설정만 있으면 막지 않고, 봇만 바꿨는지와 아닌 이유를 답에 적는다", (t) => {
    const carry = { ...RULE, paths: [/^none$/], labels: ["security"] }
    const bot = botWorld(t)
    bot.land({ [FILE]: guide("줄 1", "버전 2") })
    const passed = bot.judge(carry)
    assert.ok(passed.ok && passed.value !== null && typeof passed.value === "object" && passed.value.botOnly, JSON.stringify(passed))
    const human = botWorld(t)
    human.land({ [FILE]: guide("줄 1", "사람") }, { over: { opener: "worker" } })
    const got = human.judge(carry)
    assert.ok(got.ok && got.value !== null && typeof got.value === "object", JSON.stringify(got))
    assert.deepEqual([got.value.botOnly, /정한 봇이 아니다/.test(got.value.botRefused ?? "")], [undefined, true])
  })
})
