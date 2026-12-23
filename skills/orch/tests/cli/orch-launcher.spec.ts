// 플러그인 루트의 실행기(bin/orch)와 install-cli 를 본다. 임시 설정 폴더와 가짜 번들만 쓴다.
// 번들 고르기는 lib/install-record.ts 와 같은 사례 표(fixtures/install-records.json)로 대조한다.
// 프로세스를 띄우지 않는다. 실행기는 require 해 판단 함수(resolveEntry, childCommand, exitCodeOf)를 tests/helpers/in-process.ts 의
// inProcess 안에서 부른다. 실행기 사본을 둔 자리마다 그 파일을 require 해 자리(__dirname)에 따른 고르기를 본다.
// 자식에게 표준 입출력과 신호를 넘기는 일은 node 가 맡는 동작으로 보고, 넘길 명령과 종료 코드로 바꾸는 판단만 본다.
// repo-script.md 의 한 줄 풀이(node -e)는 modules/testkit/inproc-bin.ts 의 evalNodeBin 으로 평가한다. install-cli 는 main 을 부른다.

import assert from "node:assert/strict"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { constants, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { evalNodeBin } from "../../../../modules/testkit/inproc-bin.ts"
import { main as orch } from "../../bin/orch.ts"
import { main as installCli } from "../../scripts/doctor/install-cli.ts"
import { CASES, layout } from "../fixtures/install-records.ts"
import { throughEntry } from "../helpers/entry-start.ts"
import { inProcess } from "../helpers/in-process.ts"

const LAUNCHER = fileURLToPath(new URL("../../../../bin/orch", import.meta.url))
const WRAPPER = fileURLToPath(new URL("../../bin/docker-label", import.meta.url))
const REPO_SCRIPT = fileURLToPath(new URL("../../templates/repo-script.md", import.meta.url))
const requireLauncher = createRequire(import.meta.url)

type Launcher = {
  resolveEntry: () => { entry: string } | { code: number }
  childCommand: (entry: string, argv: string[]) => string[]
  exitCodeOf: (code: number | null, signal: NodeJS.Signals | null) => number
}
type Result = { code: number; stdout: string; stderr: string; entry?: string }
let tmp: string

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "orch-launcher-")))
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

function env(extra: Record<string, string>): Record<string, string | undefined> {
  const base: Record<string, string | undefined> = { ...extra, HOME: extra.HOME ?? join(tmp, "nohome") }
  for (const key of ["CLAUDE_CONFIG_DIR", "ORCH_SCRIPTS_DIR", "ORCH_ENTRY_HOP"]) if (!(key in extra)) base[key] = undefined
  return base
}

// 그 자리의 실행기 파일이 고른 진입점. 고르지 못하면 code 와 안내다
async function launch(launcher: string, extra: Record<string, string>, cwd: string = tmp): Promise<Result> {
  const { resolveEntry } = requireLauncher(launcher) as Launcher
  let entry: string | undefined
  const done = await inProcess(
    () => {
      const chosen = resolveEntry()
      if ("entry" in chosen) entry = chosen.entry
      return "code" in chosen ? chosen.code : 0
    },
    { env: env(extra), cwd },
  )
  assert.deepEqual(done.spawned, [])
  return { code: done.code, stdout: done.stdout, stderr: done.stderr, entry }
}

const entryOf = (bundle: string) => join(bundle, "skills", "orch", "bin", "orch.ts")

// 가짜 진입점. lib/commands.ts 가 있어야 새 진입점으로 본다
function entry(bundle: string): void {
  mkdirSync(join(bundle, "skills", "orch", "bin"), { recursive: true })
  mkdirSync(join(bundle, "skills", "orch", "scripts", "lib"), { recursive: true })
  writeFileSync(join(bundle, "skills", "orch", "scripts", "lib", "commands.ts"), "")
  writeFileSync(entryOf(bundle), "")
}

function installRecord(config: string, entries: { scope: string; installPath: string }[]): void {
  mkdirSync(join(config, "plugins"), { recursive: true })
  writeFileSync(join(config, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "fos-skills@fos-skills": entries } }))
}

// repo-script.md 의 `ORCH=$(node -e '<코드>')` 줄을 평가한다. 셸과 node 를 띄우지 않는다
async function overlayLine(code: string, extra: Record<string, string>): Promise<{ status: number; stdout: string; stderr: string }> {
  const file = join(tmp, "overlay-line.cjs")
  writeFileSync(file, `#!/usr/bin/env node\n${code}\n`)
  let result = { code: 0, stdout: "", stderr: "" }
  // os.homedir() 가 읽는 HOME 은 이 프로세스의 환경이라 inProcess 로도 바꾼다
  await inProcess(
    () => {
      result = evalNodeBin([file], { env: env(extra), cwd: tmp })
      return 0
    },
    { env: env(extra), cwd: tmp },
  )
  return { status: result.code, stdout: result.stdout, stderr: result.stderr }
}

describe("번들 고르기 사례 표", () => {
  const snippet = readFileSync(REPO_SCRIPT, "utf8").match(/ORCH=\$\(node -e '(.*?)'\) && "\$ORCH"/)?.[1]
  assert.ok(snippet, "repo-script.md 에서 실행기를 푸는 줄을 찾지 못했다")
  for (const c of CASES) {
    test(c.name, async () => {
      const { config, path } = layout(tmp, c)
      for (const name of c.bundles) entry(path(name))
      // own 번들의 플러그인 루트에 실행기를 둔다
      const own = join(path("own"), "bin", "orch")
      mkdirSync(dirname(own), { recursive: true })
      copyFileSync(LAUNCHER, own)
      const r = await launch(own, { CLAUDE_CONFIG_DIR: config })
      const overlay = await overlayLine(snippet, { CLAUDE_CONFIG_DIR: config })
      if ("error" in c.expect) {
        assert.equal(r.code, 3, r.stdout)
        assert.match(r.stderr, /claude plugin (update|install) fos-skills@fos-skills/)
        assert.equal(overlay.status, 3, overlay.stderr)
      } else {
        assert.equal(r.code, 0, r.stderr)
        assert.equal(r.entry, entryOf(path(c.expect.bundle)))
        if (c.expect.bundle === "own") {
          assert.equal(overlay.status, 3, overlay.stderr)
        } else {
          assert.equal(overlay.status, 0, overlay.stderr)
          assert.equal(overlay.stdout.trim(), join(path(c.expect.bundle), "bin", "orch"))
        }
      }
    })
  }
})

describe("넘기기", () => {
  test("user 범위 번들의 진입점을 고른다. 공백 있는 설정 폴더도 된다", async () => {
    const config = join(tmp, "profile with space", "home")
    const bundle = join(tmp, "cache", "b")
    entry(bundle)
    installRecord(config, [{ scope: "user", installPath: bundle }])
    const r = await launch(LAUNCHER, { CLAUDE_CONFIG_DIR: config })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.entry, entryOf(bundle))
  })

  test("고른 진입점에 받은 인자를 그대로 넘기고, 자식의 종료 코드와 신호를 종료 코드로 잇는다", async () => {
    const { childCommand, exitCodeOf } = requireLauncher(LAUNCHER) as Launcher
    assert.deepEqual(childCommand("/b/skills/orch/bin/orch.ts", ["loop", "status", "--x"]), [
      process.execPath,
      "--disable-warning=ExperimentalWarning",
      "/b/skills/orch/bin/orch.ts",
      "loop",
      "status",
      "--x",
    ])
    assert.equal(exitCodeOf(7, null), 7)
    assert.equal(exitCodeOf(0, null), 0)
    // 받은 SIGTERM 을 자식에게 전하면 자식이 신호로 끝나 128 + 15 인 143 이다
    assert.equal(exitCodeOf(null, "SIGTERM"), 128 + constants.signals.SIGTERM)
    assert.equal(exitCodeOf(null, "SIGTERM"), 143)
  })

  test("이 기능 이전 번들(명령 표 없음)이면 넘기지 않고 3 이다", async () => {
    const config = join(tmp, "profile")
    const bundle = join(tmp, "cache", "before")
    mkdirSync(join(bundle, "skills", "orch", "scripts"), { recursive: true })
    installRecord(config, [{ scope: "user", installPath: bundle }])
    const r = await launch(LAUNCHER, { CLAUDE_CONFIG_DIR: config })
    assert.equal(r.code, 3)
    assert.equal(r.entry, undefined)
    assert.match(r.stderr, /새 진입점이 없다.*claude plugin update/)
  })

  test("ORCH_SCRIPTS_DIR 이 있으면 그 체크아웃의 진입점에 넘긴다", async () => {
    const checkout = join(tmp, "checkout")
    entry(checkout)
    const r = await launch(LAUNCHER, { CLAUDE_CONFIG_DIR: join(tmp, "none"), ORCH_SCRIPTS_DIR: join(checkout, "skills", "orch", "scripts") })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.entry, entryOf(checkout))
  })

  test("~/.local/bin 사본도 설치 기록을 따라가고, 기록이 없으면 설치를 안내한다", async () => {
    const home = join(tmp, "home")
    const copy = join(home, ".local", "bin", "orch")
    mkdirSync(dirname(copy), { recursive: true })
    copyFileSync(LAUNCHER, copy)
    const none = await launch(copy, { HOME: home })
    assert.equal(none.code, 3)
    assert.match(none.stderr, /claude plugin install fos-skills@fos-skills/)
    const bundle = join(tmp, "cache", "installed")
    entry(bundle)
    installRecord(join(home, ".claude"), [{ scope: "user", installPath: bundle }])
    const r = await launch(copy, { HOME: home })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.entry, entryOf(bundle))
  })
})

describe("checkout 의 다른 번들 알림", () => {
  // fos-skills checkout 처럼 플러그인 루트에 plugin.json 과 .git(워크트리는 파일)을 두고 실행기를 복사한다
  function checkout(name: string): { root: string; launcher: string } {
    const root = join(tmp, name)
    entry(root)
    mkdirSync(join(root, ".claude-plugin"), { recursive: true })
    writeFileSync(join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "fos-skills", version: "0.0.1" }))
    writeFileSync(join(root, ".git"), "gitdir: /elsewhere\n")
    const launcher = join(root, "bin", "orch")
    mkdirSync(dirname(launcher), { recursive: true })
    copyFileSync(LAUNCHER, launcher)
    return { root, launcher }
  }

  function installed(config: string): string {
    const bundle = join(tmp, "cache", "installed")
    entry(bundle)
    mkdirSync(join(bundle, ".claude-plugin"), { recursive: true })
    writeFileSync(join(bundle, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "fos-skills", version: "9.9.9" }))
    installRecord(config, [{ scope: "user", installPath: bundle }])
    return bundle
  }

  test("설치된 다른 번들을 고르면 stderr 에 한 줄 알리고 고른 진입점과 종료 코드는 그대로다", async () => {
    const config = join(tmp, "profile")
    const bundle = installed(config)
    const { root, launcher } = checkout("worktree")
    const r = await launch(launcher, { CLAUDE_CONFIG_DIR: config })
    assert.equal(r.code, 0)
    assert.equal(r.entry, entryOf(join(tmp, "cache", "installed")))
    assert.equal(r.stderr, `orch: 설치된 번들 ${bundle}(version 9.9.9)를 쓴다. checkout ${root} 의 코드로 부르려면 ORCH_SCRIPTS_DIR=${join(root, "skills", "orch", "scripts")} 를 준다\n`)
  })

  test("고른 번들이 이 checkout 이면 알리지 않는다", async () => {
    const config = join(tmp, "profile")
    const { root, launcher } = checkout("main")
    installRecord(config, [{ scope: "user", installPath: root }])
    const r = await launch(launcher, { CLAUDE_CONFIG_DIR: config })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.entry, entryOf(root))
    assert.equal(r.stderr, "")
  })

  test("ORCH_SCRIPTS_DIR 이 있으면 그 번들을 쓰고 알리지 않는다", async () => {
    const config = join(tmp, "profile")
    installed(config)
    const { root, launcher } = checkout("worktree")
    const r = await launch(launcher, { CLAUDE_CONFIG_DIR: config, ORCH_SCRIPTS_DIR: join(root, "skills", "orch", "scripts") })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.entry, entryOf(root))
    assert.equal(r.stderr, "")
  })

  test("~/.local/bin 사본과 .git 없는 설치 캐시의 실행기는 알리지 않는다", async () => {
    const home = join(tmp, "home")
    const bundle = installed(join(home, ".claude"))
    const copy = join(home, ".local", "bin", "orch")
    mkdirSync(dirname(copy), { recursive: true })
    copyFileSync(LAUNCHER, copy)
    const other = join(tmp, "cache", "older")
    entry(other)
    mkdirSync(join(other, ".claude-plugin"), { recursive: true })
    writeFileSync(join(other, ".claude-plugin", "plugin.json"), "{}")
    mkdirSync(join(other, "bin"), { recursive: true })
    copyFileSync(LAUNCHER, join(other, "bin", "orch"))
    for (const launcher of [copy, join(other, "bin", "orch")]) {
      const r = await launch(launcher, { HOME: home })
      assert.equal(r.code, 0, r.stderr)
      assert.equal(r.entry, entryOf(join(tmp, "cache", "installed")))
      assert.equal(r.stderr, "", `${launcher} 가 알렸다 (${bundle})`)
    }
  })

  // PATH 의 ~/.local/bin 사본을 HOME 아래에 두고 그 설치 기록이 고르는 번들을 돌려준다
  function pathCopy(): { home: string; copy: string; bundle: string } {
    const home = join(tmp, "home")
    const bundle = installed(join(home, ".claude"))
    const copy = join(home, ".local", "bin", "orch")
    mkdirSync(dirname(copy), { recursive: true })
    copyFileSync(LAUNCHER, copy)
    return { home, copy, bundle }
  }

  test("~/.local/bin 사본도 작업 폴더가 checkout 워크트리 안이면 그 checkout 과 ORCH_SCRIPTS_DIR 값을 알린다", async () => {
    const { home, copy, bundle } = pathCopy()
    const { root } = checkout("worktree")
    const sub = join(root, "skills", "orch")
    const r = await launch(copy, { HOME: home }, sub)
    assert.equal(r.code, 0, "알림이 종료 코드를 바꿨다")
    assert.equal(r.entry, entryOf(bundle), "번들 선택 규칙이 바뀌었다")
    assert.equal(r.stderr, `orch: 설치된 번들 ${bundle}(version 9.9.9)를 쓴다. checkout ${root} 의 코드로 부르려면 ORCH_SCRIPTS_DIR=${join(root, "skills", "orch", "scripts")} 를 준다\n`)
  })

  test("다른 checkout 의 실행기를 불러도 작업 폴더의 checkout 을 알린다", async () => {
    const config = join(tmp, "profile")
    installed(config)
    const { launcher } = checkout("main")
    const { root } = checkout("worktree")
    const r = await launch(launcher, { CLAUDE_CONFIG_DIR: config }, root)
    assert.equal(r.code, 0, r.stderr)
    assert.ok(r.stderr.includes(`checkout ${root} 의 코드로 부르려면 ORCH_SCRIPTS_DIR=${join(root, "skills", "orch", "scripts")} `), r.stderr)
  })

  test("작업 폴더의 checkout 이 고른 번들 자체이면 ~/.local/bin 사본도 알리지 않는다", async () => {
    const home = join(tmp, "home")
    const { root } = checkout("main")
    installRecord(join(home, ".claude"), [{ scope: "user", installPath: root }])
    const copy = join(home, ".local", "bin", "orch")
    mkdirSync(dirname(copy), { recursive: true })
    copyFileSync(LAUNCHER, copy)
    const r = await launch(copy, { HOME: home }, root)
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.entry, entryOf(root))
    assert.equal(r.stderr, "")
  })

  test("작업 폴더가 fos-skills 가 아닌 플러그인 저장소면 ~/.local/bin 사본은 알리지 않는다", async () => {
    const { home, copy } = pathCopy()
    const other = join(tmp, "other-plugin")
    mkdirSync(join(other, ".claude-plugin"), { recursive: true })
    writeFileSync(join(other, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "other", version: "1.0.0" }))
    writeFileSync(join(other, ".git"), "gitdir: /elsewhere\n")
    const r = await launch(copy, { HOME: home }, other)
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.entry, entryOf(join(tmp, "cache", "installed")))
    assert.equal(r.stderr, "")
  })
})

describe("실행기 파일", () => {
  test("표지 주석이 둘째 줄에 있고 실행 비트가 있다", () => {
    const lines = readFileSync(LAUNCHER, "utf8").split("\n")
    assert.equal(lines[0], "#!/usr/bin/env node")
    assert.equal(lines[1], "// fos-skills orch launcher")
    assert.ok(statSync(LAUNCHER).mode & 0o111, "실행 권한이 없다")
  })
})

describe("install-cli", () => {
  async function install(target: string): Promise<Result> {
    const done = await inProcess(() => installCli(["--target", target]), { env: env({}) })
    return { code: done.code, stdout: done.stdout, stderr: done.stderr }
  }

  test("새로 깔고, 같으면 그대로 두고, 표지 있는 옛 사본은 갱신한다", async () => {
    const target = join(tmp, "bin", "orch")
    const docker = join(tmp, "bin", "docker")
    const first = await install(target)
    assert.equal(first.code, 0, first.stderr)
    assert.equal(first.stdout, `CLI-INSTALLED ${target}\nDOCKER-INSTALLED ${docker}\n`)
    assert.equal(statSync(target).mode & 0o777, 0o755)
    assert.equal(readFileSync(target, "utf8"), readFileSync(LAUNCHER, "utf8"))
    assert.equal(statSync(docker).mode & 0o777, 0o755)
    assert.equal(readFileSync(docker, "utf8"), readFileSync(WRAPPER, "utf8"))
    assert.equal((await install(target)).stdout, `CLI-CURRENT ${target}\nDOCKER-CURRENT ${docker}\n`)
    writeFileSync(target, "#!/usr/bin/env node\n// fos-skills orch launcher\n// old\n")
    writeFileSync(docker, "#!/usr/bin/env node\n// fos-skills docker wrapper\n// old\n")
    assert.equal((await install(target)).stdout, `CLI-UPDATED ${target}\nDOCKER-UPDATED ${docker}\n`)
    assert.equal(readFileSync(target, "utf8"), readFileSync(LAUNCHER, "utf8"))
    assert.equal(readFileSync(docker, "utf8"), readFileSync(WRAPPER, "utf8"))
  })

  test("심볼릭 링크는 표지가 있어도 따라가 덮지 않고 CLI-CONFLICT 와 1 이다", async () => {
    const real = join(tmp, "other-checkout", "bin", "orch")
    mkdirSync(dirname(real), { recursive: true })
    writeFileSync(real, "#!/usr/bin/env node\n// fos-skills orch launcher\n// other\n")
    const target = join(tmp, "bin", "orch")
    mkdirSync(dirname(target), { recursive: true })
    symlinkSync(real, target)
    const r = await install(target)
    assert.equal(r.code, 1)
    assert.equal(r.stdout.trim(), `CLI-CONFLICT ${target}`)
    assert.equal(readFileSync(real, "utf8"), "#!/usr/bin/env node\n// fos-skills orch launcher\n// other\n")
  })

  test("대상이 없는 링크도 따라가 쓰지 않는다", async () => {
    const target = join(tmp, "bin", "orch")
    mkdirSync(dirname(target), { recursive: true })
    symlinkSync(join(tmp, "nowhere", "orch"), target)
    const r = await install(target)
    assert.equal(r.code, 1)
    assert.equal(r.stdout.trim(), `CLI-CONFLICT ${target}`)
    assert.equal(existsSync(join(tmp, "nowhere", "orch")), false)
  })

  test("표지 없는 docker(진짜 docker 일 수 있다)는 덮지 않고 DOCKER-CONFLICT 를 내며 orch 설치의 종료 코드는 0 이다", async () => {
    const target = join(tmp, "bin", "orch")
    const docker = join(tmp, "bin", "docker")
    mkdirSync(dirname(docker), { recursive: true })
    writeFileSync(docker, "#!/bin/sh\necho real docker\n")
    const r = await install(target)
    assert.equal(r.code, 0)
    assert.equal(r.stdout, `CLI-INSTALLED ${target}\nDOCKER-CONFLICT ${docker}\n`)
    assert.match(r.stderr, /래퍼가 아닌 docker 다\. 덮지 않는다/)
    assert.equal(readFileSync(docker, "utf8"), "#!/bin/sh\necho real docker\n")
  })

  test("표지 없는 다른 orch 는 덮지 않고 CLI-CONFLICT 와 1 이다", async () => {
    const target = join(tmp, "bin", "orch")
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, "#!/bin/sh\necho other\n")
    const r = await install(target)
    assert.equal(r.code, 1)
    assert.equal(r.stdout.trim(), `CLI-CONFLICT ${target}`)
    assert.equal(readFileSync(target, "utf8"), "#!/bin/sh\necho other\n")
  })
})

describe("진입점", () => {
  test("진입점은 orch doctor install-cli 를 install-cli.ts 에 같은 인자로 넘긴다", async () => {
    const r = await throughEntry((start) => orch(["doctor", "install-cli", "--target", join(tmp, "bin", "orch")], start), tmp)
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(
      r.started.map((s) => [s.script, s.args]),
      [["doctor/install-cli.ts", ["--target", join(tmp, "bin", "orch")]]],
    )
  })
})
