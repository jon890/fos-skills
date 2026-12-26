// 설정 참고 파일(<orch 루트>/config.reference.jsonc)의 생성과 갱신을 임시 저장소로 본다.
// 최초 생성, 같은 번들의 재호출, 번들이 바뀐 뒤 갱신, 워크트리와 ORCH_DIR, 쓰기 실패 뒤 재시도, Git 제외, 사용자 파일 보존,
// 진입점이 루트 없는 저장소와 --machine 호출에서 파일을 만들지 않는 것을 확인한다.
// 프로세스를 띄우지 않는다. 저장소는 git 메모리 가짜(modules/testkit/git-memory.ts)이고 테스트마다 withRun 으로 끼운다.
// 가짜가 모르는 `ls-files --error-unmatch` 는 이 파일의 tracked 목록(`git add` 로 더한 파일)으로 답한다.
// 진입점은 main 을 함수로 부르고(in-process.ts), 진입점이 띄우는 생성기는 이 프로세스에서 부른다(reference-inproc.ts).
import assert from "node:assert/strict"
import type { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, relative } from "node:path"
import { afterEach, test } from "node:test"
import { fileURLToPath } from "node:url"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { main as entry } from "../../bin/orch.ts"
import { startScript } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { withInprocReference } from "../../tests/helpers/reference-inproc.ts"
import { activeKeys } from "../core/config-schema.ts"
import { main as generate } from "./config-reference.ts"
import { parseReference } from "../lib/config-reference-file.schema.ts"
import { refreshReference, renderReference } from "../lib/setup/config-reference.ts"
import { readStamp, referenceStamp, refreshInChild, RETRY_MS } from "../lib/config-reference-stamp.ts"
import { withRun } from "../lib/proc.ts"
import type { RunOptions, RunResult } from "../lib/proc.ts"

const SCRIPTS = fileURLToPath(new URL("..", import.meta.url))
const cleanup: string[] = []
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const memory = new MemoryGit()
// git 이 추적하는 파일(절대 경로). 가짜의 `add` 와 함께 더한다
const tracked = new Set<string>()

function gitRun(argv: string[], opts: RunOptions = {}): RunResult {
  if (argv[0] !== "git") return { code: 127, stdout: "", stderr: `테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}\n`, timedOut: false }
  const args = argv.slice(1)
  let cwd = opts.cwd ?? process.cwd()
  if (args[0] === "-C") cwd = args.splice(0, 2)[1]
  if (args[0] === "ls-files" && args[1] === "--error-unmatch" && args[2] === "--" && args.length === 4) {
    const file = isAbsolute(args[3]) ? args[3] : join(cwd, args[3])
    return { code: tracked.has(file) ? 0 : 1, stdout: "", stderr: "", timedOut: false }
  }
  return memory.run(args, { cwd })
}

const git = (cwd: string, ...args: string[]) => {
  const done = memory.run(args, { cwd })
  assert.equal(done.code, 0, `git ${args.join(" ")}: ${done.stderr}`)
}

const track = (repo: string, file: string) => {
  git(repo, "add", relative(repo, file))
  tracked.add(file)
}

// 본문의 git 호출(제품 코드의 lib/proc.ts run)을 메모리 가짜로 보낸다
const gitTest = (name: string, body: () => void) => test(name, () => withRun(gitRun, body))

function gitRepo(orch = true): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "config-reference-")))
  cleanup.push(dir)
  git(dir, "init", "-q", "-b", "main", dir)
  git(dir, "commit", "-q", "--allow-empty", "-m", "init")
  if (orch) mkdirSync(join(dir, ".orch"))
  return dir
}

// 지문만 바꿀 수 있는 가짜 번들. 렌더링은 실제 검사표를 쓴다
function fakeBundle(version: string): string {
  const bundle = realpathSync(mkdtempSync(join(tmpdir(), "config-reference-bundle-")))
  cleanup.push(bundle)
  const scripts = join(bundle, "skills", "orch", "scripts")
  mkdirSync(join(scripts, "core"), { recursive: true })
  mkdirSync(join(scripts, "lib", "setup"), { recursive: true })
  writeFileSync(join(scripts, "core", "a.ts"), "export {}\n")
  writeFileSync(join(scripts, "lib", "setup", "config-reference.ts"), "export {}\n")
  mkdirSync(join(bundle, ".claude-plugin"))
  writeFileSync(join(bundle, ".claude-plugin", "plugin.json"), JSON.stringify({ version }))
  return scripts
}

const reference = (repo: string) => join(repo, ".orch", "config.reference.jsonc")
const status = (repo: string) => memory.run(["status", "--porcelain"], { cwd: repo }).stdout

gitTest("참고 파일이 없으면 활성 키의 기본값으로 만들고 Git 변경에 나타나지 않는다", () => {
  const repo = gitRepo()
  const result = refreshReference(repo, { scriptsDir: SCRIPTS })
  assert.equal(result.status, "written")
  const text = readFileSync(reference(repo), "utf8")
  const parsed = parseReference(text) as Record<string, Record<string, unknown>>
  for (const { section, key, doc } of activeKeys()) {
    if (doc.default.kind === "value") assert.deepEqual(parsed[section][key], doc.default.value, `${section}.${key}`)
    else {
      assert.ok(!(key in (parsed[section] ?? {})), `${section}.${key} 는 주석이어야 한다`)
      assert.ok(text.includes(`// ${JSON.stringify(key)}: 기본값 `), `${section}.${key} 의 주석 줄이 없다`)
    }
  }
  assert.equal(parsed.issues.scope, "feature")
  assert.ok(!text.includes('"skipped_is_missing"'), "옛 설정은 넣지 않는다")
  assert.equal(status(repo), "", "git status 에 참고 파일이나 .orch 가 나타나면 안 된다")
})

gitTest("같은 번들로 다시 부르면 파일을 다시 쓰지 않는다", () => {
  const repo = gitRepo()
  refreshReference(repo, { scriptsDir: SCRIPTS })
  const before = statSync(reference(repo)).mtimeMs
  assert.equal(refreshReference(repo, { scriptsDir: SCRIPTS }).status, "unchanged")
  assert.equal(statSync(reference(repo)).mtimeMs, before)
})

gitTest("번들 지문이 바뀌면 새 지문으로 다시 쓴다", () => {
  const repo = gitRepo()
  const old = fakeBundle("1.0.0")
  assert.equal(refreshReference(repo, { scriptsDir: old }).status, "written")
  assert.equal(refreshReference(repo, { scriptsDir: old }).status, "unchanged")
  const before = referenceStamp(old).stamp
  writeFileSync(join(old, "core", "a.ts"), "export const DEFAULT = 2\n")
  assert.notEqual(referenceStamp(old).stamp, before, "같은 버전이어도 core 파일이 바뀌면 지문이 바뀐다")
  const next = fakeBundle("1.1.0")
  assert.notEqual(referenceStamp(old).stamp, referenceStamp(next).stamp)
  assert.equal(refreshReference(repo, { scriptsDir: next }).status, "written")
  assert.deepEqual(readStamp(reference(repo)), { kind: "ours", stamp: referenceStamp(next).stamp })
  assert.match(readFileSync(reference(repo), "utf8"), /version=1\.1\.0/)
})

gitTest("워크트리에서 불러도 주 checkout 의 orch 루트에 쓰고, ORCH_DIR 이 있으면 그 폴더에 쓴다", () => {
  const repo = gitRepo()
  const tree = join(repo, "..", `${repo.split("/").pop()}-wt`)
  cleanup.push(tree)
  git(repo, "worktree", "add", "-q", "-b", "wt", tree)
  assert.equal(refreshReference(tree, { scriptsDir: SCRIPTS }).status, "written")
  assert.ok(existsSync(reference(repo)))
  assert.ok(!existsSync(join(tree, ".orch")))
  const saved = process.env.ORCH_DIR
  process.env.ORCH_DIR = "custom-orch"
  try {
    mkdirSync(join(repo, "custom-orch"))
    const result = refreshReference(tree, { scriptsDir: SCRIPTS })
    assert.equal(result.file, join(repo, "custom-orch", "config.reference.jsonc"))
    assert.ok(existsSync(result.file))
  } finally {
    if (saved === undefined) delete process.env.ORCH_DIR
    else process.env.ORCH_DIR = saved
  }
})

gitTest("교체에 실패하면 이전 참고 파일을 남기고 다음 호출에서 다시 쓴다", () => {
  const repo = gitRepo()
  refreshReference(repo, { scriptsDir: fakeBundle("1.0.0") })
  const before = readFileSync(reference(repo), "utf8")
  const next = fakeBundle("2.0.0")
  assert.throws(
    () =>
      refreshReference(repo, {
        scriptsDir: next,
        rename: () => {
          throw new Error("디스크가 찼다")
        },
      }),
    /디스크가 찼다/,
  )
  assert.equal(readFileSync(reference(repo), "utf8"), before)
  assert.equal(
    readdirSync(join(repo, ".orch")).some((name) => name.includes(".tmp")),
    false,
    "임시 파일이 남으면 안 된다",
  )
  assert.equal(refreshReference(repo, { scriptsDir: next }).status, "written")
  assert.match(readFileSync(reference(repo), "utf8"), /version=2\.0\.0/)
})

gitTest("표지 없는 같은 이름 파일과 Git 이 추적하는 파일은 보존한다", () => {
  const repo = gitRepo()
  writeFileSync(reference(repo), '{ "mine": true }\n')
  assert.equal(refreshReference(repo, { scriptsDir: SCRIPTS }).status, "kept-user")
  assert.equal(readFileSync(reference(repo), "utf8"), '{ "mine": true }\n')
  const other = gitRepo()
  writeFileSync(reference(other), renderReference({ stamp: "old", version: "0" }))
  track(other, reference(other))
  assert.equal(refreshReference(other, { scriptsDir: SCRIPTS }).status, "kept-tracked")
  assert.match(readFileSync(reference(other), "utf8"), /stamp=old/)
})

gitTest("orch 루트가 없으면 create 없이는 만들지 않고, create 면 루트를 만들어 Git 에서 제외한다", () => {
  const repo = gitRepo(false)
  assert.equal(refreshReference(repo, { scriptsDir: SCRIPTS }).status, "no-root")
  assert.ok(!existsSync(join(repo, ".orch")))
  assert.equal(refreshReference(repo, { scriptsDir: SCRIPTS, create: true }).status, "written")
  assert.equal(status(repo), "")
})

gitTest("가벼운 갱신 확인은 지문이 같으면 생성기를 띄우지 않고, 낡았거나 없을 때만 띄운다", () => {
  const repo = gitRepo()
  const calls: string[][] = []
  const spawn = ((_cmd: string, args: string[]) => {
    calls.push(args)
    return { status: 0, error: undefined }
  }) as unknown as typeof spawnSync
  assert.equal(refreshInChild(repo, SCRIPTS, spawn), "spawned")
  assert.equal(calls.length, 1)
  assert.ok(calls[0].some((arg) => basename(arg) === "config-reference.ts" && basename(dirname(arg)) === "config"))
  refreshReference(repo, { scriptsDir: SCRIPTS })
  assert.equal(refreshInChild(repo, SCRIPTS, spawn), "current")
  assert.equal(calls.length, 1)
  assert.equal(refreshInChild(gitRepo(false), SCRIPTS, spawn), "no-root")
  assert.equal(calls.length, 1)
})

test("진입점은 orch 루트가 있는 저장소에서 참고 파일을 만들고, --machine 호출과 루트 없는 저장소에서는 만들지 않는다", async () => {
  const env = { ORCH_SCRIPTS_DIR: SCRIPTS, ORCH_OUTPUT: "", ORCH_DIR: undefined, ORCH_CONTEXT: undefined, ORCH_ENTRY_HOP: undefined, CLAUDE_CONFIG_DIR: join(tmpdir(), "no-claude-profile") }
  const runner = (argv: string[], opts: RunOptions) => gitRun(argv, opts)
  const calls: string[][] = []
  const orch = async (cwd: string, args: string[], extra: Record<string, string> = {}) => {
    const result = await withInprocReference(() => inProcess(() => entry(["config", ...args], startScript), { cwd, env: { ...env, ...extra }, runner }), calls)
    assert.deepEqual(result.spawned, [], "자식 프로세스를 띄우지 않는다")
    return result
  }
  // git 밖 폴더는 그 폴더가 orch 루트의 기준이다. 저장소 안의 --machine 은 진입점이 --repo 를 채워 config 명령이 거절하므로 git 밖에서 본다
  const plain = realpathSync(mkdtempSync(join(tmpdir(), "config-reference-machine-")))
  cleanup.push(plain)
  mkdirSync(join(plain, ".orch"))
  const machine = await orch(plain, ["show", "--machine"], { ORCH_MACHINE_CONFIG: join(plain, "machine.json") })
  assert.equal(machine.code, 0, machine.stderr)
  assert.ok(!existsSync(reference(plain)), "--machine 호출은 저장소 파일을 만들지 않는다")
  const repo = gitRepo()
  const help = await orch(repo, ["show", "--help"])
  assert.ok(!existsSync(reference(repo)), `도움말 호출은 파일을 만들지 않는다: ${help.stderr}`)
  const shown = await orch(repo, ["show"])
  assert.equal(shown.code, 0, shown.stderr)
  assert.ok(existsSync(reference(repo)), shown.stderr)
  assert.deepEqual(calls, [["--repo", repo]], "생성기는 루트가 있는 저장소의 show 에서 한 번만 불렸다")
  const bare = gitRepo(false)
  const none = await orch(bare, ["show"])
  assert.equal(none.code, 0, none.stderr)
  assert.ok(!existsSync(join(bare, ".orch")), "루트가 없는 저장소에는 만들지 않는다")
})

const stub = (status: number, calls: string[][]) =>
  ((_cmd: string, args: string[]) => {
    calls.push(args)
    return { status, error: undefined }
  }) as unknown as typeof spawnSync

gitTest("생성기가 실패하면 같은 지문으로 일정 시간 다시 띄우지 않고, 시간이 지나면 다시 시도한다", () => {
  const repo = gitRepo()
  const bundle = fakeBundle("1.0.0")
  const calls: string[][] = []
  const now = Date.now()
  assert.equal(refreshInChild(repo, bundle, stub(1, calls), now), "failed")
  assert.equal(refreshInChild(repo, bundle, stub(1, calls), now + 1000), "held")
  assert.equal(calls.length, 1, "실패 직후에는 명령마다 생성기를 띄우지 않는다")
  assert.equal(refreshInChild(repo, bundle, stub(0, calls), now + RETRY_MS + 1), "spawned")
  assert.equal(calls.length, 2)
})

test("생성기는 참고 파일을 쓰지 못하면 진입점이 다시 띄우기까지 기다리는 시간을 그대로 알린다", async () => {
  const repo = withRun(gitRun, () => gitRepo())
  // 임시 파일 자리에 폴더가 있으면 쓰지 못한다
  mkdirSync(join(`${reference(repo)}.${process.pid}.tmp`, "막음"), { recursive: true })
  const done = await inProcess(() => generate(["--repo", repo]), [], { runner: gitRun })
  assert.equal(done.code, 1, done.stderr)
  assert.match(done.stderr, new RegExp(`이전 파일을 그대로 두고 ${RETRY_MS / 60_000}분 뒤의 orch 실행에서 다시 시도한다`))
})

gitTest("Git 이 추적해 보존한 참고 파일은 번들이 바뀔 때까지 생성기를 다시 띄우지 않는다", () => {
  const repo = gitRepo()
  writeFileSync(reference(repo), renderReference({ stamp: "old", version: "0" }))
  track(repo, reference(repo))
  const bundle = fakeBundle("1.0.0")
  assert.equal(refreshReference(repo, { scriptsDir: bundle }).status, "kept-tracked")
  const calls: string[][] = []
  assert.equal(refreshInChild(repo, bundle, stub(0, calls), Date.now() + 10 * RETRY_MS), "held")
  assert.equal(calls.length, 0)
  assert.equal(refreshInChild(repo, fakeBundle("2.0.0"), stub(0, calls)), "spawned", "번들이 바뀌면 다시 확인한다")
})

gitTest("설치본은 낡은 참고 파일을 갱신하고, 체크아웃 번들은 orch 가 만든 파일을 덮어쓰지 않는다", () => {
  const repo = gitRepo()
  writeFileSync(reference(repo), renderReference({ stamp: "old", version: "0" }))
  const calls: string[][] = []
  assert.equal(refreshInChild(repo, fakeBundle("1.0.0"), stub(0, calls)), "spawned")
  assert.equal(refreshInChild(repo, SCRIPTS, stub(0, calls)), "current", "체크아웃은 있는 파일을 그대로 둔다")
  assert.equal(calls.length, 1)
})

gitTest("show --all 처럼 끝에 슬래시가 붙은 번들 경로와 진입점의 경로를 번갈아 써도 같은 지문으로 보고 다시 쓰지 않는다", () => {
  const repo = gitRepo()
  const bundle = fakeBundle("1.0.0")
  const slashed = `${bundle}/`
  assert.equal(referenceStamp(slashed).stamp, referenceStamp(bundle).stamp, "경로 끝 슬래시는 지문을 바꾸지 않는다")
  assert.equal(referenceStamp(relative(process.cwd(), bundle)).stamp, referenceStamp(bundle).stamp, "작업 폴더 기준 상대 경로도 같은 지문이다")
  assert.equal(refreshReference(repo, { scriptsDir: slashed }).status, "written")
  const calls: string[][] = []
  assert.equal(refreshInChild(repo, bundle, stub(0, calls)), "current", "진입점은 show --all 이 쓴 파일을 낡았다고 보지 않는다")
  assert.equal(calls.length, 0)
  assert.equal(refreshReference(repo, { scriptsDir: slashed }).status, "unchanged")
  assert.equal(refreshReference(repo, { scriptsDir: bundle }).status, "unchanged")
})

gitTest("Git 저장소가 아닌 폴더는 .orch 가 있어도 참고 파일을 확인하지 않는다", () => {
  const plain = realpathSync(mkdtempSync(join(tmpdir(), "config-reference-plain-")))
  cleanup.push(plain)
  mkdirSync(join(plain, ".orch"))
  const calls: string[][] = []
  assert.equal(refreshInChild(plain, fakeBundle("1.0.0"), stub(0, calls)), "no-root")
  assert.equal(calls.length, 0)
})

gitTest("표지는 참고 파일의 첫 줄에 있다", () => {
  assert.match(renderReference({ stamp: "abc", version: "1" }).split("\n")[0], /^\/\/ orch-config-reference stamp=abc /)
})
