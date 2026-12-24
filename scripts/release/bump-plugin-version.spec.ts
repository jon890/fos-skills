// 플러그인 version 자동 상향 명령(scripts/bump-plugin-version)의 명령 경계 테스트.
// 메모리 Git 을 넣어 --base --head --date 로 진입 함수를 부르고 stdout, stderr 의 경고, 바뀐 파일, 종료 코드를 본다.
// main push 에서만 도는 workflow 의 명령이라 PR CI 로 실제 동작을 보지 못한다. 그래서 사례를 넉넉히 둔다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import { withGitExec, type GitExec } from "../../modules/kit/git-exec.ts"
import { captureOutput } from "../../modules/testkit/capture.ts"
import { MemoryGit } from "../../modules/testkit/git-memory.ts"
import { tempDir } from "../../modules/testkit/temp.ts"
import { main } from "./bump-plugin-version.ts"

const MANIFEST = '{\n  "name": "demo",\n  "version": "0.21.0",\n  "skills": ["./orch"]\n}\n'
const SKILL_LOG = "# CHANGELOG: orch\n\n## 5.15.0 (2026-11-01)\n\n- 앞 변경\n"
const SKILL_MD = '---\nname: orch\nmetadata:\n  version: "5.15.0"\n---\n'
const ZERO = "0".repeat(40)

type Repo = { root: string; base: string; memory: MemoryGit; gitOutput?: (args: string[]) => string | undefined }

function git(r: Repo, args: string[]): string {
  const result = r.memory.run(args, { cwd: r.root })
  assert.equal(result.code, 0, result.stderr)
  return result.stdout.trimEnd()
}

function write(root: string, path: string, text: string): void {
  const target = join(root, path)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, text)
}

function read(root: string, path: string): string {
  return readFileSync(join(root, path), "utf8")
}

function commit(r: Repo, subject: string): string {
  git(r, ["add", "-A"])
  git(r, ["commit", "-q", "-m", subject])
  return git(r, ["rev-parse", "HEAD"])
}

function repo(t: { after(fn: () => void): void }): Repo {
  const root = tempDir("bump-", t)
  const r = { root, base: "", memory: new MemoryGit() }
  git(r, ["init", "-q", "-b", "main"])
  write(root, ".claude-plugin/plugin.json", MANIFEST)
  write(root, "skills/orch/CHANGELOG.md", SKILL_LOG)
  write(root, "skills/orch/SKILL.md", SKILL_MD)
  r.base = commit(r, "init")
  return r
}

function bump(r: Repo, args: string[]) {
  const log: GitExec = (args, { cwd }) => {
    assert.deepEqual(args, ["log", "--reverse", "--first-parent", "-m", "--diff-filter=A", "--name-only", "--format=", "--", "skills", "export-only-skills", "extensions"])
    assert.equal(cwd, r.root)
    // 가짜 Git 은 첫 부모 로그에 있는 머지 커밋도 첫 부모와 대조한다.
    return r.memory.run(
      args.filter((arg) => arg !== "-m"),
      { cwd },
    )
  }
  const readGit = (args: string[]) => {
    const fixture = r.gitOutput?.(args)
    if (fixture !== undefined) return fixture
    // 이름 바꿈을 다루는 시나리오는 별도 Git 출력을 넣는다.
    const result = r.memory.run(
      args.filter((arg) => arg !== "--find-renames"),
      { cwd: r.root },
    )
    assert.notEqual(result.code, 129, result.stderr)
    if (result.code !== 0) throw new Error(result.stderr)
    return result.stdout
  }
  const { result: code, stdout, stderr } = captureOutput(() => withGitExec(log, () => main(args, r.root, readGit)))
  return { code, stdout, stderr }
}

function run(r: Repo, head: string, date = "2026-11-02") {
  return bump(r, ["--base", r.base, "--head", head, "--date", date])
}

function version(root: string): string {
  return JSON.parse(read(root, ".claude-plugin/plugin.json")).version
}

describe("bump-plugin-version 등급", () => {
  test("새 스킬 버전 절은 minor 다. 플러그인 기록은 만들지 않고 plugin.json 은 version 줄만 바뀐다", (t) => {
    const r = repo(t)
    write(r.root, "skills/orch/CHANGELOG.md", SKILL_LOG.replace("## 5.15.0", "## 5.16.0 (2026-11-02)\n\n- 새 기능\n\n## 5.15.0"))
    const done = run(r, commit(r, "Merge pull request #286 from jon890/feat/x"))
    assert.equal(done.code, 0, done.stderr)
    assert.equal(done.stdout, "0.22.0\n")
    assert.equal(read(r.root, ".claude-plugin/plugin.json"), MANIFEST.replace("0.21.0", "0.22.0"))
    assert.ok(!existsSync(join(r.root, ".claude-plugin/CHANGELOG.md")))
  })

  test("CHANGELOG 를 옮기면 옛 절을 새 절로 보지 않고 patch 다", (t) => {
    const r = repo(t)
    const from = "skills/orch/CHANGELOG.md"
    const to = "orch/CHANGELOG.md"
    for (const name of ["CHANGELOG.md", "SKILL.md"]) git(r, ["mv", `skills/orch/${name}`, `orch/${name}`])
    const head = commit(r, "refactor: move skill")
    r.gitOutput = (args) => {
      if (args[1] === "--name-only") {
        assert.deepEqual(args, ["diff", "--name-only", r.base, head])
        return `${to}\norch/SKILL.md\n`
      }
      if (args[1] === "--name-status") {
        assert.deepEqual(args, ["diff", "--name-status", "--find-renames", r.base, head])
        return `R100\t${from}\t${to}\n`
      }
      if (args[1] === "--find-renames") {
        assert.deepEqual(args, ["diff", "--find-renames", "-U0", r.base, head, "--", from, to])
        return `diff --git a/${from} b/${to}\nsimilarity index 100%\nrename from ${from}\nrename to ${to}\n`
      }
    }
    const done = run(r, head)
    assert.equal(done.stdout, "0.21.1\n")
  })

  test("호환성 줄은 minor 다", (t) => {
    const r = repo(t)
    write(r.root, "skills/orch/CHANGELOG.md", SKILL_LOG + "- 호환성: 단계가 바뀐다\n")
    const done = run(r, commit(r, "feat(orch): 단계를 바꾼다 (#287)"))
    assert.equal(done.stdout, "0.22.0\n")
  })

  test("스킬 버전이 없는 변경은 patch 다", (t) => {
    const r = repo(t)
    write(r.root, "docs/flow.md", "흐름\n")
    write(r.root, "scripts/x.txt", "1\n")
    const done = run(r, commit(r, "docs: 흐름을 고친다 (#288)"))
    assert.equal(done.stdout, "0.21.1\n")
    assert.equal(read(r.root, "skills/orch/SKILL.md"), SKILL_MD)
    assert.equal(read(r.root, "skills/orch/CHANGELOG.md"), SKILL_LOG)
  })

  test("절을 지우기만 한 변경은 patch 다", (t) => {
    const r = repo(t)
    write(r.root, "skills/orch/CHANGELOG.md", SKILL_LOG + "\n## 5.14.0 (2026-10-30)\n\n- 호환성: 더 앞 변경\n")
    const base = commit(r, "긴 기록")
    write(r.root, "skills/orch/CHANGELOG.md", SKILL_LOG)
    assert.equal(run({ ...r, base }, commit(r, "chore: 기록을 줄인다")).stdout, "0.21.1\n")
  })
})

describe("bump-plugin-version 을 건너뛰는 경우", () => {
  test("직접 올린 version 은 skip 이고 파일을 그대로 둔다", (t) => {
    const r = repo(t)
    write(r.root, ".claude-plugin/plugin.json", MANIFEST.replace("0.21.0", "2.0.0"))
    write(r.root, "docs/flow.md", "흐름\n")
    const done = run(r, commit(r, "chore: 직접 올린다"))
    assert.equal(done.code, 0)
    assert.equal(done.stdout, "skip: 이번 변경이 version 을 이미 바꿨어요\n")
    assert.equal(version(r.root), "2.0.0")
  })

  test("plugin.json 의 다른 칸만 바뀌면 skip 이다", (t) => {
    const r = repo(t)
    write(r.root, ".claude-plugin/plugin.json", MANIFEST.replace("demo", "demo2"))
    const done = run(r, commit(r, "chore: 이름만"))
    assert.equal(done.stdout, "skip: 플러그인 버전 파일 말고 바뀐 것이 없어요\n")
    assert.equal(version(r.root), "0.21.0")
  })

  test("앞 실행이 처리한 조각을 더한 범위는 다시 올리지 않는다", (t) => {
    const r = repo(t)
    write(r.root, "skills/orch/changes/a.minor.md", "- 하나\n")
    const head = commit(r, "add fragment")
    git(r, ["rm", "-q", "skills/orch/changes/a.minor.md"])
    commit(r, "bot: processed")
    assert.match(run(r, head).stdout, /^skip:/)
    assert.equal(version(r.root), "0.21.0")
  })

  test("직접 올린 version 이어도 조각은 적용한다", (t) => {
    const r = repo(t)
    write(r.root, ".claude-plugin/plugin.json", MANIFEST.replace("0.21.0", "2.0.0"))
    write(r.root, "skills/orch/changes/a.minor.md", "- 하나\n")
    const done = run(r, commit(r, "chore: 직접 올린다"))
    assert.match(done.stdout, /^skip:/)
    assert.equal(version(r.root), "2.0.0")
    assert.ok(read(r.root, "skills/orch/CHANGELOG.md").startsWith("# CHANGELOG: orch\n\n## 5.16.0 (2026-11-02)\n\n- 하나\n\n## 5.15.0"))
  })
})

describe("bump-plugin-version 의 base", () => {
  for (const [name, base] of [
    ["0 40개", ZERO],
    ["빈 문자열", ""],
  ]) {
    test(`base 가 ${name}이면 head 의 부모를 쓴다`, (t) => {
      const r = repo(t)
      write(r.root, "docs/a.md", "a\n")
      const head = commit(r, "docs: a")
      const done = bump(r, ["--base", base, "--head", head, "--date", "2026-11-02"])
      assert.equal(done.stdout, "0.21.1\n", done.stderr)
    })
  }

  test("--base 를 주지 않아도 head 의 부모를 쓴다", (t) => {
    const r = repo(t)
    write(r.root, "docs/a.md", "a\n")
    commit(r, "docs: a")
    assert.equal(bump(r, ["--date", "2026-11-02"]).stdout, "0.21.1\n")
  })
})

describe("bump-plugin-version 의 변경 이력 조각", () => {
  test("minor 조각은 스킬과 플러그인의 minor 를 올린다", (t) => {
    const r = repo(t)
    write(r.root, "skills/orch/changes/add-queue.minor.md", "- 큐를 더했다\n")
    write(r.root, "skills/orch/SKILL.md", SKILL_MD + "본문\n")
    const done = run(r, commit(r, "Merge pull request #290 from jon890/feat/x"))
    assert.equal(done.stdout, "0.22.0\n")
    assert.equal(done.stderr, "")
    assert.equal(read(r.root, "skills/orch/SKILL.md"), SKILL_MD.replace("5.15.0", "5.16.0") + "본문\n")
    assert.equal(read(r.root, "skills/orch/CHANGELOG.md"), SKILL_LOG.replace("## 5.15.0", "## 5.16.0 (2026-11-02)\n\n- 큐를 더했다\n\n## 5.15.0"))
    assert.ok(!existsSync(join(r.root, "skills/orch/changes")))
  })

  test("patch 조각은 지우기만 하고 플러그인만 patch 로 올린다", (t) => {
    const r = repo(t)
    write(r.root, "skills/orch/changes/fix-typo.patch.md", "- 문구를 고쳤다\n")
    write(r.root, "skills/orch/a.txt", "고침\n")
    const done = run(r, commit(r, "Merge pull request #290 from jon890/fix/x"))
    assert.equal(done.code, 0)
    assert.equal(done.stdout, "0.21.1\n")
    assert.equal(done.stderr, "")
    assert.equal(read(r.root, "skills/orch/SKILL.md"), SKILL_MD)
    assert.equal(read(r.root, "skills/orch/CHANGELOG.md"), SKILL_LOG)
    assert.ok(!existsSync(join(r.root, "skills/orch/changes")))
  })

  test("앞 실행이 남긴 patch 조각만 있어도 플러그인을 patch 로 올린다", (t) => {
    const r = repo(t)
    write(r.root, "skills/orch/changes/fix-typo.patch.md", "- 문구를 고쳤다\n")
    assert.equal(run(r, commit(r, "fix: 문구")).stdout, "0.21.1\n")
    assert.ok(!existsSync(join(r.root, "skills/orch/changes")))
  })

  test("20개를 넘는 기록에 조각이 들어오면 가장 오래된 절을 지운다", (t) => {
    const r = repo(t)
    const sections = Array.from({ length: 20 }, (_, n) => `## 5.${15 - n + 10}.0 (2026-11-01)\n\n- 변경 ${n}\n`)
    write(r.root, "skills/orch/CHANGELOG.md", `# CHANGELOG: orch\n\n${sections.join("\n")}`)
    write(r.root, "skills/orch/SKILL.md", SKILL_MD.replace("5.15.0", "5.25.3"))
    const base = commit(r, "긴 기록")
    write(r.root, "skills/orch/changes/a.minor.md", "- 새 기능\n")
    assert.equal(run({ ...r, base }, commit(r, "feat: a")).stdout, "0.22.0\n")
    assert.equal(read(r.root, "skills/orch/CHANGELOG.md"), `# CHANGELOG: orch\n\n## 5.26.0 (2026-11-02)\n\n- 새 기능\n\n${sections.slice(0, 19).join("\n")}`)
  })

  test("호환성 minor 조각은 스킬의 minor 와 플러그인의 minor 를 올린다", (t) => {
    const r = repo(t)
    write(r.root, "skills/orch/CHANGELOG.md", SKILL_LOG.replace("5.15.0", "0.6.1"))
    write(r.root, "skills/orch/SKILL.md", SKILL_MD.replace("5.15.0", "0.6.1"))
    const base = commit(r, "0.x skill")
    write(r.root, "skills/orch/changes/remove-option.minor.md", "- 호환성: 옛 옵션을 지웠다\n")
    const done = run({ ...r, base }, commit(r, "feat: remove option"))
    assert.equal(done.stdout, "0.22.0\n", done.stderr)
    assert.equal(read(r.root, "skills/orch/SKILL.md"), SKILL_MD.replace("5.15.0", "0.7.0"))
    assert.match(read(r.root, "skills/orch/CHANGELOG.md"), /- 호환성: 옛 옵션을 지웠다/)
  })

  test("조각과 직접 더한 절이 섞여도 플러그인은 한 번 올린다", (t) => {
    const r = repo(t)
    write(r.root, "skills/orch/changes/a.minor.md", "- 새 기능\n")
    write(r.root, "skills/plan/CHANGELOG.md", "# CHANGELOG: plan\n\n## 6.0.0 (2026-11-02)\n\n- 호환성: 단계가 바뀐다\n")
    assert.equal(run(r, commit(r, "feat: 섞인 변경 (#291)")).stdout, "0.22.0\n")
  })

  test("minor 조각 둘과 patch 조각은 스킬을 두 번, 플러그인을 한 번 올린다", (t) => {
    const r = repo(t)
    write(r.root, "skills/orch/changes/z.minor.md", "- 하나\n")
    commit(r, "feat: z (#293)")
    write(r.root, "skills/orch/changes/b.patch.md", "- 고침\n")
    commit(r, "fix: b (#294)")
    write(r.root, "skills/orch/changes/a.minor.md", "- 둘\n")
    assert.equal(run(r, commit(r, "feat: a (#295)")).stdout, "0.22.0\n")
    assert.equal(read(r.root, "skills/orch/CHANGELOG.md"), SKILL_LOG.replace("## 5.15.0", "## 5.17.0 (2026-11-02)\n\n- 둘\n\n## 5.16.0 (2026-11-02)\n\n- 하나\n\n## 5.15.0"))
    assert.equal(read(r.root, "skills/orch/SKILL.md"), SKILL_MD.replace("5.15.0", "5.17.0"))
    assert.ok(!existsSync(join(r.root, "skills/orch/changes")))
  })

  test("머지 커밋 범위를 끝까지 처리한다", (t) => {
    const r = repo(t)
    git(r, ["checkout", "-q", "-b", "feature"])
    write(r.root, "skills/orch/changes/a.minor.md", "- 하나\n")
    commit(r, "feat: a")
    git(r, ["checkout", "-q", "main"])
    git(r, ["merge", "-q", "--no-ff", "-m", "Merge pull request #295 from jon890/feature", "feature"])
    const done = run(r, git(r, ["rev-parse", "HEAD"]), "2026-11-04")
    assert.equal(done.stdout, "0.22.0\n")
    assert.ok(read(r.root, "skills/orch/CHANGELOG.md").includes("## 5.16.0 (2026-11-04)\n\n- 하나\n"))
  })

  test("틀린 조각은 남기고 stderr 에 경고를 내며 플러그인은 patch 다", (t) => {
    const r = repo(t)
    write(r.root, "skills/orch/changes/bad.md", "- 하나\n")
    write(r.root, "docs/a.md", "a\n")
    const done = run(r, commit(r, "docs: a (#292)"))
    assert.equal(done.code, 0)
    assert.equal(done.stdout, "0.21.1\n")
    assert.match(done.stderr, /^경고: skills\/orch\/changes\/bad\.md: 이름이 /m)
    assert.ok(existsSync(join(r.root, "skills/orch/changes/bad.md")))
  })
})

describe("bump-plugin-version 의 옵션과 종료 코드", () => {
  test("긴 옵션의 고유 접두와 --이름=값 을 받는다", (t) => {
    const r = repo(t)
    write(r.root, "docs/a.md", "a\n")
    write(r.root, "skills/orch/changes/a.minor.md", "- 하나\n")
    const head = commit(r, "docs: a")
    const done = bump(r, [`--ba=${r.base}`, "--hea", head, "--da", "2026-11-03"])
    assert.equal(done.stdout, "0.22.0\n", done.stderr)
    assert.ok(read(r.root, "skills/orch/CHANGELOG.md").includes("## 5.16.0 (2026-11-03)"))
  })

  for (const args of [["--he", "HEAD"], ["--nope"], ["--date"], ["extra"]]) {
    test(`사용법 오류 ${args.join(" ")} 는 종료 코드 2 이고 파일을 바꾸지 않는다`, (t) => {
      const r = repo(t)
      const done = bump(r, args)
      assert.equal(done.code, 2, done.stderr)
      assert.equal(done.stdout, "")
      assert.equal(read(r.root, ".claude-plugin/plugin.json"), MANIFEST)
    })
  }

  test("--help 는 0 이다", (t) => {
    assert.equal(bump(repo(t), ["--help"]).code, 0)
  })

  test("--head 를 주지 않으면 HEAD 다", (t) => {
    const r = repo(t)
    write(r.root, "docs/a.md", "a\n")
    commit(r, "docs: a")
    assert.equal(bump(r, ["--base", r.base, "--date", "2026-11-02"]).stdout, "0.21.1\n")
  })

  test("plugin.json 의 version 이 X.Y.Z 가 아니면 1 이고 이유를 stderr 에 낸다", (t) => {
    const r = repo(t)
    write(r.root, ".claude-plugin/plugin.json", MANIFEST.replace("0.21.0", "0.21"))
    commit(r, "chore: 틀린 version")
    write(r.root, "docs/a.md", "a\n")
    const head = commit(r, "docs: a")
    write(r.root, "skills/orch/changes/a.minor.md", "- 하나\n")
    const done = bump(r, ["--head", head, "--date", "2026-11-02"])
    assert.equal(done.code, 1)
    assert.equal(done.stdout, "")
    assert.match(done.stderr, /version 이 X\.Y\.Z 가 아니에요/)
    // 조각 적용은 version 검사보다 먼저 돈다
    assert.ok(!existsSync(join(r.root, "skills/orch/changes/a.minor.md")))
  })

  for (const [name, manifest] of [
    ["X.Y.Z 가 아닌 값으로 바꾸면", MANIFEST.replace("0.21.0", "0.22")],
    ["지우면", MANIFEST.replace('  "version": "0.21.0",\n', "")],
    ["읽을 수 없게 plugin.json 을 깨면", MANIFEST.slice(0, -3)],
  ]) {
    test(`이번 변경이 version 을 ${name} 건너뛰지 않고 1 이다`, (t) => {
      const r = repo(t)
      write(r.root, ".claude-plugin/plugin.json", manifest)
      const done = run(r, commit(r, "chore: 틀린 version"))
      assert.equal(done.code, 1, done.stdout)
      assert.equal(done.stdout, "")
      assert.match(done.stderr, /version 이 X\.Y\.Z 가 아니에요/)
    })
  }
})
