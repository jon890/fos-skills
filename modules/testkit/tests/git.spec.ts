import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"
import { orphanGit } from "../../../skills/orch/tests/fixtures/orphan-git.ts"
import { GIT_CONFIG_FILE, gitEnv } from "../git-config.ts"
import { MemoryGit } from "../git-memory.ts"
import { copyRepo, git, templateRepo } from "../git.ts"
import { tempDir } from "../temp.ts"
import { CASES, Pair, type RealGit } from "./git-memory-cases.ts"

describe("git 도우미", () => {
  it("gitEnv 아래 커밋의 작성자가 testkit 값이다", () => {
    const { dir } = copyRepo(join(tempDir(), "r"))
    git(dir, ["commit", "-q", "--allow-empty", "-m", "x"])
    assert.equal(git(dir, ["log", "-1", "--format=%an%n%ae"]), "t\nt@example.com")
  })

  it("base env 의 전역 설정을 덮어 무시한다", () => {
    const root = tempDir()
    const cfg = join(root, "gitconfig")
    writeFileSync(cfg, "[user]\n\tname = leak\n")
    const env = gitEnv({ ...process.env, GIT_CONFIG_GLOBAL: cfg })
    assert.equal(env.GIT_CONFIG_GLOBAL, GIT_CONFIG_FILE)
    const { dir } = copyRepo(join(root, "r"))
    assert.throws(() => git(dir, ["config", "user.name"], env), /실패 \(종료 1\)/)
  })

  it("gitEnv 아래 commit 과 push 받는 쪽 모두 자동 정리를 백그라운드로 돌리지 않는다", () => {
    const root = tempDir()
    const { dir, origin } = copyRepo(join(root, "r"))
    // 두 저장소에 자동 정리가 할 일을 만든다. pack 이 둘이 되면 repack 을 돌린다. strategy 는 새 git 도 gc 를 고르게 한다
    for (const repo of [dir, origin]) {
      git(repo, ["config", "gc.autoPackLimit", "1"])
      git(repo, ["config", "maintenance.strategy", "gc"])
      git(repo, ["repack", "-q"])
    }
    git(origin, ["config", "receive.unpackLimit", "1"])
    git(dir, ["commit", "-q", "--allow-empty", "-m", "a"])
    git(dir, ["repack", "-q"])
    const trace = join(root, "trace.json")
    const env: NodeJS.ProcessEnv = { ...gitEnv(), GIT_TRACE2_EVENT: trace }
    // git 훅이나 alias 에서 띄우면 물려받는다. 남으면 아래에서 맨 위 git 의 sid 를 가리지 못한다
    delete env.GIT_TRACE2_PARENT_SID
    git(dir, ["commit", "-q", "--allow-empty", "-m", "x"], env)
    git(dir, ["push", "-q", "origin", "main"], env)
    // 로컬 push 는 receive-pack 의 환경에서 GIT_CONFIG_COUNT 를 지워 그 방식으로는 받는 쪽에 닿지 않았다
    // 백그라운드로 가는 정리는 앞 프로세스가 먼저 끝나고 남은 쪽이 repack 을 띄운다. git 버전마다 넘기는 옵션이 달라 이 순서를 본다
    const commands = new Map<string, string>()
    const exited = new Set<string>()
    const repacked = new Set<string>()
    for (const line of readFileSync(trace, "utf8").split("\n").filter(Boolean)) {
      const e = JSON.parse(line) as { event: string; sid: string; argv?: string[] }
      // sid 는 부모부터 자신까지를 `/` 로 잇는다
      const chain = e.sid.split("/")
      if (e.event === "start" && chain.length === 1) commands.set(e.sid, e.argv![1])
      if (e.event === "exit") exited.add(e.sid)
      if (e.event !== "child_start" || e.argv?.[1] !== "repack") continue
      const gone = chain.map((_, i) => chain.slice(0, i + 1).join("/")).filter((sid) => exited.has(sid))
      assert.deepEqual(gone, [], `repack 보다 먼저 끝난 프로세스가 있다: ${line}`)
      repacked.add(commands.get(chain[0])!)
    }
    assert.deepEqual([...repacked], ["commit", "push"])
  })

  it("호출자가 넘긴 GIT_CONFIG_COUNT 설정을 그대로 둔다", () => {
    const { dir } = copyRepo(join(tempDir(), "r"))
    const env = gitEnv({ ...process.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "x.y", GIT_CONFIG_VALUE_0: "z" })
    assert.equal(git(dir, ["config", "--get", "x.y"], env), "z")
  })

  it("git 훅에서 물려받은 저장소 위치가 있어도 cwd 의 저장소에 커밋한다", () => {
    const root = tempDir()
    const outer = copyRepo(join(root, "outer")).dir
    const { dir } = copyRepo(join(root, "r"))
    const inherited = { ...process.env, GIT_DIR: join(outer, ".git"), GIT_WORK_TREE: outer, GIT_INDEX_FILE: join(outer, ".git", "index"), GIT_PREFIX: "" }
    git(dir, ["commit", "-q", "--allow-empty", "-m", "x"], gitEnv(inherited))
    assert.equal(git(outer, ["log", "-1", "--format=%s"]), "init")
    assert.equal(git(dir, ["log", "-1", "--format=%s"]), "x")
  })

  it("ceiling 을 주면 GIT_CEILING_DIRECTORIES 를 건다", () => {
    assert.equal(gitEnv({}, { ceiling: "/x" }).GIT_CEILING_DIRECTORIES, "/x")
    assert.equal(gitEnv({}).GIT_CEILING_DIRECTORIES, undefined)
  })

  it("templateRepo 는 같은 값을 돌려준다", () => {
    assert.equal(templateRepo(), templateRepo())
  })

  it("copyRepo 두 번이 서로 다른 origin 을 가리키고 push 는 자기 origin 에만 들어간다", () => {
    const root = tempDir()
    const a = copyRepo(join(root, "a"))
    const b = copyRepo(join(root, "b"))
    assert.notEqual(a.origin, b.origin)
    assert.equal(git(a.dir, ["remote", "get-url", "origin"]), a.origin)
    git(a.dir, ["commit", "-q", "--allow-empty", "-m", "only-a"])
    git(a.dir, ["push", "-q", "origin", "main"])
    assert.match(git(a.origin, ["log", "-1", "--format=%s", "main"]), /only-a/)
    assert.equal(git(b.origin, ["log", "-1", "--format=%s", "main"]), "init")
  })

  it("실패한 명령은 stderr 를 담아 던진다", () => {
    const { dir } = copyRepo(join(tempDir(), "r"))
    assert.throws(() => git(dir, ["rev-parse", "--verify", "nope"]), /nope/)
  })
})

// orch 의 무시 파일 분류가 기대는 `check-ignore` 의 답이다. 0 은 무시한다, 1 은 무시하지 않는다.
// 줄마다 [.git/info/exclude 의 규칙, `build/` 로 물은 답, `build` 로 물은 답]
const CHECK_IGNORE = [
  ["build/*", 0, 1],
  ["build/**", 0, 1],
  ["build/", 0, 0],
  ["build", 0, 0],
] as const

function prepare(dir: string, rule: string): void {
  writeFileSync(join(dir, ".git", "info", "exclude"), `${rule}\n`)
  mkdirSync(join(dir, "build"), { recursive: true })
  writeFileSync(join(dir, "build", ".env"), "x")
}

describe("무시 폴더를 묻는 check-ignore 의 답", () => {
  const exit = (dir: string, asked: string): number => {
    try {
      git(dir, ["check-ignore", "-q", asked])
      return 0
    } catch (e) {
      return Number(/종료 (\d+)/.exec((e as Error).message)?.[1])
    }
  }

  for (const [rule, slashed, bare] of CHECK_IGNORE) {
    it(`실제 git 은 규칙 ${rule} 에서 build/ 는 ${slashed}, build 는 ${bare} 로 답한다`, () => {
      const { dir } = copyRepo(join(tempDir(), "r"))
      prepare(dir, rule)
      assert.deepEqual([exit(dir, "build/"), exit(dir, "build")], [slashed, bare])
    })

    it(`orch 의 메모리 git 가짜도 규칙 ${rule} 에서 실제 git 과 같이 답한다`, () => {
      const dir = tempDir("check-ignore-")
      const fake = new MemoryGit()
      orphanGit(fake)
      fake.run(["init", "-b", "main"], { cwd: dir })
      prepare(dir, rule)
      assert.deepEqual(
        ["build/", "build"].map((asked) => fake.run(["check-ignore", "-q", asked], { cwd: dir }).code),
        [slashed, bare],
      )
    })
  }
})

// 메모리 가짜가 실제 git 과 다르게 답하던 동작을 지금 설치된 git 과 나란히 돌려 견준다. 시나리오와 이유는 git-memory-cases.ts 에 있다
describe("실제 git 과 메모리 가짜의 답", () => {
  const base = { ...gitEnv(), LC_ALL: "C" }
  const real: RealGit = (args, call) => {
    const done = spawnSync("git", args, { cwd: call.cwd, env: { ...base, ...call.env }, encoding: "utf8", input: call.input })
    return { code: done.status ?? 1, stdout: done.stdout, stderr: done.stderr }
  }
  for (const { name, run } of CASES) it(name, () => run(new Pair(real)))
})
