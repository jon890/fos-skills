import assert from "node:assert/strict"
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import { captureOutput } from "../../modules/testkit/capture.ts"
import { useSpawn } from "../lib/spawn.ts"
import { RETIRED_SKILLS as retiredNames, run as runExport, SHARED_SKILLS as sharedNames } from "./export-to-team.ts"
import { ExportGit } from "./tests/export-git.ts"
import { tempDir } from "../../modules/testkit/temp.ts"
import { EXPORT_RECORD, fileContent, hashSnapshot, IMPORT_RECORD, type Snapshot } from "./team-skill-content.ts"
import { copyFromRepo, REPO_ROOT } from "../lib/boundary.ts"

const SCRIPT = "scripts/team-export/export-to-team.ts"
const memory = new ExportGit()
const git = memory.git

const EXPORT_ONLY = new Set(["content-preview", "korean-check"])

type Env = { repo: string; team: string; sha: string; skill: string }

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

function setup(t: { after(fn: () => void): void }, record = true): Env {
  const root = tempDir("export-team-", t)
  const repo = join(root, "source")
  const team = join(root, "team")
  const remote = join(root, "team.git")
  mkdirSync(join(team, "skills"), { recursive: true })
  git(root, ["init", "-q", "--bare", "-b", "main", remote])
  git(team, ["init", "-q", "-b", "main"])
  git(team, ["remote", "add", "origin", remote])
  write(join(team, "skills", ".keep"), "")
  publishTeam({ team })
  for (const dir of sharedNames) write(join(repo, dir, "NOTE.md"), "committed\n")
  git(repo, ["init", "-q", "-b", "main"])
  const e = { repo, team, sha: "", skill: sharedNames[0] }
  publishSource(e)
  if (record) acknowledge(e)
  e.sha = git(repo, ["rev-parse", "HEAD"])
  return e
}

function publishSource(e: Pick<Env, "repo">): string {
  git(e.repo, ["add", "-A"])
  git(e.repo, ["commit", "-q", "--allow-empty", "-m", "source"])
  git(e.repo, ["update-ref", "refs/remotes/origin/main", "HEAD"])
  return git(e.repo, ["rev-parse", "HEAD"])
}

function publishTeam(e: Pick<Env, "team">): string {
  git(e.team, ["add", "-A"])
  git(e.team, ["commit", "-q", "-m", "team"])
  git(e.team, ["push", "-q", "origin", "HEAD:main"])
  return git(e.team, ["rev-parse", "HEAD"])
}

function acknowledge(e: Env): void {
  write(
    join(e.repo, IMPORT_RECORD),
    JSON.stringify({
      teamCommit: git(e.team, ["rev-parse", "origin/main"]),
      reviewed: [{ skill: e.skill, disposition: "imported", reason: "공용 수정 반영" }],
    }),
  )
  publishSource(e)
}

// env 는 환경 변수이고, config 는 원본 클론의 git 설정 team-export.* 이다
type Place = { env?: Record<string, string>; config?: Record<string, string> }

function runWith(e: Env, args: string[], gh?: (args: string[]) => string, { env = { TEAM_SKILLS_DIR: e.team, TEAM_PLUGIN: "team-plugin" }, config = {} }: Place = {}) {
  const previous = useSpawn(((command: string, argv: string[], options: { cwd?: string; input?: Buffer; encoding?: string }) => {
    const key = command === "git" && argv.includes("config") ? /^team-export\.(.+)$/.exec(argv.at(-1) ?? "")?.[1] : undefined
    if (key) return { status: key in config ? 0 : 1, stdout: Buffer.from(key in config ? `${config[key]}\n` : ""), stderr: Buffer.alloc(0) }
    if (command === "git") return memory.spawn(argv, options.input)
    assert.equal(command, "gh")
    assert.ok(gh, "GitHub 조회를 예상하지 않았다")
    assert.equal(realpathSync(options.cwd!), realpathSync(e.team))
    return { status: 0, stdout: gh(argv) }
  }) as never)
  try {
    const { result, ...output } = captureOutput(() => runExport(args, e.repo, env))
    return { code: result, ...output }
  } finally {
    useSpawn(previous)
  }
}

function run(e: Env, ...args: string[]) {
  return runWith(e, args)
}

function apply(e: Env): void {
  const result = run(e, "--apply")
  assert.equal(result.code, 0, result.stdout + result.stderr)
}

// 내보내는 스킬을 지금 배치(skills/, export-only-skills/)로 옮긴다
function nestSources(e: Env): void {
  for (const name of sharedNames) {
    const prefix = EXPORT_ONLY.has(name) ? "export-only-skills" : "skills"
    mkdirSync(join(e.repo, prefix), { recursive: true })
    renameSync(join(e.repo, name), join(e.repo, prefix, name))
  }
}

function read(path: string): string {
  return readFileSync(path, "utf8")
}

describe("export-to-team 인자", () => {
  test("모르는 인자는 2 다", (t) => {
    const done = run(setup(t), "--nope")
    assert.equal(done.code, 2, done.stderr)
    assert.match(done.stderr, /알 수 없는 인자: --nope/)
  })

  test("--source-ref 에 값이 없으면 2 다", (t) => {
    const e = setup(t)
    for (const args of [["--source-ref"], ["--source-ref", "--apply"]]) {
      const done = run(e, ...args)
      assert.equal(done.code, 2, args.join(" "))
      assert.match(done.stderr, /--source-ref 뒤에 커밋이나 브랜치를 준다/)
    }
  })

  test("없는 커밋은 2 다", (t) => {
    const done = run(setup(t), "--source-ref", "no-such-ref-xyz")
    assert.equal(done.code, 2, done.stderr)
    assert.match(done.stderr, /커밋을 찾지 못했다: no-such-ref-xyz/)
  })

  test("팀 저장소가 없어도 없는 커밋은 2 다", (t) => {
    const e = setup(t)
    e.team = join(e.team, "missing")
    const done = run(e, "--source-ref", "no-such-ref-xyz")
    assert.equal(done.code, 2, done.stdout + done.stderr)
    assert.match(done.stderr, /커밋을 찾지 못했다: no-such-ref-xyz/)
  })

  test("팀 저장소가 없으면 건너뛰고 0 이다", (t) => {
    const e = setup(t)
    e.team = join(e.team, "missing")
    const done = run(e)
    assert.equal(done.code, 0)
    assert.equal(done.stdout, `팀 저장소가 없어 건너뛴다: ${e.team}\n`)
  })

  test("환경 변수가 없으면 클론의 git 설정에서 팀 저장소의 위치와 플러그인 이름을 읽는다", (t) => {
    const e = setup(t)
    const byEnv = run(e)
    const byConfig = runWith(e, [], undefined, { env: {}, config: { dir: e.team, plugin: "team-plugin" } })
    assert.deepEqual(byConfig, byEnv)
    const both = runWith(e, [], undefined, { env: { TEAM_SKILLS_DIR: e.team, TEAM_PLUGIN: "team-plugin" }, config: { dir: "/없는/폴더", plugin: "다른/이름" } })
    assert.deepEqual(both, byEnv)
  })

  test("팀 저장소의 위치를 정하지 않았으면 조회는 정하는 법을 알리고 건너뛰고, 적용은 2 다", (t) => {
    const e = setup(t)
    const look = runWith(e, [], undefined, { env: {} })
    assert.equal(look.code, 0, look.stderr)
    assert.match(look.stdout, /git config team-export\.dir/)
    const apply = runWith(e, ["--apply"], undefined, { env: {} })
    assert.equal(apply.code, 2, apply.stdout)
    assert.match(apply.stderr, /git config team-export\.dir/)
  })

  test("플러그인 이름이 없거나 폴더 이름이 아니면 다른 폴더를 읽지 않고 2 다", (t) => {
    const e = setup(t)
    for (const plugin of ["", "../other"]) {
      const done = runWith(e, [], undefined, { env: { TEAM_SKILLS_DIR: e.team, TEAM_PLUGIN: plugin } })
      assert.equal(done.code, 2, done.stdout)
      assert.match(done.stderr, /git config team-export\.plugin/)
    }
  })

  test("적용이나 첫 대조를 시켰는데 팀 저장소가 없으면 건너뛴 성공으로 끝내지 않고 2 다", (t) => {
    const e = setup(t)
    e.team = join(e.team, "missing")
    for (const args of [["--apply"], ["--update-branch", "export/refresh"], ["--first-review", "first.json"]]) {
      const done = run(e, ...args)
      assert.equal(done.code, 2, args.join(" "))
      assert.equal(done.stderr, `팀 저장소가 없다: ${e.team}\n`)
    }
  })

  test("팀의 skills 폴더가 없거나 다른 곳을 가리키는 링크면 모든 스킬이 없다고 보고하지 않고 2 다", (t) => {
    const e = setup(t)
    const skills = join(e.team, "skills")
    renameSync(skills, join(e.team, "moved"))
    for (const linked of [false, true]) {
      if (linked) symlinkSync("moved", skills)
      const done = run(e)
      assert.equal(done.code, 2, done.stdout)
      assert.match(done.stderr, /팀의 skills 경로를 확인한다/)
    }
  })

  test("팀 워크트리의 안쪽 폴더를 주면 그 폴더에 스킬을 새로 쓰지 않고 2 다", (t) => {
    const e = setup(t)
    const nested = join(e.team, "nested")
    mkdirSync(nested)
    // 메모리 Git 은 저장소 루트에서만 답하므로, 안쪽 폴더에서 루트를 묻는 명령만 여기서 답한다
    const previous = useSpawn(((_command: string, argv: string[], options: { input?: Buffer }) => {
      if (argv[1] !== realpathSync(nested)) return memory.spawn(argv, options.input)
      assert.deepEqual(argv.slice(2), ["rev-parse", "--show-toplevel"])
      return { status: 0, stdout: Buffer.from(`${e.team}\n`) }
    }) as never)
    try {
      const done = captureOutput(() => runExport(["--apply"], e.repo, { TEAM_SKILLS_DIR: nested, TEAM_PLUGIN: "team-plugin" }))
      assert.equal(done.result, 2, done.stdout + done.stderr)
      assert.match(done.stderr, /팀 워크트리의 루트를 준다/)
    } finally {
      useSpawn(previous)
    }
    assert.deepEqual(readdirSync(nested), [])
  })

  test("조회와 적용을 함께 시키거나 받아 둔 팀 main 으로 적용하라고 하면 아무것도 하지 않고 2 다", (t) => {
    const e = setup(t)
    git(e.team, ["checkout", "-b", "export/refresh"])
    const modes = [["--apply"], ["--team-changes"], ["--first-review", "first.json"], ["--update-branch", "export/refresh"]]
    const pairs = modes.flatMap((one, at) => modes.slice(at + 1).map((two) => [...one, ...two]))
    const cached = [[], ["--apply"], ["--first-review", "first.json"], ["--update-branch", "export/refresh"]].map((mode) => [...mode, "--cached"])
    const sourced = [["--team-changes"], ["--first-review", "first.json"]].map((mode) => [...mode, "--source-ref", "HEAD"])
    for (const args of [...pairs, ...cached, ...sourced]) {
      const done = run(e, ...args)
      assert.equal(done.code, 2, args.join(" "))
      assert.match(done.stderr, /조회와 적용 방식을 하나만 고른다/, args.join(" "))
    }
    assert.equal(git(e.team, ["status", "--porcelain"]), "")
  })

  test("--update-branch 에 브랜치 이름이 없으면 다음 인자를 이름으로 읽거나 비교만 하지 않고 2 다", (t) => {
    const e = setup(t)
    for (const args of [["--update-branch"], ["--update-branch", "--source-ref", "HEAD"]]) {
      const done = run(e, ...args)
      assert.equal(done.code, 2, args.join(" "))
      assert.match(done.stderr, /--update-branch 뒤에 체크아웃한 팀 PR 브랜치 이름을 준다/)
    }
  })
})

describe("export-to-team 원본과 어긋남", () => {
  test("--source-ref 는 원본 줄에 SHA 를 적고 빈 팀 저장소와의 어긋남을 낸다", (t) => {
    const e = setup(t)
    const done = run(e, "--source-ref", "HEAD")
    assert.equal(done.code, 1, done.stdout + done.stderr)
    const missing = sharedNames.map((name) => `skills/${name}`).map((dir) => `  없음   ${dir}/NOTE.md`)
    assert.equal(
      done.stdout,
      [`원본: HEAD (${e.sha})`, "팀 저장소의 사본이 원본과 어긋난다:", ...missing, "", `팀 저장소: ${e.team}`, `미반영 팀 변경 조회: node ${SCRIPT} --team-changes`, ""].join("\n"),
    )
  })

  test("어긋남 출력의 팀 경로는 겹친 / 와 . 조각, 끝 / 를 지운 꼴이다", (t) => {
    const e = setup(t)
    const team = e.team
    e.team = team.replace(/\/team$/, "//./team/")
    const done = run(e)
    assert.equal(done.code, 1)
    assert.ok(done.stdout.includes(`\n팀 저장소: ${team}\n`), done.stdout)
  })

  test("작업 트리의 커밋하지 않은 변경을 원본 줄에 적는다", (t) => {
    const e = setup(t)
    write(join(e.repo, e.skill, "NOTE.md"), "uncommitted\n")
    assert.match(run(e).stdout, new RegExp(`^원본: 작업 트리 \\(HEAD ${e.sha}\\), 커밋하지 않은 변경 있음\n`))
  })

  test("검토 에이전트 본문만 고치고 커밋하지 않았어도 원본 줄에 적고, 커밋을 고르면 적지 않는다", (t) => {
    const e = setup(t)
    for (const name of ["critic", "code-reviewer", "verifier"]) write(join(e.repo, "agents", `${name}.md`), "검토 본문이다.\n")
    const sha = publishSource(e)
    assert.ok(run(e).stdout.startsWith(`원본: 작업 트리 (HEAD ${sha})\n`))
    write(join(e.repo, "agents/critic.md"), "고친 본문이다.\n")
    assert.ok(run(e).stdout.startsWith(`원본: 작업 트리 (HEAD ${sha}), 커밋하지 않은 변경 있음\n`))
    assert.ok(run(e, "--source-ref", "HEAD").stdout.startsWith(`원본: HEAD (${sha})\n`))
  })

  test("git 저장소가 아니어도 기본 경로는 돈다", (t) => {
    const e = setup(t)
    rmSync(join(e.repo, ".git"), { recursive: true })
    const done = run(e)
    assert.equal(done.code, 1, done.stdout + done.stderr)
    assert.ok(done.stdout.startsWith("원본: 작업 트리 (git 저장소 아님)\n"))
    assert.ok(done.stdout.includes(`  없음   skills/${e.skill}/NOTE.md\n`))
  })

  test("--source-ref 는 작업 트리를 보지 않는다", (t) => {
    const e = setup(t)
    write(join(e.repo, e.skill, "NOTE.md"), "uncommitted\n")
    const applied = run(e, "--source-ref", "HEAD", "--apply")
    assert.equal(applied.code, 0, applied.stdout + applied.stderr)
    assert.ok(applied.stdout.includes("팀 저장소에 내보냈다:\n"))
    assert.ok(applied.stdout.endsWith(`\n${e.team} 에서 스킬 변경과 ${EXPORT_RECORD}을 함께 커밋한다.\n`))
    assert.equal(read(join(e.team, "skills", e.skill, "NOTE.md")), "committed\n")
    const drift = run(e)
    assert.equal(drift.code, 1)
    assert.ok(drift.stdout.includes(`  다름   skills/${e.skill}/NOTE.md\n`))
  })

  test("같으면 0 이고 같다고 적는다", (t) => {
    const e = setup(t)
    apply(e)
    const done = run(e)
    assert.equal(done.code, 0)
    assert.equal(done.stdout, `원본: 작업 트리 (HEAD ${e.sha})\n팀 저장소의 사본이 원본과 같다.\n`)
  })

  test("내용이 같아도 실행 비트가 다르면 같다고 하지 않는다", (t) => {
    const e = setup(t)
    const source = join(e.repo, e.skill, "run.sh")
    write(source, "x\n")
    chmodSync(source, 0o755)
    publishSource(e)
    apply(e)
    const same = run(e)
    assert.equal(same.code, 0, same.stdout)
    chmodSync(join(e.team, "skills", e.skill, "run.sh"), 0o644)
    const drift = run(e)
    assert.equal(drift.code, 1, drift.stdout)
    assert.ok(drift.stdout.includes(`  다름   skills/${e.skill}/run.sh\n`), drift.stdout)
  })

  test("팀 스킬 링크가 본체 밖을 가리키거나 본체의 상위 폴더가 링크면 비교하지 않고 2 다", (t) => {
    const e = setup(t)
    const link = join(e.team, "skills/browser")
    write(join(e.team, "plugins/team-plugin/skills/browser/NOTE.md"), "committed\n")
    write(join(e.team, "..", "outside/NOTE.md"), "committed\n")
    symlinkSync("../plugins/team-plugin/skills/browser", link)
    assert.doesNotMatch(run(e).stdout, /skills\/browser\//)
    const refused = (reason: string) => {
      const done = run(e)
      assert.equal(done.code, 2, `${reason}: ${done.stdout}`)
      assert.match(done.stderr, /팀 스킬 링크가 정해진 본체를 가리키지 않는다: skills\/browser/, reason)
    }

    rmSync(link)
    symlinkSync("../../outside", link)
    refused("본체 밖")
    rmSync(link)
    symlinkSync("../plugins/team-plugin/skills/browser", link)
    for (const parent of ["plugins/team-plugin/skills", "plugins/team-plugin", "plugins"]) {
      const moved = join(e.team, "..", `moved-${parent.replaceAll("/", "-")}`)
      renameSync(join(e.team, parent), moved)
      symlinkSync(moved, join(e.team, parent))
      refused(parent)
      rmSync(join(e.team, parent))
      renameSync(moved, join(e.team, parent))
    }
  })

  test("팀 스킬 링크의 본체가 없거나 다시 링크면 비교하지 않고 2 다", (t) => {
    const e = setup(t)
    const bodies = join(e.team, "plugins/team-plugin/skills")
    write(join(bodies, "elsewhere/NOTE.md"), "committed\n")
    symlinkSync("../plugins/team-plugin/skills/browser", join(e.team, "skills/browser"))
    for (const linked of [false, true]) {
      if (linked) symlinkSync("elsewhere", join(bodies, "browser"))
      const done = run(e)
      assert.equal(done.code, 2, done.stdout + done.stderr)
      assert.match(done.stderr, /팀 스킬 경로가 디렉터리가 아니다: skills\/browser/)
    }
  })

  test("팀에서만 고친 파일은 반영 기록을 머지하기 전까지 보존한다", (t) => {
    const e = setup(t)
    apply(e)
    publishTeam(e)
    const extra = join(e.team, "skills", e.skill, "extra", "OLD.md")
    write(extra, "old\n")
    const teamChange = publishTeam(e)
    const pending = run(e, "--apply")
    assert.equal(pending.code, 3, pending.stdout + pending.stderr)
    assert.ok(pending.stdout.includes(teamChange))
    assert.ok(pending.stdout.includes(`추가 skills/${e.skill}/extra/OLD.md`))
    assert.ok(pending.stdout.includes("팀 PR 링크를 찾지 못했다"))
    assert.equal(read(extra), "old\n")
    assert.equal(git(e.team, ["status", "--porcelain"]), "")

    acknowledge(e)
    const stale = run(e, "--apply", "--source-ref", e.sha)
    assert.equal(stale.code, 2, stale.stdout + stale.stderr)
    assert.match(stale.stderr, /반영 기록이나 마지막 갱신의 원본/)
    apply(e)
    assert.ok(!existsSync(extra))
    assert.equal(JSON.parse(read(join(e.team, EXPORT_RECORD))).teamBase, teamChange)
  })

  test("스킬 버전, 이력, 발행 조각만 바뀌면 팀 변경을 막지 않고 그대로 보존한다", (t) => {
    const e = setup(t)
    const source = join(e.repo, e.skill)
    const target = join(e.team, "skills", e.skill)
    const sourceSkill = '---\nname: x\nmetadata:\n  version: "1.2.0"\n---\n본문\n'
    write(join(source, "SKILL.md"), sourceSkill)
    publishSource(e)
    write(join(target, "SKILL.md"), "---\nname: x\nversion: 2.0.0\n---\n본문\n")
    write(join(target, "CHANGELOG.md"), "## 2.0.0\n")
    publishTeam(e)
    acknowledge(e)
    const teamSkill = "---\nname: x\nversion: 3.0.0\n---\n본문\n"
    write(join(target, "SKILL.md"), teamSkill)
    write(join(target, "CHANGELOG.md"), "## 3.0.0\n")
    write(join(target, "changes", "pending.patch.md"), "- 설명 추가\n")
    publishTeam(e)

    assert.equal(run(e, "--team-changes").code, 0)
    write(join(source, "SKILL.md"), sourceSkill.replace("본문", "새 본문"))
    publishSource(e)
    apply(e)
    assert.match(read(join(target, "SKILL.md")), /^version: 3\.0\.0$/m)
    assert.match(read(join(target, "SKILL.md")), /새 본문/)
    assert.equal(read(join(target, "CHANGELOG.md")), "## 3.0.0\n")
    assert.equal(read(join(target, "changes/pending.patch.md")), "- 설명 추가\n")
    assert.equal(run(e).code, 0)
  })
})

describe("원본에서 없앤 스킬", () => {
  // 없앤 스킬이 원본에 있던 때의 마지막 내보내기를 만든다. 새 이름의 스킬은 아직 팀에 없다
  function exportedBeforeRetire(e: Env): { old: string; fresh: string } {
    const [old] = retiredNames
    const fresh = "pr-review"
    const teamBase = git(e.team, ["rev-parse", "HEAD"])
    const files: Snapshot = new Map()
    for (const name of [...sharedNames.filter((n) => n !== fresh), old]) {
      write(join(e.team, "skills", name, "NOTE.md"), "committed\n")
      files.set(`${name}/NOTE.md`, fileContent(`${name}/NOTE.md`, Buffer.from("committed\n"), false))
    }
    write(join(e.team, "skills", old, "CHANGELOG.md"), "## 1.0.0\n")
    write(join(e.team, EXPORT_RECORD), JSON.stringify({ sourceCommit: e.sha, teamBase, beforeHash: hashSnapshot(new Map()), afterHash: hashSnapshot(files) }))
    publishTeam(e)
    return { old, fresh }
  }

  test("없앤 이름과 내보내는 이름은 겹치지 않고, 없앤 스킬의 폴더는 원본에 없다", () => {
    for (const name of retiredNames) {
      assert.ok(!sharedNames.includes(name), name)
      for (const root of ["skills", "export-only-skills"]) assert.ok(!existsSync(join(REPO_ROOT, root, name)), name)
    }
  })

  test("없앤 스킬이 든 지난 기록을 그대로 읽고, 다음 내보내기가 옛 사본을 지우고 새 이름의 스킬을 넣는다", (t) => {
    const e = setup(t)
    const { old, fresh } = exportedBeforeRetire(e)
    const reported = run(e, "--team-changes")
    assert.equal(reported.code, 0, reported.stdout + reported.stderr)

    const drift = run(e)
    assert.equal(drift.code, 1, drift.stderr)
    assert.ok(drift.stdout.includes(`  남음   skills/${old}/NOTE.md\n`), drift.stdout)
    assert.ok(drift.stdout.includes(`  없음   skills/${fresh}/NOTE.md\n`), drift.stdout)

    apply(e)
    assert.ok(!existsSync(join(e.team, "skills", old, "NOTE.md")))
    assert.equal(read(join(e.team, "skills", fresh, "NOTE.md")), "committed\n")
    // 팀 발행 절차가 관리하는 파일은 사람이 지운다
    assert.equal(read(join(e.team, "skills", old, "CHANGELOG.md")), "## 1.0.0\n")
    publishTeam(e)
    assert.equal(run(e, "--team-changes").code, 0)
    assert.equal(run(e).code, 0)
  })

  test("없앤 스킬이 링크로 놓여 있으면 링크도 지워 다음 내보내기가 기록을 읽는다", (t) => {
    const e = setup(t)
    const [old] = retiredNames
    const body = join(e.team, "plugins/team-plugin/skills", old)
    write(join(body, "NOTE.md"), "committed\n")
    write(join(body, "CHANGELOG.md"), "## 1.0.0\n")
    symlinkSync(`../plugins/team-plugin/skills/${old}`, join(e.team, "skills", old))
    publishTeam(e)
    acknowledge(e)

    apply(e)
    assert.ok(!existsSync(join(body, "NOTE.md")))
    assert.equal(read(join(body, "CHANGELOG.md")), "## 1.0.0\n")
    publishTeam(e)
    const reported = run(e, "--team-changes")
    assert.equal(reported.code, 0, reported.stdout + reported.stderr)
    assert.equal(lstatSync(join(e.team, "skills", old), { throwIfNoEntry: false }), undefined)
    assert.equal(run(e).code, 0)
  })

  test("없앤 스킬을 팀에서 고친 변경은 지우기 전에 보인다", (t) => {
    const e = setup(t)
    const { old } = exportedBeforeRetire(e)
    write(join(e.team, "skills", old, "NOTE.md"), "팀 수정\n")
    publishTeam(e)
    const blocked = run(e, "--apply")
    assert.equal(blocked.code, 3, blocked.stdout + blocked.stderr)
    assert.ok(blocked.stdout.includes(`수정 skills/${old}/NOTE.md`))
    assert.equal(git(e.team, ["status", "--porcelain"]), "")
  })

  test("팀 변경 반영 기록에 없앤 스킬의 이름이 남아 있어도 읽는다", (t) => {
    const e = setup(t)
    e.skill = retiredNames[0]
    acknowledge(e)
    apply(e)
  })
})

describe("export-to-team 이 내보내지 않는 파일과 권한", () => {
  test("SKILL.md 가 없는 korean-check 폴더는 팀 사본의 SKILL.md 를 지우고 검사기와 핵심 규칙을 내보낸다", (t) => {
    const e = setup(t)
    nestSources(e)
    const target = join(e.team, "skills/korean-check")
    write(join(target, "SKILL.md"), "---\nname: korean-check\nmetadata:\n  version: 1.0.0\n---\n\n옛 스킬 본문\n")
    publishTeam(e)
    e.skill = "korean-check"
    acknowledge(e)
    const source = join(e.repo, "export-only-skills/korean-check")
    write(join(source, "scripts/check.ts"), "export {}\n")
    write(join(source, "references/korean-core.md"), "# 핵심 규칙\n")
    publishSource(e)

    apply(e)

    assert.ok(!existsSync(join(target, "SKILL.md")))
    assert.equal(read(join(target, "scripts/check.ts")), "export {}\n")
    assert.equal(read(join(target, "references/korean-core.md")), "# 핵심 규칙\n")
    assert.equal(run(e).code, 0)
  })

  test("원본의 한국어 편집 훅은 팀 사본에 들어가지 않는다", (t) => {
    const e = setup(t)
    nestSources(e)
    const hook = "export-only-skills/korean-check/hooks/hooks.json"
    copyFromRepo(e.repo, [hook])
    publishSource(e)

    const preview = run(e)
    assert.equal(preview.code, 1, preview.stdout + preview.stderr)
    assert.doesNotMatch(preview.stdout, /hooks\/hooks\.json/)
    apply(e)

    assert.ok(existsSync(join(e.team, "skills/korean-check/NOTE.md")))
    assert.ok(!existsSync(join(e.team, "skills/korean-check/hooks")))
    assert.equal(read(join(e.repo, hook)), read(join(REPO_ROOT, hook)))
  })

  test("훅을 포함한 기존 갱신 기록으로도 다음 내보내기를 할 수 있다", (t) => {
    const e = setup(t)
    nestSources(e)
    const hook = "korean-check/hooks/hooks.json"
    copyFromRepo(e.repo, [`export-only-skills/${hook}`])
    const sourceCommit = publishSource(e)
    const teamBase = git(e.team, ["rev-parse", "HEAD"])
    const legacy: Snapshot = new Map()
    for (const [file, content] of [...sharedNames.map((name) => [`${name}/NOTE.md`, "committed\n"]), [hook, read(join(e.repo, "export-only-skills", hook))]]) {
      write(join(e.team, "skills", file), content)
      legacy.set(file, fileContent(file, Buffer.from(content), false))
    }
    write(
      join(e.team, EXPORT_RECORD),
      JSON.stringify({
        sourceCommit,
        teamBase,
        beforeHash: hashSnapshot(new Map()),
        afterHash: hashSnapshot(legacy),
      }),
    )
    publishTeam(e)

    const reported = run(e, "--team-changes")
    assert.equal(reported.code, 0, reported.stdout + reported.stderr)
    const preview = run(e)
    assert.equal(preview.code, 1, preview.stdout + preview.stderr)
    assert.ok(preview.stdout.includes(`남음   skills/${hook}`), preview.stdout)
    apply(e)
    assert.ok(!existsSync(join(e.team, "skills", hook)))
    publishTeam(e)
    assert.equal(run(e, "--team-changes").code, 0)
  })

  test("개인 자산, 빌드 부산물, 런타임 상태는 내보내지 않는다", (t) => {
    const e = setup(t)
    for (const rel of ["references/work-writing-persona.md", "__pycache__/a.pyc", "x.pyc", ".omc/s.json", ".orch/s.json", ".DS_Store", "sub/.git/HEAD"]) {
      write(join(e.repo, e.skill, rel), "x\n")
    }
    publishSource(e)
    apply(e)
    const done = run(e)
    assert.equal(done.code, 0, done.stdout)
    for (const rel of ["references/work-writing-persona.md", "__pycache__", "x.pyc", ".omc", ".orch", ".DS_Store", "sub"]) {
      assert.ok(!existsSync(join(e.team, "skills", e.skill, rel)), rel)
    }
  })

  test("UTF-8 이 아닌 Markdown 은 깨진 글자로 내보내지 않고 1 로 멈춘다", (t) => {
    const e = setup(t)
    mkdirSync(join(e.repo, e.skill, "zz"), { recursive: true })
    writeFileSync(join(e.repo, e.skill, "zz", "bad.md"), Buffer.from([0x61, 0xff, 0x0a]))
    publishSource(e)
    assert.equal(run(e, "--apply").code, 1)
    assert.equal(git(e.team, ["status", "--porcelain"]), "")
  })

  test("실행 비트를 함께 옮긴다", (t) => {
    const e = setup(t)
    write(join(e.repo, e.skill, "run.sh"), "x\n")
    chmodSync(join(e.repo, e.skill, "run.sh"), 0o755)
    publishSource(e)
    apply(e)
    assert.equal(statSync(join(e.team, "skills", e.skill, "run.sh")).mode & 0o777, 0o755)
  })

  test("스킬 안의 링크는 가리키는 개인 파일을 내보내거나 말없이 빼지 않고 2 로 멈춘다", (t) => {
    const e = setup(t)
    write(join(e.repo, "private.md"), "개인 설정\n")
    symlinkSync("../private.md", join(e.repo, e.skill, "linked.md"))
    const preview = run(e)
    assert.equal(preview.code, 2, preview.stdout + preview.stderr)
    assert.match(preview.stderr, /스킬에 일반 파일이 아닌 경로가 있다: .*linked\.md/)
    publishSource(e)
    const applied = run(e, "--apply")
    assert.equal(applied.code, 2, applied.stdout + applied.stderr)
    assert.ok(applied.stderr.includes(`원본 스킬에 일반 파일이 아닌 경로가 있다: ${e.skill}/linked.md`))
    assert.equal(git(e.team, ["status", "--porcelain"]), "")
  })

  test("스킬 폴더 자체가 링크면 가리키는 폴더를 읽지 않고 2 로 멈춘다", (t) => {
    const e = setup(t)
    renameSync(join(e.repo, e.skill), join(e.repo, "private"))
    symlinkSync("private", join(e.repo, e.skill))
    const done = run(e)
    assert.equal(done.code, 2, done.stdout + done.stderr)
    assert.ok(done.stderr.includes(`원본 스킬 경로가 디렉터리가 아니다: ${e.skill}`))
  })

  test("내보내는 스킬과 이름 앞부분만 같은 개인 스킬의 파일은 내보내지 않는다", (t) => {
    const e = setup(t)
    nestSources(e)
    write(join(e.repo, "skills/plan-private/NOTE.md"), "개인 스킬\n")
    publishSource(e)
    apply(e)
    assert.equal(git(e.team, ["status", "--porcelain", "--untracked-files=all"]).includes("private"), false)
    assert.deepEqual(readdirSync(join(e.team, "skills/plan")), ["NOTE.md"])
  })

  test("내보낼 스킬이 없어졌으면 이름 앞부분이 같은 폴더가 있어도 빈 스킬로 보고 팀 사본을 지우지 않는다", (t) => {
    const e = setup(t)
    nestSources(e)
    publishSource(e)
    apply(e)
    publishTeam(e)
    renameSync(join(e.repo, "skills/plan"), join(e.repo, "skills/plan-private"))
    publishSource(e)
    const done = run(e, "--apply")
    assert.equal(done.code, 2, done.stdout + done.stderr)
    assert.match(done.stderr, /그 원본에 내보낼 스킬 디렉터리가 없다: plan/)
    assert.equal(read(join(e.team, "skills/plan/NOTE.md")), "committed\n")
  })

  test("작업 트리에 내보낼 스킬이 없으면 2 다", (t) => {
    const e = setup(t)
    rmSync(join(e.repo, e.skill), { recursive: true })
    assert.equal(run(e).code, 2)
  })

  test("그 커밋에 내보낼 스킬 폴더가 없으면 2 다", (t) => {
    const e = setup(t)
    git(e.repo, ["rm", "-q", "-r", e.skill])
    git(e.repo, ["commit", "-q", "-m", "missing skill"])
    const done = run(e, "--source-ref", "HEAD")
    assert.equal(done.code, 2)
    assert.match(done.stderr, /그 원본에 내보낼 스킬 디렉터리가 없다/)
  })
})

describe("팀 main 기준과 쓰기 전 검사", () => {
  test("기록이 없거나 원본 main에 아직 머지되지 않았으면 쓰지 않는다", (t) => {
    const e = setup(t, false)
    const original = git(e.repo, ["rev-parse", "origin/main"])
    acknowledge(e)
    git(e.repo, ["update-ref", "refs/remotes/origin/main", original])
    const missing = run(e, "--apply")
    assert.equal(missing.code, 2, missing.stdout + missing.stderr)
    assert.ok(missing.stderr.includes(IMPORT_RECORD))
    assert.equal(git(e.team, ["status", "--porcelain"]), "")
    const unmerged = run(e, "--apply", "--source-ref", "HEAD")
    assert.equal(unmerged.code, 2)
    assert.match(unmerged.stderr, /원본 main에 포함된 커밋/)
    assert.equal(git(e.team, ["status", "--porcelain"]), "")
  })

  test("같은 버전의 팀 수정, 파일 삭제와 실행 권한 변경을 한 번에 보인다", (t) => {
    const e = setup(t)
    const source = join(e.repo, e.skill)
    const target = join(e.team, "skills", e.skill)
    write(join(source, "SKILL.md"), "---\nname: example\nversion: 1.0.0\n---\n원본\n")
    write(join(source, "run"), "run\n")
    publishSource(e)
    write(join(target, "SKILL.md"), "---\nname: example\nversion: 1.0.0\n---\n원본\n")
    publishTeam(e)
    acknowledge(e)
    apply(e)
    publishTeam(e)
    write(join(target, "SKILL.md"), read(join(target, "SKILL.md")).replace("원본", "팀 수정"))
    chmodSync(join(target, "run"), 0o755)
    rmSync(join(target, "NOTE.md"))
    const sha = publishTeam(e)
    const blocked = run(e, "--apply")
    assert.equal(blocked.code, 3, blocked.stdout + blocked.stderr)
    assert.ok(blocked.stdout.includes(sha))
    assert.ok(blocked.stdout.includes(`수정 skills/${e.skill}/SKILL.md`))
    assert.ok(blocked.stdout.includes(`수정 skills/${e.skill}/run`))
    assert.ok(blocked.stdout.includes(`삭제 skills/${e.skill}/NOTE.md`))
    assert.equal(git(e.team, ["status", "--porcelain"]), "")
  })

  test("되돌린 팀 변경은 빼고 새 팀 main을 가져와 확인한다", (t) => {
    const e = setup(t)
    apply(e)
    const previous = publishTeam(e)
    const target = join(e.team, "skills", e.skill)
    write(join(target, "NOTE.md"), "reverted\n")
    const reverted = publishTeam(e)
    write(join(target, "NOTE.md"), "committed\n")
    write(join(target, "new.txt"), "pending\n")
    const pending = publishTeam(e)
    git(e.team, ["update-ref", "refs/remotes/origin/main", previous])
    assert.equal(run(e, "--team-changes", "--cached").code, 0)
    const result = run(e, "--team-changes")
    assert.equal(result.code, 3, result.stdout + result.stderr)
    assert.ok(result.stdout.includes(pending))
    assert.ok(!result.stdout.includes(reverted))
    assert.match(result.stdout, /new\.txt/)
    assert.doesNotMatch(result.stdout, /NOTE\.md/)
  })

  test("팀 변경 커밋에 연결된 PR을 종료 코드와 함께 보여 준다", (t) => {
    const e = setup(t)
    apply(e)
    publishTeam(e)
    write(join(e.team, "skills", e.skill, "NOTE.md"), "team edit\n")
    const pending = publishTeam(e)
    const remote = git(e.team, ["remote", "get-url", "origin"])
    const url = "https://team.example.com/group/skills.git"
    memory.route(url, remote)
    git(e.team, ["remote", "set-url", "origin", url])
    const result = runWith(e, ["--team-changes"], (args) => {
      assert.deepEqual(args.slice(0, 5), ["api", "--hostname", "team.example.com", "--paginate", `repos/group/skills/commits/${pending}/pulls`])
      assert.match(args[6], /base.ref == "main".*merged_at != null/)
      return "https://team.example.com/group/skills/pull/345\n"
    })
    assert.equal(result.code, 3, result.stdout + result.stderr)
    assert.ok(result.stdout.includes(`${pending} https://team.example.com/group/skills/pull/345`), result.stdout)
  })

  test("팀 갱신 기록이 머지될 때 적용된 해시를 확인한다", (t) => {
    const e = setup(t)
    apply(e)
    const record = join(e.team, EXPORT_RECORD)
    const previous = read(record)
    const data = JSON.parse(previous)
    write(record, JSON.stringify({ ...data, afterHash: "0".repeat(64) }))
    publishTeam(e)
    const blocked = run(e, "--apply")
    assert.equal(blocked.code, 2, blocked.stdout + blocked.stderr)
    assert.match(blocked.stderr, /팀 main에 적용된 내용과 갱신 기록이 다르다/)
    assert.equal(git(e.team, ["status", "--porcelain"]), "")
  })

  test("팀이 검토 후 가져온 변경은 다시 보류하지 않고 같으면 기록도 새로 쓰지 않는다", (t) => {
    const e = setup(t)
    apply(e)
    const installed = publishTeam(e)
    const record = join(e.team, EXPORT_RECORD)
    const before = read(record)
    assert.equal(JSON.parse(before).sourceCommit, e.sha)
    const result = run(e, "--apply")
    assert.equal(result.code, 0, result.stdout + result.stderr)
    assert.equal(read(record), before)
    assert.equal(git(e.team, ["rev-parse", "HEAD"]), installed)
    assert.equal(git(e.team, ["status", "--porcelain"]), "")
  })

  test("검토 기록에서 팀 배포 전용으로 표시한 파일은 팀의 내용을 보존한다", (t) => {
    const e = setup(t)
    const teamFile = join(e.team, "skills", e.skill, "TEAM.md")
    write(teamFile, "팀 배포 안내\n")
    const teamCommit = publishTeam(e)
    write(
      join(e.repo, IMPORT_RECORD),
      JSON.stringify({
        teamCommit,
        reviewed: [{ skill: e.skill, disposition: "team-only", paths: ["TEAM.md"], reason: "팀 설치용 안내" }],
      }),
    )
    publishSource(e)
    apply(e)
    assert.equal(read(teamFile), "팀 배포 안내\n")
    publishTeam(e)
    assert.equal(run(e, "--team-changes").code, 0)
  })

  test("팀 배포 전용으로 표시한 파일을 팀이 지웠으면 원본에 있어도 되살리지 않는다", (t) => {
    const e = setup(t)
    write(join(e.repo, e.skill, "TEAM.md"), "원본의 안내\n")
    write(
      join(e.repo, IMPORT_RECORD),
      JSON.stringify({
        teamCommit: git(e.team, ["rev-parse", "origin/main"]),
        reviewed: [{ skill: e.skill, disposition: "team-only", paths: ["TEAM.md"], reason: "팀은 이 안내를 쓰지 않는다" }],
      }),
    )
    publishSource(e)
    apply(e)
    assert.equal(read(join(e.team, "skills", e.skill, "NOTE.md")), "committed\n")
    assert.ok(!existsSync(join(e.team, "skills", e.skill, "TEAM.md")))
  })

  test("팀 main 을 새로 받지 못하면 받아 둔 옛 팀 main 으로 판단하지 않고 2 로 멈춘다", (t) => {
    const e = setup(t)
    git(e.team, ["remote", "set-url", "origin", join(e.team, "..", "gone.git")])
    for (const args of [["--team-changes"], ["--apply"]]) {
      const done = run(e, ...args)
      assert.equal(done.code, 2, args.join(" ") + done.stdout)
      assert.match(done.stderr, /Git 명령이 실패했다 .*git fetch/)
    }
    assert.equal(git(e.team, ["status", "--porcelain"]), "")
  })

  test("--cached 로 미반영 팀 변경을 찾아도 GitHub 에 PR 을 묻지 않는다", (t) => {
    const e = setup(t)
    apply(e)
    publishTeam(e)
    write(join(e.team, "skills", e.skill, "NOTE.md"), "team edit\n")
    const pending = publishTeam(e)
    git(e.team, ["remote", "set-url", "origin", "https://team.example.com/group/skills.git"])
    const done = run(e, "--team-changes", "--cached")
    assert.equal(done.code, 3, done.stdout + done.stderr)
    assert.ok(done.stdout.includes(`  ${pending}\n    수정 skills/${e.skill}/NOTE.md\n`), done.stdout)
  })

  test("정해진 역방향 링크는 본체에 적용하고 경로를 벗어나는 링크는 쓰기 전에 막는다", (t) => {
    const e = setup(t)
    const browser = join(e.team, "skills/browser")
    const body = join(e.team, "plugins/team-plugin/skills/browser")
    write(join(body, "NOTE.md"), "team\n")
    symlinkSync("../plugins/team-plugin/skills/browser", browser)
    publishTeam(e)
    acknowledge(e)
    apply(e)
    assert.equal(read(join(body, "NOTE.md")), "committed\n")
    assert.equal(lstatSync(browser).isSymbolicLink(), true)
    publishTeam(e)

    const outside = join(e.team, "..", "outside")
    write(join(outside, "NOTE.md"), "untouched\n")
    rmSync(browser)
    symlinkSync("../../outside", browser)
    publishTeam(e)
    write(join(e.repo, e.skill, "NOTE.md"), "new\n")
    publishSource(e)
    const blocked = run(e, "--apply")
    assert.equal(blocked.code, 2, blocked.stdout + blocked.stderr)
    assert.match(blocked.stderr, /정해진 본체/)
    assert.equal(read(join(outside, "NOTE.md")), "untouched\n")
    assert.equal(git(e.team, ["status", "--porcelain"]), "")
  })

  test("팀 워크트리의 커밋하지 않은 파일과 무시된 대상 링크를 보존한다", (t) => {
    const e = setup(t)
    apply(e)
    publishTeam(e)
    const newFile = join(e.team, "skills", e.skill, "new.txt")
    write(join(e.repo, e.skill, "new.txt"), "new\n")
    publishSource(e)
    write(newFile, "untracked\n")
    const dirty = run(e, "--apply")
    assert.equal(dirty.code, 2, dirty.stdout + dirty.stderr)
    assert.match(dirty.stderr, /변경이 없고/)
    assert.equal(read(newFile), "untracked\n")
    rmSync(newFile)
    write(join(e.team, ".git/info/exclude"), "new.txt\n")
    symlinkSync("../../.keep", newFile)
    const ignored = run(e, "--apply")
    assert.equal(ignored.code, 2, ignored.stdout + ignored.stderr)
    assert.match(ignored.stderr, /덮어쓸 파일이 이미 있다/)
    assert.equal(lstatSync(newFile).isSymbolicLink(), true)
  })

  test("첫 대조는 스킬마다 다른 원본과 팀 기준으로 양쪽 변경을 확인한다", (t) => {
    const e = setup(t, false)
    const sourceBase = git(e.repo, ["rev-parse", "HEAD"])
    const [one, two] = sharedNames
    for (const name of [one, two]) write(join(e.team, "skills", name, "NOTE.md"), "committed\n")
    const teamBase = publishTeam(e)
    write(join(e.repo, one, "source.md"), "원본에만 추가\n")
    const otherSourceBase = publishSource(e)
    write(join(e.team, "skills", one, "team.md"), "팀에만 추가\n")
    const otherTeamBase = publishTeam(e)
    write(join(e.repo, two, "NOTE.md"), "양쪽 동일\n")
    publishSource(e)
    write(join(e.team, "skills", two, "NOTE.md"), "양쪽 동일\n")
    publishTeam(e)

    const reviewFile = join(e.repo, "first.json")
    write(
      reviewFile,
      JSON.stringify([
        { skill: one, sourceCommit: sourceBase, teamCommit: teamBase },
        { skill: two, sourceCommit: otherSourceBase, teamCommit: otherTeamBase },
      ]),
    )
    const result = run(e, "--first-review", reviewFile)
    assert.equal(result.code, 3, result.stdout + result.stderr)
    assert.ok(result.stdout.includes(`원본 변경 skills/${one}/source.md`))
    assert.ok(result.stdout.includes(`팀 변경 skills/${one}/team.md`))
    assert.ok(result.stdout.includes(`양쪽 동일 skills/${two}/NOTE.md`))
    assert.ok(result.stdout.includes(otherTeamBase))
    assert.equal(git(e.team, ["status", "--porcelain"]), "")
  })

  // 스킬마다 [원본 기준, 팀 기준] 커밋을 적은 파일로 첫 대조를 돌린다
  function firstReview(e: Env, points: unknown) {
    const file = join(e.repo, "first.json")
    write(file, JSON.stringify(points))
    return run(e, "--first-review", file)
  }

  test("기준 때부터 양쪽이 달랐던 파일은 그 뒤에 아무도 고치지 않았어도 검토할 차이로 보고 3 이다", (t) => {
    const e = setup(t, false)
    const [skill, other] = sharedNames
    write(join(e.team, "skills", skill, "NOTE.md"), "기준 전의 팀 수정\n")
    write(join(e.team, "skills", other, "NOTE.md"), "committed\n")
    const teamCommit = publishTeam(e)
    const done = firstReview(e, [
      { skill, sourceCommit: e.sha, teamCommit },
      { skill: other, sourceCommit: e.sha, teamCommit },
    ])
    assert.equal(done.code, 3, done.stdout + done.stderr)
    assert.equal(done.stdout, `${skill} (원본 ${e.sha}, 팀 ${teamCommit})\n  기존 차이 검토 skills/${skill}/NOTE.md\n${other} (원본 ${e.sha}, 팀 ${teamCommit})\n`)
  })

  test("원본에서만 고쳤거나 팀의 변경이 원본과 이미 같으면 검토할 것이 없어 0 이고, 고치지 않은 파일은 적지 않는다", (t) => {
    const e = setup(t, false)
    const source = join(e.repo, e.skill)
    const target = join(e.team, "skills", e.skill)
    for (const dir of [source, target]) for (const name of ["NOTE.md", "same.md", "caught-up.md"]) write(join(dir, name), "committed\n")
    write(join(target, "caught-up.md"), "팀이 먼저 고침\n")
    write(join(source, "team-late.md"), "원본이 먼저 고침\n")
    write(join(target, "team-late.md"), "committed\n")
    const sourceCommit = publishSource(e)
    const teamCommit = publishTeam(e)
    write(join(source, "NOTE.md"), "원본만 고침\n")
    write(join(source, "caught-up.md"), "팀이 먼저 고침\n")
    write(join(source, "both.md"), "양쪽에 더함\n")
    publishSource(e)
    write(join(target, "both.md"), "양쪽에 더함\n")
    write(join(target, "team-late.md"), "원본이 먼저 고침\n")
    publishTeam(e)
    const done = firstReview(e, [{ skill: e.skill, sourceCommit, teamCommit }])
    assert.equal(done.code, 0, done.stdout + done.stderr)
    const listed = done.stdout.split("\n").filter((line) => /^ {2}(?:양쪽|원본|팀|기존)/.test(line))
    const same = ["both.md", "caught-up.md", "team-late.md"].map((name) => `  양쪽 동일 skills/${e.skill}/${name}`)
    assert.deepEqual(listed, [`  원본 변경 skills/${e.skill}/NOTE.md`, ...same])
  })

  test("양쪽이 서로 다르게 고친 파일은 양쪽 변경으로 적고, 다른 스킬의 팀 변경은 그 스킬 아래에 섞지 않는다", (t) => {
    const e = setup(t, false)
    const [skill, other] = sharedNames
    write(join(e.team, "skills", skill, "NOTE.md"), "committed\n")
    const teamCommit = publishTeam(e)
    write(join(e.repo, skill, "NOTE.md"), "원본 수정\n")
    publishSource(e)
    write(join(e.team, "skills", skill, "NOTE.md"), "팀 수정\n")
    write(join(e.team, "skills", other, "OTHER.md"), "다른 스킬\n")
    publishTeam(e)
    const done = firstReview(e, [{ skill, sourceCommit: e.sha, teamCommit }])
    assert.equal(done.code, 3, done.stdout + done.stderr)
    assert.ok(done.stdout.includes(`  양쪽 변경 skills/${skill}/NOTE.md\n`), done.stdout)
    assert.ok(done.stdout.includes(`    수정 skills/${skill}/NOTE.md\n`), done.stdout)
    assert.doesNotMatch(done.stdout, /OTHER\.md/)
  })

  test("첫 대조 파일이 비었거나 스킬 이름이 틀리거나 겹치면 검토할 것이 없다고 하지 않고 2 다", (t) => {
    const e = setup(t, false)
    const point = { skill: e.skill, sourceCommit: e.sha, teamCommit: git(e.team, ["rev-parse", "HEAD"]) }
    const empty = firstReview(e, [])
    assert.equal(empty.code, 2, empty.stdout)
    assert.match(empty.stderr, /스킬별 마지막 내보내기 커밋을 적는다/)
    for (const points of [[{ ...point, skill: "private-skill" }], [point, point]]) {
      const done = firstReview(e, points)
      assert.equal(done.code, 2, JSON.stringify(points))
      assert.match(done.stderr, /서로 다른 skill, sourceCommit, teamCommit/)
    }
  })

  test("첫 대조 기준이 어느 한쪽 main 에 머지되지 않은 커밋이면 2 다", (t) => {
    const e = setup(t, false)
    const teamCommit = git(e.team, ["rev-parse", "HEAD"])
    git(e.repo, ["commit", "-q", "--allow-empty", "-m", "unmerged"])
    git(e.team, ["checkout", "-q", "-b", "unmerged"])
    write(join(e.team, "unmerged.txt"), "x\n")
    git(e.team, ["add", "-A"])
    git(e.team, ["commit", "-q", "-m", "unmerged"])
    for (const point of [
      { skill: e.skill, sourceCommit: git(e.repo, ["rev-parse", "HEAD"]), teamCommit },
      { skill: e.skill, sourceCommit: e.sha, teamCommit: git(e.team, ["rev-parse", "HEAD"]) },
    ]) {
      const done = firstReview(e, [point])
      assert.equal(done.code, 2, done.stdout + done.stderr)
      assert.ok(done.stderr.includes(`첫 대조 기준이 양쪽 main의 조상이 아니다: ${e.skill}`), done.stderr)
    }
  })

  test("원본 기준 커밋에 다른 스킬이 아직 없어도 대조하지만, 대조할 스킬이 없으면 2 다", (t) => {
    const e = setup(t, false)
    const [skill, later] = sharedNames
    const teamCommit = git(e.team, ["rev-parse", "HEAD"])
    git(e.repo, ["rm", "-q", "-r", later])
    const sourceCommit = publishSource(e)
    write(join(e.repo, later, "NOTE.md"), "committed\n")
    publishSource(e)
    const done = firstReview(e, [{ skill, sourceCommit, teamCommit }])
    assert.equal(done.code, 3, done.stdout + done.stderr)
    const missing = firstReview(e, [{ skill: later, sourceCommit, teamCommit }])
    assert.equal(missing.code, 2, missing.stdout + missing.stderr)
    assert.ok(missing.stderr.includes(`그 원본에 내보낼 스킬 디렉터리가 없다: ${later}`))
  })

  test("첫 부모 이력에 있는 기준 뒤의 커밋을 각각 보여 준다", (t) => {
    const e = setup(t, false)
    const source = git(e.repo, ["rev-parse", "HEAD"])
    const baseline = git(e.team, ["rev-parse", "HEAD"])
    write(join(e.team, "skills", e.skill, "a.md"), "a\n")
    const first = publishTeam(e)
    write(join(e.team, "skills", e.skill, "b.md"), "b\n")
    const second = publishTeam(e)
    const reviewFile = join(e.repo, "first.json")
    write(reviewFile, JSON.stringify([{ skill: e.skill, sourceCommit: source, teamCommit: baseline }]))
    const result = run(e, "--first-review", reviewFile)
    assert.equal(result.code, 3, result.stdout + result.stderr)
    assert.match(result.stdout, new RegExp(`첫 대조 기준 뒤의 팀 변경 \\(${baseline} → ${second}\\)`))
    assert.match(result.stdout, new RegExp(`${first} \\(팀 PR 링크를 찾지 못했다\\)\\n    추가 skills/${e.skill}/a.md`))
    assert.match(result.stdout, new RegExp(`${second} \\(팀 PR 링크를 찾지 못했다\\)\\n    추가 skills/${e.skill}/b.md`))
  })

  test("첫 부모 이력에 없는 기준은 같은 스킬 내용의 머지 커밋부터 대조한다", (t) => {
    const e = setup(t, false)
    const source = git(e.repo, ["rev-parse", "HEAD"])
    git(e.team, ["checkout", "-q", "-b", "export-line"])
    write(join(e.team, "skills", e.skill, "exported.md"), "export\n")
    git(e.team, ["add", "-A"])
    git(e.team, ["commit", "-q", "-m", "export"])
    const exported = git(e.team, ["rev-parse", "HEAD"])
    git(e.team, ["checkout", "-q", "main"])
    git(e.team, ["merge", "-q", "--no-ff", "-m", "merge export", "export-line"])
    const merge = git(e.team, ["rev-parse", "HEAD"])
    git(e.team, ["push", "-q", "origin", "HEAD:main"])
    assert.equal(git(e.team, ["rev-parse", `${merge}^2`]), exported)
    write(join(e.team, "skills", e.skill, "a.md"), "a\n")
    const first = publishTeam(e)
    write(join(e.team, "skills", e.skill, "b.md"), "b\n")
    const second = publishTeam(e)
    const line = git(e.team, ["rev-list", "--first-parent", "origin/main"])
    assert.equal(line.split("\n").includes(exported), false)
    const reviewFile = join(e.repo, "first.json")
    write(reviewFile, JSON.stringify([{ skill: e.skill, sourceCommit: source, teamCommit: exported }]))
    const result = run(e, "--first-review", reviewFile)
    assert.equal(result.code, 3, result.stdout + result.stderr)
    assert.match(result.stdout, new RegExp(`첫 대조 기준 뒤의 팀 변경 \\(${merge} → ${second}\\)`))
    assert.match(result.stdout, new RegExp(`${first} \\(팀 PR 링크를 찾지 못했다\\)\\n    추가 skills/${e.skill}/a.md`))
    assert.match(result.stdout, new RegExp(`${second} \\(팀 PR 링크를 찾지 못했다\\)\\n    추가 skills/${e.skill}/b.md`))
    assert.doesNotMatch(result.stdout, new RegExp(`${second} \\(팀 PR 링크를 찾지 못했다\\)\\n    추가 skills/${e.skill}/a.md`))
  })

  test("편입 머지의 스킬 내용이 다르면 최신 커밋으로 보이지 않고 실패한다", (t) => {
    const e = setup(t, false)
    const source = git(e.repo, ["rev-parse", "HEAD"])
    git(e.team, ["checkout", "-q", "-b", "export-line"])
    write(join(e.team, "skills", e.skill, "exported.md"), "export\n")
    git(e.team, ["add", "-A"])
    git(e.team, ["commit", "-q", "-m", "export"])
    const exported = git(e.team, ["rev-parse", "HEAD"])
    git(e.team, ["checkout", "-q", "main"])
    write(join(e.team, "skills", e.skill, "on-main.md"), "main\n")
    git(e.team, ["add", "-A"])
    git(e.team, ["commit", "-q", "-m", "main only"])
    git(e.team, ["merge", "-q", "--no-ff", "-m", "merge export", "export-line"])
    const merge = git(e.team, ["rev-parse", "HEAD"])
    git(e.team, ["push", "-q", "origin", "HEAD:main"])
    write(join(e.team, "skills", e.skill, "later.md"), "later\n")
    const tip = publishTeam(e)
    const reviewFile = join(e.repo, "first.json")
    write(reviewFile, JSON.stringify([{ skill: e.skill, sourceCommit: source, teamCommit: exported }]))
    const result = run(e, "--first-review", reviewFile)
    assert.equal(result.code, 2, result.stdout + result.stderr)
    assert.match(result.stderr, new RegExp(`기준의 스킬 내용이 편입 머지와 다르다: ${exported} ${merge}`))
    assert.match(result.stderr, /편입 지점으로 적어 다시 실행한다/)
    assert.equal(result.stdout.includes(tip), false)
    assert.equal(result.stdout.includes("첫 대조 기준 뒤의 팀 변경"), false)
  })
})

test("팀에 browser 링크가 없으면 스킬과 드라이버가 없다고 알린다", (t) => {
  const e = setup(t)
  nestSources(e)
  write(join(e.repo, "skills/browser/SKILL.md"), "# Browser\n")
  write(join(e.repo, "skills/browser/browser-driver/browser_driver.ts"), "export {}\n")
  const done = run(e)
  assert.equal(done.code, 1, done.stderr)
  assert.match(done.stdout, /없음 +skills\/browser\/SKILL\.md/)
  assert.match(done.stdout, /없음 +skills\/browser\/browser-driver\/browser_driver\.ts/)
  assert.ok(!done.stdout.includes("tools/browser-driver"))
  assert.ok(!existsSync(join(e.team, "skills/browser")))
})

describe("export-to-team 의 변경 이력 조각", () => {
  test("조각은 내보내지 않고 어긋남으로도 보지 않는다", (t) => {
    const e = setup(t)
    write(join(e.repo, e.skill, "changes", "add-x.minor.md"), "- 새 기능\n")
    publishSource(e)
    apply(e)
    assert.ok(existsSync(join(e.team, "skills", e.skill, "NOTE.md")))
    assert.ok(!existsSync(join(e.team, "skills", e.skill, "changes")))
    assert.equal(run(e).code, 0)
  })

  test("팀 사본에 이미 있는 조각도 어긋남이 아니다", (t) => {
    const e = setup(t)
    publishSource(e)
    apply(e)
    write(join(e.team, "skills", e.skill, "changes", "old.minor.md"), "- 옛 조각\n")
    assert.equal(run(e).code, 0)
  })
})

describe("export-to-team 의 팀 PR 브랜치 갱신", () => {
  const branch = "export/refresh"

  function commitTeam(e: Env): string {
    git(e.team, ["add", "-A"])
    git(e.team, ["commit", "-m", "export"])
    return git(e.team, ["rev-parse", "HEAD"])
  }

  test("최신 팀 main을 합치고 팀 변경 이력 조각을 남기면서 같은 브랜치에 다시 내보낸다", (t) => {
    const e = setup(t)
    git(e.team, ["checkout", "-b", branch])
    apply(e)
    const skill = join(e.team, "skills", e.skill)
    const fragment = join(skill, "changes", "refresh.patch.md")
    write(fragment, "- 팀 배포 기록\n")
    write(join(skill, "stale.md"), "옛 내보내기\n")
    const oldHead = commitTeam(e)
    git(e.team, ["checkout", "main"])
    write(join(e.team, "README.md"), "팀 main의 최신 변경\n")
    const main = publishTeam(e)
    git(e.team, ["checkout", branch])
    write(join(e.repo, e.skill, "NOTE.md"), "리뷰 반영\n")
    const sourceCommit = publishSource(e)

    assert.match(run(e, "--apply").stderr, /HEAD를 최신 팀 main과 맞춘다/)
    const done = run(e, "--update-branch", branch, "--source-ref", sourceCommit)
    assert.equal(done.code, 0, done.stderr)
    assert.equal(git(e.team, ["branch", "--show-current"]), branch)
    assert.equal(git(e.team, ["rev-parse", "HEAD^1"]), oldHead)
    assert.equal(git(e.team, ["rev-parse", "HEAD^2"]), main)
    assert.equal(read(join(e.team, "README.md")), "팀 main의 최신 변경\n")
    assert.equal(read(fragment), "- 팀 배포 기록\n")
    assert.equal(read(join(skill, "NOTE.md")), "리뷰 반영\n")
    assert.ok(!existsSync(join(skill, "stale.md")))
    const record = JSON.parse(read(join(e.team, EXPORT_RECORD)))
    assert.equal(record.sourceCommit, sourceCommit)
    assert.equal(record.teamBase, main)
    assert.equal(record.beforeHash, hashSnapshot(new Map()))
  })

  test("팀 main과 병합이 충돌하면 내보내기와 갱신 기록 쓰기를 멈춘다", (t) => {
    const e = setup(t)
    const file = join(e.team, "README.md")
    write(file, "공통 내용\n")
    publishTeam(e)
    git(e.team, ["checkout", "-b", branch])
    apply(e)
    write(file, "PR의 변경\n")
    const oldHead = commitTeam(e)
    const oldRecord = read(join(e.team, EXPORT_RECORD))
    git(e.team, ["checkout", "main"])
    write(file, "main의 변경\n")
    publishTeam(e)
    git(e.team, ["checkout", branch])
    write(join(e.repo, e.skill, "NOTE.md"), "아직 내보내지 않을 변경\n")
    publishSource(e)

    const done = run(e, "--update-branch", branch)
    assert.equal(done.code, 2, done.stderr)
    assert.match(done.stderr, /최신 팀 main 병합에 실패해 내보내기를 멈췄다/)
    assert.match(done.stderr, /README\.md/)
    assert.equal(git(e.team, ["rev-parse", "HEAD"]), oldHead)
    assert.equal(read(join(e.team, EXPORT_RECORD)), oldRecord)
    assert.equal(read(join(e.team, "skills", e.skill, "NOTE.md")), "committed\n")
  })

  test("갱신할 브랜치가 다르거나 작업 파일이 깨끗하지 않으면 병합 전에 멈춘다", (t) => {
    const e = setup(t)
    const oldHead = git(e.team, ["rev-parse", "HEAD"])
    assert.match(run(e, "--update-branch", branch).stderr, /지정한 팀 PR 브랜치를 체크아웃/)
    assert.match(run(e, "--update-branch", "main").stderr, /지정한 팀 PR 브랜치를 체크아웃/)
    git(e.team, ["checkout", "-b", branch])
    write(join(e.team, "local.txt"), "작성 중\n")
    assert.match(run(e, "--update-branch", branch).stderr, /변경이 없고 모든 파일을 체크아웃/)
    assert.equal(git(e.team, ["rev-parse", "HEAD"]), oldHead)
    assert.equal(read(join(e.team, "local.txt")), "작성 중\n")
    assert.ok(!existsSync(join(e.team, EXPORT_RECORD)))
  })

  test("원본을 팀 main과 같은 내용으로 돌리면 이전 내보내기와 갱신 기록도 거둔다", (t) => {
    const e = setup(t)
    apply(e)
    rmSync(join(e.team, EXPORT_RECORD))
    publishTeam(e)
    acknowledge(e)
    const original = git(e.repo, ["rev-parse", "HEAD"])
    git(e.team, ["checkout", "-b", branch])
    write(join(e.repo, e.skill, "NOTE.md"), "되돌릴 변경\n")
    publishSource(e)
    apply(e)
    commitTeam(e)

    const done = run(e, "--update-branch", branch, "--source-ref", original)
    assert.equal(done.code, 0, done.stderr)
    assert.equal(read(join(e.team, "skills", e.skill, "NOTE.md")), "committed\n")
    assert.ok(!existsSync(join(e.team, EXPORT_RECORD)))
  })

  test("갱신 기록은 그대로이고 팀 PR 브랜치의 파일만 되돌렸어도 같다고 하지 않고 고친 파일을 적는다", (t) => {
    const e = setup(t)
    apply(e)
    publishTeam(e)
    git(e.team, ["checkout", "-b", branch])
    write(join(e.team, "skills", e.skill, "NOTE.md"), "PR 에서만 고침\n")
    commitTeam(e)
    const done = run(e, "--update-branch", branch)
    assert.equal(done.code, 0, done.stderr)
    assert.equal(git(e.team, ["status", "--porcelain"]), `M skills/${e.skill}/NOTE.md`)
    assert.ok(done.stdout.includes(`팀 저장소에 내보냈다:\n  다름   skills/${e.skill}/NOTE.md\n`), done.stdout)
  })

  test("공용 파일이 이미 최신이어도 팀 main이 바뀌면 갱신 기록의 기준을 맞춘다", (t) => {
    const e = setup(t)
    git(e.team, ["checkout", "-b", branch])
    apply(e)
    commitTeam(e)
    git(e.team, ["checkout", "main"])
    write(join(e.team, "README.md"), "팀 main의 최신 변경\n")
    const main = publishTeam(e)
    git(e.team, ["checkout", branch])

    const done = run(e, "--update-branch", branch)
    assert.equal(done.code, 0, done.stderr)
    assert.match(done.stdout, /함께 커밋한다/)
    assert.equal(git(e.team, ["status", "--porcelain"]), `M ${EXPORT_RECORD}`)
    assert.equal(JSON.parse(read(join(e.team, EXPORT_RECORD))).teamBase, main)
  })
})

describe("export-to-team 의 링크 옮기기", () => {
  test("두 원본 루트 사이의 상대 링크를 팀 배치로 옮긴다", (t) => {
    const e = setup(t)
    nestSources(e)
    write(join(e.repo, "skills/spec/NOTE.md"), "[규칙](../../export-only-skills/korean-check/NOTE.md)\n")
    publishSource(e)
    apply(e)
    assert.equal(read(join(e.team, "skills/spec/NOTE.md")), "[규칙](../korean-check/NOTE.md)\n")
    assert.equal(run(e).code, 0)
    assert.equal(run(e, "--source-ref", "HEAD").code, 0)
  })

  test("테스트 파일, 코드, Markdown 의 코드 부분은 그대로 둔다", (t) => {
    const e = setup(t)
    nestSources(e)
    const source = join(e.repo, "skills/plan")
    const testSource =
      '"""[문서](../../export-only-skills/korean-check/NOTE.md)"""\n' +
      'LINK = "[문서](../../export-only-skills/korean-check/NOTE.md)"\n' +
      'def test_x():\n    assert "./.claude" in "cd frontend && bun test ./.claude"\n'
    write(join(source, "tests/test_verify_task.py"), testSource)
    write(join(source, "tests/fixture.md"), "[문서](../NOTE.md)\n")
    const code =
      'safe = "cd frontend && bun test ./.claude\\ncd frontend && bun test ./.claude"\n' +
      'command = "python3 -m unittest -v ./.github/scripts/tests/test_sync.py"\n' +
      'command = "bun test ./pkg/scripts/profile/"\n' +
      'command = "go test ./..."\n' +
      'link = "[문서](../../export-only-skills/korean-check/NOTE.md)"\n'
    write(join(source, "example.py"), code)
    const markdown =
      "`[문서](../../export-only-skills/korean-check/NOTE.md)`\n" +
      "``[문서](../../export-only-skills/korean-check/NOTE.md) `code` ``\n" +
      "`여러 줄\n[문서](../../export-only-skills/korean-check/NOTE.md)`\n" +
      "```python\n" +
      code +
      "```\n" +
      "~~~markdown\n[문서](../../export-only-skills/korean-check/NOTE.md)\n~~~~\n" +
      "    [문서](../../export-only-skills/korean-check/NOTE.md)\n" +
      "평문 ./pkg/scripts/profile/\n" +
      "```미완성 코드 블록\n[문서](../../export-only-skills/korean-check/NOTE.md)\n"
    write(join(source, "NOTE.md"), markdown)
    publishSource(e)
    apply(e)
    const exported = join(e.team, "skills/plan")
    assert.equal(read(join(exported, "tests/test_verify_task.py")), testSource)
    assert.equal(read(join(exported, "tests/fixture.md")), "[문서](../NOTE.md)\n")
    assert.equal(read(join(exported, "example.py")), code)
    assert.equal(read(join(exported, "NOTE.md")), markdown)
  })

  test("Markdown 링크 주소만 옮긴다", (t) => {
    const e = setup(t)
    nestSources(e)
    const fence = "~~~~markdown\n[문서](../../export-only-skills/korean-check/NOTE.md)\n~~~~~\n"
    write(
      join(e.repo, "skills/plan/NOTE.md"),
      fence +
        '[문서](../../export-only-skills/korean-check/NOTE.md#section "제목")\n' +
        "[`문서`](<../../export-only-skills/korean-check/NOTE.md>)\n" +
        '[문서]: ../../export-only-skills/korean-check/NOTE.md "제목"\n' +
        "[폴더](../../export-only-skills/korean-check/)\n" +
        "[같은](./NOTE.md) [위](../spec/NOTE.md)\n" +
        '문자열 "../../export-only-skills/korean-check/NOTE.md"\n',
    )
    publishSource(e)
    apply(e)
    assert.equal(
      read(join(e.team, "skills/plan/NOTE.md")),
      fence +
        '[문서](../korean-check/NOTE.md#section "제목")\n' +
        "[`문서`](<../korean-check/NOTE.md>)\n" +
        '[문서]: ../korean-check/NOTE.md "제목"\n' +
        "[폴더](../korean-check)\n" +
        "[같은](./NOTE.md) [위](../spec/NOTE.md)\n" +
        '문자열 "../../export-only-skills/korean-check/NOTE.md"\n',
    )
  })

  // plan 의 NOTE.md 를 내보낸 뒤의 팀 사본을 돌려준다
  function exportedNote(t: Parameters<typeof setup>[0], markdown: string): string {
    const e = setup(t)
    nestSources(e)
    write(join(e.repo, "skills/plan/NOTE.md"), markdown)
    publishSource(e)
    apply(e)
    return read(join(e.team, "skills/plan/NOTE.md"))
  }

  test("파일 이름이 한글이나 특수 문자로 시작해도 폴더와 이름 사이의 / 를 지우지 않는다", (t) => {
    assert.equal(
      exportedNote(
        t,
        "[같은 스킬](./references/규칙.md) [옆 스킬](../spec/%EA%B7%9C%EC%B9%99.md)\n" +
          "[다른 루트](../../export-only-skills/korean-check/규칙.md#절)\n" +
          "[빈칸](<../../export-only-skills/korean-check/(초안) a.md>)\n" +
          "[폴더](../../export-only-skills/korean-check/#절) [폴더](<../../export-only-skills/korean-check/>)\n",
      ),
      "[같은 스킬](./references/규칙.md) [옆 스킬](../spec/%EA%B7%9C%EC%B9%99.md)\n" +
        "[다른 루트](../korean-check/규칙.md#절)\n" +
        "[빈칸](<../korean-check/(초안) a.md>)\n" +
        "[폴더](../korean-check#절) [폴더](<../korean-check>)\n",
    )
  })

  test("한 줄짜리 ```코드``` 는 코드 블록을 열지 않아 그 뒤의 링크도 옮긴다", (t) => {
    assert.equal(exportedNote(t, "```npm test``` 로 확인한다.\n\n[문서](../../export-only-skills/korean-check/NOTE.md)\n"), "```npm test``` 로 확인한다.\n\n[문서](../korean-check/NOTE.md)\n")
  })

  test("목록 표시와 같은 줄에서 연 코드 블록 안은 두고 닫힌 뒤의 링크는 옮긴다", (t) => {
    const block = "1. ```markdown\n   [예시](../../export-only-skills/korean-check/NOTE.md)\n   ```\n"
    assert.equal(exportedNote(t, block + "\n[문서](../../export-only-skills/korean-check/NOTE.md)\n"), block + "\n[문서](../korean-check/NOTE.md)\n")
  })

  test("깊은 목록 항목과 문단의 이어지는 줄은 네 칸을 들여 써도 링크를 옮긴다", (t) => {
    const link = "[문서](../../export-only-skills/korean-check/NOTE.md)"
    const moved = "[문서](../korean-check/NOTE.md)"
    const note = (prose: string) =>
      `- 하나\n  - 둘\n    - 셋 ${prose}\n\n      셋의 둘째 문단 ${prose}\n\n          목록 안의 코드 ${link}\n\n문단\n    이어지는 줄 ${prose}\n\n    코드 ${link}\n\n    코드의 둘째 줄 ${link}\n`
    assert.equal(exportedNote(t, note(link)), note(moved))
  })

  test("짝이 없는 백틱은 다른 문단, 제목, 목록 항목, 표의 행에 있는 백틱과 짝짓지 않는다", (t) => {
    const note = (link: string) =>
      `백틱(\`)은 빼고 쓴다.\n\n${link} 의 \`규칙\`\n\n- 백틱(\`)\n- ${link} 의 \`규칙\`\n\n` +
      `# 백틱(\`)\n${link} 의 \`규칙\`\n\n` +
      `| 글자 | 문서 |\n| --- | --- |\n| \` | 백틱 |\n| \`가\` | ${link} |\n\n` +
      `글자 \\\`, \`\` 와 ${link} 의 \`규칙\`\n`
    assert.equal(exportedNote(t, note("[문서](../../export-only-skills/korean-check/NOTE.md)")), note("[문서](../korean-check/NOTE.md)"))
  })

  test("테스트 폴더의 Markdown 은 다른 스킬을 가리키는 링크도 고치지 않아 테스트 입력이 그대로다", (t) => {
    const e = setup(t)
    nestSources(e)
    const fixture = "[문서](../../../export-only-skills/korean-check/NOTE.md)\n"
    write(join(e.repo, "skills/plan/tests/fixture.md"), fixture)
    publishSource(e)
    apply(e)
    assert.equal(read(join(e.team, "skills/plan/tests/fixture.md")), fixture)
  })

  test("탭으로 들여 쓴 코드와, 제목이나 가로줄로 목록이 끝난 뒤의 네 칸 들여 쓴 코드는 링크를 옮기지 않는다", (t) => {
    const link = "[문서](../../export-only-skills/korean-check/NOTE.md)"
    const note = `문단\n\n\t탭 코드 ${link}\n\n- 하나\n# 제목\n\n    제목 뒤 코드 ${link}\n\n* * *\n\n    가로줄 뒤 코드 ${link}\n`
    assert.equal(exportedNote(t, note), note)
  })

  test("목록 항목의 이어지는 줄을 들여 쓰지 않아도 그 항목의 다음 문단에 있는 링크를 옮긴다", (t) => {
    const note = (link: string) => `- 하나\n들여 쓰지 않고 이어지는 줄\n\n    같은 항목의 다음 문단 ${link}\n`
    assert.equal(exportedNote(t, note("[문서](../../export-only-skills/korean-check/NOTE.md)")), note("[문서](../korean-check/NOTE.md)"))
  })

  test("표의 앞 행에 짝 없는 백틱이 있어도 다음 행의 백틱 앞에 있는 링크를 옮긴다", (t) => {
    const note = (link: string) => `| 글자 | 뜻 |\n| --- | --- |\n| \` | 백틱 |\n| ${link} | \`가\` |\n`
    assert.equal(exportedNote(t, note("[문서](../../export-only-skills/korean-check/NOTE.md)")), note("[문서](../korean-check/NOTE.md)"))
  })

  test("검토 에이전트 본문을 부르는 스킬의 review-agents 로 넣고 링크를 그 자리에서 푼다", (t) => {
    const e = setup(t)
    nestSources(e)
    const body = "검토 본문이다.\n" + "[계획](../skills/plan/references/task-create.md#phase)\n" + "[실행](../skills/implementation/references/executor-routing.md)\n"
    for (const name of ["critic", "code-reviewer", "verifier"]) {
      write(join(e.repo, "agents", `${name}.md`), `---\nname: ${name}\ndescription: 검토\ntools: Read, Grep, Glob, Bash\ndisallowedTools: Write, Edit\n---\n\n${body}`)
    }
    publishSource(e)
    apply(e)
    const planCopy = read(join(e.team, "skills/plan/references/review-agents/critic.md"))
    const implCopy = read(join(e.team, "skills/implementation/references/review-agents/critic.md"))
    const specCopy = read(join(e.team, "skills/spec/references/review-agents/critic.md"))
    assert.match(planCopy, /^---\nname: critic\n/)
    assert.match(planCopy, /검토 본문이다/)
    assert.match(planCopy, /\[계획\]\(\.\.\/task-create\.md#phase\)/)
    assert.match(planCopy, /\[실행\]\(\.\.\/\.\.\/\.\.\/implementation\/references\/executor-routing\.md\)/)
    assert.match(implCopy, /\[계획\]\(\.\.\/\.\.\/\.\.\/plan\/references\/task-create\.md#phase\)/)
    assert.match(implCopy, /\[실행\]\(\.\.\/executor-routing\.md\)/)
    assert.match(specCopy, /\[계획\]\(\.\.\/\.\.\/\.\.\/plan\/references\/task-create\.md#phase\)/)
    assert.ok(existsSync(join(e.team, "skills/verify/references/review-agents/code-reviewer.md")))
    assert.ok(existsSync(join(e.team, "skills/verify/references/review-agents/verifier.md")))
    assert.ok(!existsSync(join(e.team, "skills/verify/references/review-agents/critic.md")))
    assert.ok(!existsSync(join(e.team, "skills/technical-design/references/review-agents/code-reviewer.md")))
    assert.ok(existsSync(join(e.team, "skills/technical-design/references/review-agents/critic.md")))
    assert.ok(!existsSync(join(e.team, "skills/content-preview/references/review-agents")))
    assert.ok(!existsSync(join(e.team, "skills/docs-audit/references/review-agents")))
    assert.equal(run(e).code, 0)
  })

  test("에이전트 디렉터리가 있는데 필요한 본문이 없으면 2 다", (t) => {
    const e = setup(t)
    nestSources(e)
    write(join(e.repo, "agents/critic.md"), "---\nname: critic\n---\n\n검토 본문이다.\n")
    publishSource(e)
    const done = run(e, "--apply")
    assert.equal(done.code, 2, done.stdout + done.stderr)
    assert.match(done.stderr, /검토 에이전트 본문이 없다: agents\/code-reviewer\.md/)
  })

  function writeAgents(e: Env, critic = "검토 본문이다.\n"): void {
    for (const name of ["code-reviewer", "verifier"]) write(join(e.repo, "agents", `${name}.md`), "검토 본문이다.\n")
    write(join(e.repo, "agents/critic.md"), critic)
  }

  test("검토 에이전트 본문에 개인 스킬 이름이 하나라도 있으면 내보내지 않고, 내보내는 스킬 이름은 막지 않는다", (t) => {
    const e = setup(t)
    nestSources(e)
    write(join(e.repo, "skills/private-tool/NOTE.md"), "개인 스킬\n")
    writeAgents(e, "`plan` 과 technical-design 을 읽는다.\nprivate-tool 로 보고한다.\n")
    publishSource(e)
    for (const args of [[], ["--apply"]]) {
      const done = run(e, ...args)
      assert.equal(done.code, 2, done.stdout + done.stderr)
      assert.match(done.stderr, /보내면 안 되는 이름이 있다: agents\/critic\.md:2: private-tool/)
    }
    assert.equal(git(e.team, ["status", "--porcelain"]), "")

    writeAgents(e, "`plan` 과 technical-design 을 읽는다.\n")
    publishSource(e)
    apply(e)
    assert.equal(read(join(e.team, "skills/plan/references/review-agents/critic.md")), "`plan` 과 technical-design 을 읽는다.\n")
  })

  test("작업 트리가 원본 main 보다 뒤처져 새 개인 스킬이 없어도 그 이름이 든 검토 에이전트 본문을 내보내지 않는다", (t) => {
    const e = setup(t)
    nestSources(e)
    writeAgents(e)
    publishSource(e)
    git(e.repo, ["branch", "stale"])
    write(join(e.repo, "skills/private-tool/NOTE.md"), "개인 스킬\n")
    write(join(e.repo, "export-only-skills/draft/NOTE.md"), "개인 스킬\n")
    writeAgents(e, "검토 본문이다.\nprivate-tool 로 보고한다.\n`draft` 를 읽는다.\n")
    publishSource(e)
    git(e.repo, ["checkout", "stale"])
    assert.ok(!existsSync(join(e.repo, "skills/private-tool/NOTE.md")))
    for (const args of [["--apply"], ["--source-ref", "origin/main"]]) {
      const done = run(e, ...args)
      assert.equal(done.code, 2, args.join(" ") + done.stdout + done.stderr)
      assert.match(done.stderr, /보내면 안 되는 이름이 있다: agents\/critic\.md:2: private-tool/)
    }
    assert.equal(git(e.team, ["status", "--porcelain"]), "")

    git(e.repo, ["checkout", "main"])
    writeAgents(e, "`draft` 를 읽는다.\n")
    publishSource(e)
    git(e.repo, ["checkout", "stale"])
    const other = run(e, "--apply")
    assert.equal(other.code, 2, other.stdout + other.stderr)
    assert.match(other.stderr, /보내면 안 되는 이름이 있다: agents\/critic\.md:1: draft/)
  })

  test("내보낼 커밋에서 지운 개인 스킬도 작업 트리에 있으면 그 이름을 막는다", (t) => {
    const e = setup(t)
    nestSources(e)
    writeAgents(e, "private-tool 로 보고한다.\n")
    publishSource(e)
    write(join(e.repo, "skills/private-tool/NOTE.md"), "개인 스킬\n")
    const done = run(e, "--apply")
    assert.equal(done.code, 2, done.stdout + done.stderr)
    assert.match(done.stderr, /보내면 안 되는 이름이 있다: agents\/critic\.md:1: private-tool/)
    assert.equal(git(e.team, ["status", "--porcelain"]), "")
  })

  test("첫 대조의 옛 원본 기준에만 있던 개인 스킬 이름은 내보낼 내용이 아니라 대조를 막지 않는다", (t) => {
    const e = setup(t, false)
    nestSources(e)
    write(join(e.repo, "skills/private-tool/NOTE.md"), "개인 스킬\n")
    writeAgents(e, "private-tool 로 보고한다.\n")
    const sourceCommit = publishSource(e)
    git(e.repo, ["rm", "-q", "-r", "skills/private-tool"])
    rmSync(join(e.repo, "skills/private-tool"), { recursive: true, force: true })
    writeAgents(e)
    publishSource(e)
    const file = join(e.repo, "first.json")
    write(file, JSON.stringify([{ skill: "plan", sourceCommit, teamCommit: git(e.team, ["rev-parse", "HEAD"]) }]))
    const done = run(e, "--first-review", file)
    assert.equal(done.code, 3, done.stdout + done.stderr)
    assert.ok(done.stdout.includes("skills/plan/references/review-agents/critic.md"), done.stdout)
  })

  test("검토 에이전트 본문이 링크면 가리키는 개인 파일을 내보내지 않고, 작업 트리에서 빠졌으면 빈 본문으로 비교하지 않는다", (t) => {
    const e = setup(t)
    nestSources(e)
    writeAgents(e)
    const critic = join(e.repo, "agents/critic.md")
    rmSync(critic)
    const missing = run(e)
    assert.equal(missing.code, 2, missing.stdout + missing.stderr)
    assert.match(missing.stderr, /검토 에이전트 본문이 없다: agents\/critic\.md/)

    write(join(e.repo, "private.md"), "개인 설정\n")
    symlinkSync("../private.md", critic)
    publishSource(e)
    for (const args of [[], ["--apply"]]) {
      const done = run(e, ...args)
      assert.equal(done.code, 2, done.stdout + done.stderr)
      assert.match(done.stderr, /원본 스킬에 일반 파일이 아닌 경로가 있다: agents\/critic\.md/)
    }
    assert.equal(git(e.team, ["status", "--porcelain"]), "")
  })

  test("어긋남 줄은 경로 조각 순서로 낸다", (t) => {
    const e = setup(t)
    write(join(e.repo, e.skill, "a-c.md"), "x\n")
    write(join(e.repo, e.skill, "a", "b.md"), "x\n")
    const done = run(e)
    const lines = done.stdout.split("\n").filter((line) => line.includes(`skills/${e.skill}/`))
    assert.deepEqual(lines, [`  없음   skills/${e.skill}/NOTE.md`, `  없음   skills/${e.skill}/a/b.md`, `  없음   skills/${e.skill}/a-c.md`])
  })
})
