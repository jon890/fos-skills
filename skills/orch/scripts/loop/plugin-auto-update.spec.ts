import assert from "node:assert/strict"
import { test } from "../../tests/helpers/lock-test.ts"
import { pruneWithoutSessions } from "../../tests/helpers/plugin-prune.ts"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { childEnv, stopChildren, withRun, type Runner, type RunResult } from "../lib/proc.ts"
import {
  acquireUpdateLock,
  comparePluginVersion,
  configDirs,
  distinctConfigDirs,
  forgetFailureNotice,
  localMarketplace,
  readUpdateReport,
  updatePlugins as update,
  UPDATE_MS,
  willSelfUpdate,
} from "./plugin-auto-update.ts"

const updatePlugins = (options: Parameters<typeof update>[0]) => update({ ...options, prune: pruneWithoutSessions })

const SHA = "a".repeat(40)

function fixture(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "plugin-auto-update-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, "claude")
  const profiles = join(root, "profiles")
  const stateDir = join(root, "state")
  const profile = join(profiles, "one", "home")
  for (const dir of [home, profile, stateDir]) mkdirSync(join(dir, "plugins"), { recursive: true })
  const add = (configDir: string, scope: string, version: string, projectPath?: string) => {
    const installPath = join(configDir, "plugins", "cache", "fos-skills", "fos-skills", version)
    mkdirSync(join(installPath, ".claude-plugin"), { recursive: true })
    writeFileSync(join(installPath, ".claude-plugin", "plugin.json"), JSON.stringify({ version }))
    const row = { scope, version, installPath, ...(projectPath ? { projectPath } : {}) }
    const file = join(configDir, "plugins", "installed_plugins.json")
    const old = (() => {
      try {
        return JSON.parse(readFileSync(file, "utf8"))
      } catch {
        return { plugins: {} }
      }
    })()
    old.plugins["fos-skills@fos-skills"] = [...(old.plugins["fos-skills@fos-skills"] || []), row]
    writeFileSync(file, JSON.stringify(old))
    return file
  }
  return { root, home, profiles, stateDir, profile, add }
}

test("버전은 숫자 순서로 비교하고 알 수 없는 꼴은 갱신하지 않는다", () => {
  assert.equal(comparePluginVersion("1.9.0", "1.10.0"), -1)
  assert.equal(comparePluginVersion("2.0.0", "1.10.0"), 1)
  assert.equal(comparePluginVersion("1.0.0", "1.0.0"), 0)
  assert.equal(comparePluginVersion("20.10.1", "0.21.0"), -1)
  assert.equal(comparePluginVersion("0.21.0", "20.11.0"), 1)
  assert.equal(comparePluginVersion("0.21.9", "0.22.0"), -1)
  assert.equal(comparePluginVersion("sha", "1.0.0"), null)
})

test("설정 폴더와 scope 별 갱신, 설치 기록 검증, 30분 대기를 임시 폴더에서 확인한다", async (t) => {
  const f = fixture(t)
  const project = join(f.root, "project")
  mkdirSync(project)
  f.add(f.home, "user", "20.10.1")
  f.add(f.profile, "project", "0.21.0", project)
  const calls: { argv: string[]; cwd?: string; config?: string }[] = []
  const exec = async (argv: string[], opts: { cwd?: string; env?: Record<string, string | undefined> } = {}) => {
    calls.push({ argv, cwd: opts.cwd, config: opts.env?.CLAUDE_CONFIG_DIR })
    if (argv[0] === "git") return { code: 0, stdout: `${SHA}\trefs/heads/main\n`, stderr: "", timedOut: false }
    if (argv[0] === "curl") return { code: 0, stdout: JSON.stringify({ version: "0.21.1" }), stderr: "", timedOut: false }
    if (argv[2] === "marketplace") return { code: 0, stdout: "", stderr: "", timedOut: false }
    const file = join(opts.env!.CLAUDE_CONFIG_DIR!, "plugins", "installed_plugins.json")
    const value = JSON.parse(readFileSync(file, "utf8"))
    value.plugins["fos-skills@fos-skills"][0].version = "0.21.1"
    writeFileSync(file, JSON.stringify(value))
    return { code: 0, stdout: "", stderr: "", timedOut: false }
  }
  assert.deepEqual(configDirs(f.home, f.profiles), [f.home, f.profile])
  const options = { home: f.home, profiles: f.profiles, stateDir: f.stateDir, repository: "https://github.com/jon890/fos-skills", exec }
  const report = await updatePlugins({ ...options, now: 1000 })
  assert.equal(report?.results.length, 2)
  assert.ok(report?.results.every((result) => result.result === "success"))
  assert.deepEqual(
    calls.filter((call) => call.argv[2] === "update").map((call) => [call.cwd, call.config]),
    [
      [f.home, f.home],
      [project, f.profile],
    ],
  )
  assert.equal(await updatePlugins({ ...options, now: 1000 + UPDATE_MS - 1 }), null)
  assert.equal(calls.filter((call) => call.argv[2] === "update").length, 2)
  assert.deepEqual(
    (await updatePlugins({ ...options, now: 1000 + UPDATE_MS }))?.results.map((row) => row.result),
    ["success", "success"],
  )
  assert.equal(readUpdateReport(f.stateDir)?.version, "0.21.1")
})

test("갱신 명령이 성공해도 설치 기록이 그대로면 실패하며 다음 확인에 재시도한다", async (t) => {
  const f = fixture(t)
  f.add(f.home, "user", "1.0.0")
  let updates = 0
  const exec = async (argv: string[]) => {
    if (argv[0] === "git") return { code: 0, stdout: `${SHA}\trefs/heads/main\n`, stderr: "", timedOut: false }
    if (argv[0] === "curl") return { code: 0, stdout: '{"version":"1.2.0"}', stderr: "", timedOut: false }
    if (argv[2] === "marketplace") return { code: 0, stdout: "", stderr: "", timedOut: false }
    updates++
    return { code: 0, stdout: "", stderr: "", timedOut: false }
  }
  const options = { home: f.home, profiles: f.profiles, stateDir: f.stateDir, repository: "https://github.com/jon890/fos-skills", exec }
  assert.equal((await updatePlugins({ ...options, now: 1000 }))?.results[0].reason, `설치 기록의 version 1.0.0 이 main 1.2.0 보다 낮다(${f.home})`)
  assert.equal(readUpdateReport(f.stateDir)?.failureNotified, "1.2.0")
  assert.equal((await updatePlugins({ ...options, now: 1000 }))?.results[0], undefined)
  assert.equal((await updatePlugins({ ...options, now: 1000 + UPDATE_MS }))?.notifyFailure, undefined)
  assert.equal(updates, 2)
})

test("개발용 폴더는 건드리지 않고 잠금 중에는 확인하지 않는다", async (t) => {
  const f = fixture(t)
  const file = join(f.home, "plugins", "installed_plugins.json")
  writeFileSync(file, JSON.stringify({ plugins: { "fos-skills@fos-skills": [{ scope: "user", version: "1.0.0", installPath: join(f.root, "checkout") }] } }))
  const lock = join(f.stateDir, "plugin-auto-update.lock")
  const token = acquireUpdateLock(lock)
  assert.ok(token)
  assert.equal(acquireUpdateLock(lock), null)
  assert.equal(
    await updatePlugins({
      home: f.home,
      profiles: f.profiles,
      stateDir: f.stateDir,
      repository: "https://github.com/jon890/fos-skills",
      exec: async () => {
        throw new Error("명령 호출 금지")
      },
    }),
    null,
  )
})

test("TZ 가 다른 프로세스가 갱신 잠금을 보아도 살아 있는 주인의 잠금을 가져가지 않는다", (t) => {
  const saved = process.env.TZ
  t.after(() => {
    if (saved === undefined) delete process.env.TZ
    else process.env.TZ = saved
  })
  // 받은 TZ 로 시작 시각을 적는 ps. TZ 가 없으면 이 맥의 시간대를 쓴다
  const ps: Runner = (_argv, opts = {}) => ({ code: 0, stdout: `시작 시각(${childEnv(opts.env)?.TZ ?? "맥의 시간대"}) node a.ts\n`, stderr: "", timedOut: false })
  const lock = join(fixture(t).stateDir, "plugin-auto-update.lock")
  const take = (tz: string) => {
    process.env.TZ = tz
    return withRun(ps, () => acquireUpdateLock(lock))
  }
  const token = take("Asia/Seoul")
  assert.ok(token)
  assert.equal(take("UTC"), null)
  assert.equal(readFileSync(lock, "utf8"), token)
})

// 같은 pid 를 정해 둔 시작 시각과 명령줄로 답하는 ps
const psLine =
  (line: string): Runner =>
  () => ({ code: 0, stdout: `${line}\n`, stderr: "", timedOut: false })

test("시간대만 다르게 저장된 살아 있는 주인의 갱신 잠금은 회수하지 않는다", (t) => {
  const lock = join(fixture(t).stateDir, "plugin-auto-update.lock")
  const token = withRun(psLine("Mon Dec 14 09:00:00 2026 node orch-loop.ts"), () => acquireUpdateLock(lock))
  assert.ok(token)
  assert.equal(
    withRun(psLine("Mon Dec 14 00:00:00 2026 node orch-loop.ts"), () => acquireUpdateLock(lock)),
    null,
  )
  assert.equal(readFileSync(lock, "utf8"), token)
})

test("명령줄이 다른 프로세스가 주인의 pid 를 다시 받았으면 갱신 잠금을 회수한다", (t) => {
  const lock = join(fixture(t).stateDir, "plugin-auto-update.lock")
  const old = withRun(psLine("Mon Dec 14 09:00:00 2026 node orch-loop.ts"), () => acquireUpdateLock(lock))
  const token = withRun(psLine("Mon Dec 14 00:00:00 2026 node other.ts"), () => acquireUpdateLock(lock))
  assert.ok(token)
  assert.notEqual(token, old)
  assert.equal(readFileSync(lock, "utf8"), token)
})

test("주인이 살아 있는데 식별 정보를 읽지 못하면 갱신 잠금을 회수하지 않는다", (t) => {
  const lock = join(fixture(t).stateDir, "plugin-auto-update.lock")
  const held = JSON.stringify({ pid: process.ppid, identity: "Mon Dec 14 00:00:00 2026 node orch-loop.ts" })
  writeFileSync(lock, held)
  const own = psLine("Mon Dec 14 00:00:00 2026 node own.ts")
  const ps: Runner = (argv, opts) => (argv.includes(String(process.ppid)) ? { code: 1, stdout: "", stderr: "", timedOut: false } : own(argv, opts))
  assert.throws(() => withRun(ps, () => acquireUpdateLock(lock)), /읽지 못했다/)
  assert.equal(readFileSync(lock, "utf8"), held)
})

test("작업 폴더를 읽는 설치본에는 갱신 명령이나 폴더 안 git 명령을 실행하지 않는다", async (t) => {
  const f = fixture(t)
  const checkout = join(f.root, "checkout")
  mkdirSync(checkout)
  const file = join(f.home, "plugins", "installed_plugins.json")
  writeFileSync(file, JSON.stringify({ plugins: { "fos-skills@fos-skills": [{ scope: "user", version: "1.0.0", installPath: checkout }] } }))
  const calls: { argv: string[]; cwd?: string }[] = []
  const exec = async (argv: string[], opts: { cwd?: string } = {}) => {
    calls.push({ argv, cwd: opts.cwd })
    if (argv[0] === "git") return { code: 0, stdout: `${SHA}\trefs/heads/main\n`, stderr: "", timedOut: false }
    if (argv[0] === "curl") return { code: 0, stdout: '{"version":"1.2.0"}', stderr: "", timedOut: false }
    if (argv[2] === "marketplace") return { code: 0, stdout: "", stderr: "", timedOut: false }
    throw new Error("개발용 설치에 명령을 실행했다")
  }
  const report = await updatePlugins({ home: f.home, profiles: f.profiles, stateDir: f.stateDir, repository: "https://github.com/jon890/fos-skills", exec, now: 1000 })
  assert.equal(report, null)
  assert.deepEqual(calls, [], "개발용 설치만 있으면 main 조회를 포함해 외부 명령을 부르지 않는다")
  assert.ok(calls.every((call) => call.cwd !== checkout))
})

test("설치본이 없는 임시 홈과 프로필에서는 git, curl, claude 명령을 전혀 부르지 않는다", async (t) => {
  const f = fixture(t)
  const commands: string[] = []
  const report = await updatePlugins({
    home: f.home,
    profiles: f.profiles,
    stateDir: f.stateDir,
    exec: async (argv) => {
      commands.push(argv.join(" "))
      throw new Error("외부 명령 금지")
    },
  })
  assert.equal(report, null)
  assert.deepEqual(commands, [])
})

test("main 보다 높은 설치본을 낮추지 않고 local scope 는 기록된 프로젝트에서 갱신한다", async (t) => {
  const f = fixture(t)
  const project = join(f.root, "local-project")
  mkdirSync(project)
  f.add(f.home, "user", "2.0.0")
  f.add(f.profile, "local", "1.0.0", project)
  const updates: { cwd?: string; scope: string; config?: string }[] = []
  const exec = async (argv: string[], opts: { cwd?: string; env?: Record<string, string | undefined> } = {}) => {
    if (argv[0] === "git") return { code: 0, stdout: `${SHA}\trefs/heads/main\n`, stderr: "", timedOut: false }
    if (argv[0] === "curl") return { code: 0, stdout: '{"version":"1.2.0"}', stderr: "", timedOut: false }
    if (argv[2] === "marketplace") return { code: 0, stdout: "", stderr: "", timedOut: false }
    updates.push({ cwd: opts.cwd, scope: argv.at(-2)!, config: opts.env?.CLAUDE_CONFIG_DIR })
    const file = join(f.profile, "plugins", "installed_plugins.json")
    const value = JSON.parse(readFileSync(file, "utf8"))
    value.plugins["fos-skills@fos-skills"][0].version = "1.2.0"
    writeFileSync(file, JSON.stringify(value))
    return { code: 0, stdout: "", stderr: "", timedOut: false }
  }
  const report = await updatePlugins({ home: f.home, profiles: f.profiles, stateDir: f.stateDir, repository: "https://github.com/jon890/fos-skills", exec, now: 1000 })
  assert.deepEqual(
    report?.results.map((row) => row.result),
    ["skipped", "success"],
  )
  assert.deepEqual(updates, [{ cwd: project, scope: "local", config: f.profile }])
})

test("Orca 프로필 기록이 다른 설정 폴더의 캐시를 가리켜도 해당 프로필을 갱신한다", async (t) => {
  const f = fixture(t)
  f.add(f.home, "user", "1.0.0")
  const profileFile = f.add(f.profile, "user", "1.0.0")
  const record = JSON.parse(readFileSync(profileFile, "utf8"))
  record.plugins["fos-skills@fos-skills"][0].installPath = join(f.home, "plugins", "cache", "fos-skills", "fos-skills", "1.0.0")
  writeFileSync(profileFile, JSON.stringify(record))
  const updatedDirs: string[] = []
  const exec = async (argv: string[], opts: { env?: Record<string, string | undefined> } = {}) => {
    if (argv[0] === "git") return { code: 0, stdout: `${SHA}\trefs/heads/main\n`, stderr: "", timedOut: false }
    if (argv[0] === "curl") return { code: 0, stdout: '{"version":"1.2.0"}', stderr: "", timedOut: false }
    if (argv[2] === "marketplace") return { code: 0, stdout: "", stderr: "", timedOut: false }
    const dir = opts.env!.CLAUDE_CONFIG_DIR!
    updatedDirs.push(dir)
    const file = join(dir, "plugins", "installed_plugins.json")
    const value = JSON.parse(readFileSync(file, "utf8"))
    value.plugins["fos-skills@fos-skills"][0].version = "1.2.0"
    writeFileSync(file, JSON.stringify(value))
    return { code: 0, stdout: "", stderr: "", timedOut: false }
  }
  const report = await updatePlugins({ home: f.home, profiles: f.profiles, stateDir: f.stateDir, repository: "https://github.com/jon890/fos-skills", exec, now: 1000 })
  assert.deepEqual(
    report?.results.map((row) => row.result),
    ["success", "success"],
  )
  assert.deepEqual(updatedDirs, [f.home, f.profile])
})

test("같은 scope 의 프로젝트 설치본은 각각의 갱신 결과를 유지한다", async (t) => {
  const f = fixture(t)
  const projects = [join(f.root, "a"), join(f.root, "b")]
  for (const project of projects) {
    mkdirSync(project)
    f.add(f.home, "project", "1.0.0", project)
  }
  const exec = async (argv: string[], opts: { cwd?: string; env?: Record<string, string | undefined> } = {}) => {
    if (argv[0] === "git") return { code: 0, stdout: `${SHA}\trefs/heads/main\n`, stderr: "", timedOut: false }
    if (argv[0] === "curl") return { code: 0, stdout: '{"version":"1.2.0"}', stderr: "", timedOut: false }
    if (argv[2] === "marketplace") return { code: 0, stdout: "", stderr: "", timedOut: false }
    const file = join(opts.env!.CLAUDE_CONFIG_DIR!, "plugins", "installed_plugins.json")
    const value = JSON.parse(readFileSync(file, "utf8"))
    value.plugins["fos-skills@fos-skills"].find((row) => row.projectPath === opts.cwd).version = "1.2.0"
    writeFileSync(file, JSON.stringify(value))
    return { code: 0, stdout: "", stderr: "", timedOut: false }
  }
  const options = { home: f.home, profiles: f.profiles, stateDir: f.stateDir, repository: "https://github.com/jon890/fos-skills", exec }
  const first = await updatePlugins({ ...options, now: 1000 })
  const second = await updatePlugins({ ...options, now: 1000 + UPDATE_MS })
  assert.deepEqual(
    first?.results.map((row) => row.projectPath),
    projects,
  )
  assert.deepEqual(
    second?.results.map((row) => row.projectPath),
    projects,
  )
  assert.deepEqual(
    second?.results.map((row) => row.result),
    ["success", "success"],
  )
})

test("프로필마다 update 전에 마켓플레이스를 한 번 갱신하고, 실패해도 update 는 시도한다", async (t) => {
  const f = fixture(t)
  const projects = [join(f.root, "a"), join(f.root, "b")]
  for (const project of projects) {
    mkdirSync(project)
    f.add(f.profile, "project", "1.0.0", project)
  }
  f.add(f.home, "user", "1.0.0")
  const calls: { command: string; config?: string }[] = []
  const exec = async (argv: string[], opts: { cwd?: string; env?: Record<string, string | undefined> } = {}) => {
    if (argv[0] === "git") return { code: 0, stdout: `${SHA}\trefs/heads/main\n`, stderr: "", timedOut: false }
    if (argv[0] === "curl") return { code: 0, stdout: '{"version":"1.2.0"}', stderr: "", timedOut: false }
    const config = opts.env!.CLAUDE_CONFIG_DIR!
    calls.push({ command: argv.slice(1, argv[2] === "marketplace" ? 5 : 4).join(" "), config })
    if (argv[2] === "marketplace") return config === f.profile ? { code: 1, stdout: "", stderr: "fetching\nnetwork down\n", timedOut: false } : { code: 0, stdout: "", stderr: "", timedOut: false }
    const file = join(config, "plugins", "installed_plugins.json")
    const value = JSON.parse(readFileSync(file, "utf8"))
    const row = value.plugins["fos-skills@fos-skills"].find((r: { scope: string; projectPath?: string }) => (argv.at(-2) === "user" ? r.scope === "user" : r.projectPath === opts.cwd))
    if (config === f.home) row.version = "1.2.0"
    writeFileSync(file, JSON.stringify(value))
    return { code: 0, stdout: "", stderr: "", timedOut: false }
  }
  const report = await updatePlugins({ home: f.home, profiles: f.profiles, stateDir: f.stateDir, repository: "https://github.com/jon890/fos-skills", exec, now: 1000 })
  assert.deepEqual(calls, [
    { command: "plugin marketplace update fos-skills", config: f.home },
    { command: "plugin update fos-skills@fos-skills", config: f.home },
    { command: "plugin marketplace update fos-skills", config: f.profile },
    { command: "plugin update fos-skills@fos-skills", config: f.profile },
    { command: "plugin update fos-skills@fos-skills", config: f.profile },
  ])
  assert.deepEqual(
    report?.results.map((row) => [row.result, row.reason]),
    [
      ["success", undefined],
      ["failed", `설치 기록의 version 1.0.0 이 main 1.2.0 보다 낮다(${f.profile}) (마켓플레이스 갱신 실패: network down)`],
      ["failed", `설치 기록의 version 1.0.0 이 main 1.2.0 보다 낮다(${f.profile}) (마켓플레이스 갱신 실패: network down)`],
    ],
  )
})

test("plugins 가 ~/.claude/plugins 링크인 프로필은 ~/.claude 와 묶어 한 번만 갱신한다", async (t) => {
  const f = fixture(t)
  const linked = join(f.profiles, "two", "home")
  mkdirSync(linked, { recursive: true })
  symlinkSync(join(f.home, "plugins"), join(linked, "plugins"))
  f.add(f.home, "user", "1.0.0")
  assert.deepEqual(distinctConfigDirs(configDirs(f.home, f.profiles)), [f.home, f.profile])
  const updates: (string | undefined)[] = []
  const exec = async (argv: string[], opts: { env?: Record<string, string | undefined> } = {}) => {
    if (argv[0] === "git") return { code: 0, stdout: `${SHA}\trefs/heads/main\n`, stderr: "", timedOut: false }
    if (argv[0] === "curl") return { code: 0, stdout: '{"version":"1.2.0"}', stderr: "", timedOut: false }
    if (argv[2] === "marketplace") return { code: 0, stdout: "", stderr: "", timedOut: false }
    updates.push(opts.env?.CLAUDE_CONFIG_DIR)
    const file = join(f.home, "plugins", "installed_plugins.json")
    const value = JSON.parse(readFileSync(file, "utf8"))
    value.plugins["fos-skills@fos-skills"][0].version = "1.3.0"
    writeFileSync(file, JSON.stringify(value))
    return { code: 0, stdout: "", stderr: "", timedOut: false }
  }
  const report = await updatePlugins({ home: f.home, profiles: f.profiles, stateDir: f.stateDir, repository: "https://github.com/jon890/fos-skills", exec, now: 1000 })
  assert.deepEqual(updates, [f.home])
  assert.deepEqual(
    report?.results.map((row) => [row.configDir, row.result]),
    [[f.home, "success"]],
    "main 보다 높은 기록도 성공이다",
  )
})

test("마켓플레이스가 로컬 폴더면 실패 이유에 그 폴더와 version 을 적는다", async (t) => {
  const f = fixture(t)
  f.add(f.home, "user", "1.0.0")
  const checkout = join(f.root, "checkout")
  mkdirSync(join(checkout, ".claude-plugin"), { recursive: true })
  writeFileSync(join(checkout, ".claude-plugin", "plugin.json"), JSON.stringify({ version: "1.1.0" }))
  writeFileSync(join(f.home, "plugins", "known_marketplaces.json"), JSON.stringify({ "fos-skills": { source: { source: "directory", path: checkout } } }))
  const exec = async (argv: string[]) => {
    if (argv[0] === "git") return { code: 0, stdout: `${SHA}\trefs/heads/main\n`, stderr: "", timedOut: false }
    if (argv[0] === "curl") return { code: 0, stdout: '{"version":"1.2.0"}', stderr: "", timedOut: false }
    if (argv[2] === "marketplace") return { code: 0, stdout: "", stderr: "", timedOut: false }
    const file = join(f.home, "plugins", "installed_plugins.json")
    const value = JSON.parse(readFileSync(file, "utf8"))
    value.plugins["fos-skills@fos-skills"][0].version = "1.1.0"
    writeFileSync(file, JSON.stringify(value))
    return { code: 0, stdout: "", stderr: "", timedOut: false }
  }
  const report = await updatePlugins({ home: f.home, profiles: f.profiles, stateDir: f.stateDir, repository: "https://github.com/jon890/fos-skills", exec, now: 1000 })
  assert.equal(report?.results[0].result, "failed")
  assert.equal(report?.results[0].reason, `설치 기록의 version 1.1.0 이 main 1.2.0 보다 낮다(${f.home}). 마켓플레이스가 로컬 폴더 ${checkout}(version 1.1.0)라 그 checkout 을 main 으로 받아야 한다`)
})

test("자동 갱신 예정은 갱신 대상 설치본이고 루프가 확인 중이며 그 설치본의 마지막 갱신이 실패하지 않았을 때다", (t) => {
  const f = fixture(t)
  const project = join(f.root, "project")
  mkdirSync(project)
  f.add(f.home, "user", "1.0.0")
  f.add(f.profile, "project", "0.9.0", project)
  const bundle = (dir: string, version: string) => join(dir, "plugins", "cache", "fos-skills", "fos-skills", version)
  let running = true
  const options = { home: f.home, profiles: f.profiles, stateDir: f.stateDir, now: 10 * UPDATE_MS, isLoop: () => running }
  const save = (fields: Record<string, unknown>) =>
    writeFileSync(join(f.stateDir, "plugin-auto-update.json"), JSON.stringify({ version: "1.1.0", checkedAt: options.now, loopPid: 1, results: [], ...fields }))

  assert.equal(willSelfUpdate(bundle(f.home, "1.0.0"), false, options), false, "기록도 루프도 없으면 갱신되지 않는다")
  assert.equal(willSelfUpdate(bundle(f.home, "1.0.0"), true, options), true, "갱신 기록 전이라도 루프가 있으면 갱신한다")
  assert.equal(willSelfUpdate(join(f.root, "checkout"), true, options), false, "갱신 대상이 아닌 폴더는 갱신되지 않는다")

  save({})
  assert.equal(willSelfUpdate(bundle(f.home, "1.0.0"), false, options), true, "다른 저장소의 루프가 확인 중이면 갱신한다")
  running = false
  assert.equal(willSelfUpdate(bundle(f.home, "1.0.0"), false, options), false, "기록이 새것이어도 그 루프가 멈췄으면 갱신되지 않는다")
  running = true

  save({ checkedAt: options.now - 2 * UPDATE_MS })
  assert.equal(willSelfUpdate(bundle(f.home, "1.0.0"), false, options), false, "확인이 끊긴 지 두 주기면 루프가 없는 것이다")
  assert.equal(willSelfUpdate(bundle(f.home, "1.0.0"), true, options), true, "잠에서 깬 직후처럼 기록만 오래된 것은 루프가 갱신한다")

  save({ results: [{ configDir: f.profile, scope: "project", projectPath: project, oldVersion: "0.9.0", result: "failed" }] })
  assert.equal(willSelfUpdate(bundle(f.profile, "0.9.0"), true, options), false, "갱신이 실패한 설치본은 저절로 풀리지 않는다")
  assert.equal(willSelfUpdate(bundle(f.home, "1.0.0"), false, options), true, "다른 설치본의 실패는 이 설치본에 영향이 없다")

  save({ mainFailures: 1 })
  assert.equal(willSelfUpdate(bundle(f.home, "1.0.0"), false, options), true, "main 버전 읽기 한 번 실패는 다음 확인에서 다시 시도한다")
  save({ mainFailures: 2 })
  assert.equal(willSelfUpdate(bundle(f.home, "1.0.0"), true, options), false, "잇따라 실패하면 갱신되지 않는다")
})

test("main 버전 읽기가 잇따라 실패한 횟수를 기록하고 읽으면 지운다", async (t) => {
  const f = fixture(t)
  f.add(f.home, "user", "1.2.0")
  let offline = true
  const exec = async (argv: string[]) => {
    if (argv[0] === "git") return { code: offline ? 1 : 0, stdout: offline ? "" : `${SHA}\trefs/heads/main\n`, stderr: "", timedOut: false }
    return { code: 0, stdout: '{"version":"1.2.0"}', stderr: "", timedOut: false }
  }
  const options = { home: f.home, profiles: f.profiles, stateDir: f.stateDir, repository: "https://github.com/jon890/fos-skills", exec }
  await assert.rejects(updatePlugins({ ...options, now: UPDATE_MS }))
  assert.equal(readUpdateReport(f.stateDir)?.mainFailures, 1)
  assert.equal(readUpdateReport(f.stateDir)?.loopPid, process.pid, "기록을 쓴 루프를 남긴다")
  await assert.rejects(updatePlugins({ ...options, now: 2 * UPDATE_MS }))
  assert.equal(readUpdateReport(f.stateDir)?.mainFailures, 2)
  offline = false
  await updatePlugins({ ...options, now: 3 * UPDATE_MS })
  assert.equal(readUpdateReport(f.stateDir)?.mainFailures, undefined)
})

const REPOSITORY = "https://github.com/jon890/fos-skills"
type Row = { scope: string; version?: unknown; installPath: string; projectPath?: string }
const done = (over: Partial<RunResult> = {}): RunResult => ({ code: 0, stdout: "", stderr: "", timedOut: false, ...over })

// main 은 1.2.0 이고 갱신 명령은 그 scope 와 프로젝트의 설치 기록을 1.2.0 으로 올린다. answer 가 돌려준 값은 기본 답에 덮는다.
// 부른 명령은 commands 에 한 줄씩 남긴다. 갱신 명령이 있는지는 updates() 로 본다
function fakeExec(answer: (command: string, opts: { cwd?: string; configDir?: string }) => Partial<RunResult> | void = () => {}) {
  const commands: string[] = []
  const exec = async (argv: string[], opts: { cwd?: string; env?: Record<string, string | undefined> } = {}) => {
    const command = argv.join(" ")
    commands.push(command)
    const configDir = opts.env?.CLAUDE_CONFIG_DIR
    if (argv[2] === "update")
      editRows(configDir!, (rows) => rows.map((row) => (row.scope === argv.at(-2) && row.projectPath === (row.scope === "user" ? undefined : opts.cwd) ? { ...row, version: "1.2.0" } : row)))
    const stdout = argv[1] === "ls-remote" ? `${SHA}\trefs/heads/main\n` : argv[0] === "curl" ? '{"version":"1.2.0"}' : argv[1] === "symbolic-ref" ? "main\n" : ""
    return done({ stdout, ...answer(command, { cwd: opts.cwd, configDir }) })
  }
  return { exec, commands, updates: () => commands.filter((command) => command.startsWith("claude plugin update ")) }
}

function editRows(configDir: string, edit: (rows: Row[]) => Row[]): void {
  const file = join(configDir, "plugins", "installed_plugins.json")
  const value = JSON.parse(readFileSync(file, "utf8"))
  value.plugins["fos-skills@fos-skills"] = edit(value.plugins["fos-skills@fos-skills"])
  writeFileSync(file, JSON.stringify(value))
}

const optionsOf = (f: ReturnType<typeof fixture>) => ({ home: f.home, profiles: f.profiles, stateDir: f.stateDir, repository: REPOSITORY })

test("다른 루프가 갱신 잠금을 쥐고 있으면 갱신할 설치본이 있어도 명령을 부르지 않고 그 잠금을 둔다", async (t) => {
  const f = fixture(t)
  f.add(f.home, "user", "1.0.0")
  const lock = join(f.stateDir, "plugin-auto-update.lock")
  const held = acquireUpdateLock(lock)
  const { exec, commands } = fakeExec()
  assert.equal(await updatePlugins({ ...optionsOf(f), exec }), null)
  assert.deepEqual(commands, [])
  assert.equal(readFileSync(lock, "utf8"), held)
})

test("갱신하는 사이 잠금의 주인이 바뀌었으면 그 잠금을 지우지 않고, 없어졌어도 갱신 결과를 남긴다", async (t) => {
  const f = fixture(t)
  f.add(f.home, "user", "1.0.0")
  const lock = join(f.stateDir, "plugin-auto-update.lock")
  const { exec } = fakeExec((command) => {
    if (command.startsWith("curl")) writeFileSync(lock, "다른 루프의 잠금")
  })
  await updatePlugins({ ...optionsOf(f), exec, now: 1000 })
  assert.equal(readFileSync(lock, "utf8"), "다른 루프의 잠금")
  rmSync(lock)
  const gone = fakeExec((command) => {
    if (command.startsWith("curl")) rmSync(lock)
  })
  assert.equal((await updatePlugins({ ...optionsOf(f), exec: gone.exec, now: 1000 + UPDATE_MS }))?.checkedAt, 1000 + UPDATE_MS)
})

test("방금 만들어 아직 비어 있는 잠금은 남의 것으로 보고, 오래 비어 있으면 회수한다", (t) => {
  const lock = join(fixture(t).stateDir, "plugin-auto-update.lock")
  writeFileSync(lock, "")
  assert.equal(acquireUpdateLock(lock), null)
  assert.equal(readFileSync(lock, "utf8"), "")
  utimesSync(lock, new Date(0), new Date(0))
  assert.equal(acquireUpdateLock(lock), readFileSync(lock, "utf8"))
})

test("잠금을 만들지도 읽지도 못하면 비어 있는 것으로 보지 않고 오류를 낸다", (t) => {
  const { root } = fixture(t)
  assert.throws(() => acquireUpdateLock(join(root, "missing", "a.lock")), { code: "ENOENT" })
  mkdirSync(join(root, "a.lock"))
  assert.throws(() => acquireUpdateLock(join(root, "a.lock")), { code: "EISDIR" })
})

test("main 의 버전을 하나라도 읽지 못하면 갱신하지 않고 앞 결과를 지킨 채 실패 횟수만 올린다", async (t) => {
  const f = fixture(t)
  f.add(f.home, "user", "1.0.0")
  const results = [{ configDir: f.home, scope: "user", oldVersion: "1.0.0", result: "failed" }]
  const cases: [string, Partial<RunResult>, string?][] = [
    ["git", { code: 1 }],
    ["git", { stdout: "" }],
    ["curl", { code: 22 }],
    ["curl", { stdout: '{"version":5}' }],
    ["curl", { stdout: '{"version":"sha"}' }],
    ["", {}, "https://example.com/jon890/fos-skills"],
  ]
  for (const [name, answer, repository] of cases) {
    writeFileSync(join(f.stateDir, "plugin-auto-update.json"), JSON.stringify({ version: "1.1.0", checkedAt: 0, results }))
    const { exec, updates } = fakeExec((command) => (name && command.startsWith(name) ? answer : undefined))
    const label = `${name} ${JSON.stringify(answer)} ${repository ?? ""}`
    await assert.rejects(updatePlugins({ ...optionsOf(f), ...(repository ? { repository } : {}), exec, now: UPDATE_MS }), /main|GitHub/, label)
    assert.deepEqual(updates(), [], label)
    const saved = readUpdateReport(f.stateDir)
    assert.deepEqual([saved?.version, saved?.results, saved?.mainFailures], ["1.1.0", results, 1], label)
  }
})

test("프로젝트 경로를 모르는 프로젝트 설치본은 갱신 대상이 아니다", async (t) => {
  const f = fixture(t)
  f.add(f.home, "project", "1.0.0")
  f.add(f.home, "local", "1.0.0")
  editRows(f.home, ([project, local]) => [project, { ...local, projectPath: "" }])
  const { exec, commands } = fakeExec()
  assert.equal(await updatePlugins({ ...optionsOf(f), exec }), null)
  assert.deepEqual(commands, [])
})

test("설치 기록의 버전을 읽지 못하면 설치 폴더의 버전으로 판정하고, 그것도 모르면 갱신하지 않고 실패로 적는다", async (t) => {
  for (const [recorded, manifest, expected] of [
    ["sha", "1.0.0", "success"],
    [5, "1.0.0", "success"],
    ["sha", 5, "failed"],
  ] as const) {
    const f = fixture(t)
    f.add(f.home, "user", "1.0.0")
    editRows(f.home, ([row]) => {
      writeFileSync(join(row.installPath, ".claude-plugin", "plugin.json"), JSON.stringify({ version: manifest }))
      return [{ ...row, version: recorded }]
    })
    const { exec, updates } = fakeExec()
    const report = await updatePlugins({ ...optionsOf(f), exec, now: 1000 })
    assert.equal(report?.results[0].result, expected, `${recorded} ${manifest}`)
    assert.equal(updates().length, expected === "success" ? 1 : 0)
  }
})

test("갱신 명령이 실패했거나 갱신한 설치본의 새 버전을 기록에서 확인하지 못하면 성공으로 적지 않고 한 번만 알린다", async (t) => {
  const after = (version: unknown) => (configDir: string) => editRows(configDir, ([row]) => [{ ...row, version }])
  const cases: [string, (configDir: string) => Partial<RunResult> | void][] = [
    ["명령 실패", () => ({ code: 1, stderr: "막혔다\n" })],
    ["기록 없음", (configDir) => editRows(configDir, () => [])],
    ["숫자 버전", after(5)],
    ["비교하지 못하는 버전", after("sha")],
  ]
  for (const [name, change] of cases) {
    const f = fixture(t)
    f.add(f.home, "user", "1.0.0")
    const { exec } = fakeExec((command, { configDir }) => (command.startsWith("claude plugin update ") ? change(configDir!) : undefined))
    const report = await updatePlugins({ ...optionsOf(f), exec, now: 1000 })
    assert.equal(report?.results[0].result, "failed", name)
    assert.equal(report?.notifyFailure, true, name)
    if (name === "명령 실패") assert.equal(report?.results[0].reason, "막혔다")
  }
})

test("성공한 갱신은 실패로 알리지 않는다", async (t) => {
  const f = fixture(t)
  f.add(f.home, "user", "1.0.0")
  const report = await updatePlugins({ ...optionsOf(f), exec: fakeExec().exec })
  assert.equal(report?.results[0].result, "success")
  assert.deepEqual([report?.notifyFailure, report?.failureNotified], [undefined, undefined])
  assert.equal(await updatePlugins({ ...optionsOf(f), exec: fakeExec().exec }), null, "시각을 주지 않으면 지금 시각으로 주기를 센다")
})

test("같은 프로젝트의 다른 scope 나 다른 프로젝트의 기록이 오른 것을 이 설치본의 성공으로 보지 않는다", async (t) => {
  const f = fixture(t)
  const [a, b] = [join(f.root, "a"), join(f.root, "b")]
  f.add(f.home, "project", "1.0.0", a)
  f.add(f.home, "local", "1.0.0", a)
  f.add(f.home, "project", "1.0.0", b)
  const { exec } = fakeExec((command) => {
    if (command.startsWith("claude plugin update ")) editRows(f.home, (rows) => rows.map((row, at) => (at === 0 ? row : { ...row, version: "1.0.0" })))
  })
  const report = await updatePlugins({ ...optionsOf(f), exec, now: 1000 })
  assert.deepEqual(
    report?.results.map((row) => [row.scope, row.projectPath, row.result]),
    [
      ["project", a, "success"],
      ["local", a, "failed"],
      ["project", b, "failed"],
    ],
  )
})

test("실패로 적은 설치본이 그 뒤 main 과 같은 버전이 되었으면 앞 실패를 이어 적지 않는다", async (t) => {
  const f = fixture(t)
  f.add(f.home, "user", "1.0.0")
  const failing = fakeExec((command) => (command.startsWith("claude plugin update ") ? { code: 1 } : undefined))
  assert.equal((await updatePlugins({ ...optionsOf(f), exec: failing.exec, now: 1000 }))?.results[0].result, "failed")
  const report = await updatePlugins({ ...optionsOf(f), exec: fakeExec().exec, now: 1000 + UPDATE_MS })
  assert.equal(report?.results[0].result, "skipped")
})

test("보내지 못한 실패 알림의 표시는 그 기록이 그대로일 때만 지운다", (t) => {
  const { stateDir } = fixture(t)
  const report = { version: "1.2.0", checkedAt: 1000, results: [], failureNotified: "1.2.0" }
  const save = (over: object) => writeFileSync(join(stateDir, "plugin-auto-update.json"), JSON.stringify({ ...report, ...over }))
  for (const [over, expected] of [
    [{}, undefined],
    [{ checkedAt: 2000 }, "1.2.0"],
    [{ failureNotified: "1.3.0" }, "1.3.0"],
  ] as const) {
    save(over)
    forgetFailureNotice(report, stateDir)
    assert.equal(readUpdateReport(stateDir)?.failureNotified, expected, JSON.stringify(over))
  }
})

// 마켓플레이스가 로컬 checkout 인 설치본 하나
function localFixture(t: { after: (fn: () => void) => void }, version = "1.0.0") {
  const f = fixture(t)
  f.add(f.home, "user", "1.0.0")
  const checkout = join(f.root, "checkout")
  mkdirSync(join(checkout, ".claude-plugin"), { recursive: true })
  writeFileSync(join(checkout, ".claude-plugin", "plugin.json"), JSON.stringify({ version }))
  const known = (source: object) => writeFileSync(join(f.home, "plugins", "known_marketplaces.json"), JSON.stringify({ "fos-skills": { source } }))
  known({ source: "directory", path: checkout })
  return { ...f, checkout, known }
}

test("로컬 마켓플레이스는 뒤처졌고 저장소 최상위의 깨끗한 main 일 때만 받는다", async (t) => {
  const pulls = async (answers: Record<string, Partial<RunResult>>, version?: string) => {
    const f = localFixture(t, version)
    const { exec, commands } = fakeExec((command, { cwd }) => (cwd === f.checkout ? answers[command.split(" ")[1]] : undefined))
    const report = await updatePlugins({ ...optionsOf(f), exec, now: 1000 })
    assert.deepEqual([report?.results[0].result, report?.results[0].reason], ["success", undefined])
    return commands.filter((command) => command.startsWith("git pull"))
  }
  assert.deepEqual(await pulls({}), ["git pull --ff-only --no-autostash"])
  assert.deepEqual(await pulls({}, "1.2.0"), [], "main 과 같은 버전이다")
  for (const answers of [
    { "rev-parse": { code: 128 } },
    { "rev-parse": { stdout: "sub/\n" } },
    { "symbolic-ref": { code: 1 } },
    { "symbolic-ref": { stdout: "feat/a\n" } },
    { status: { code: 128 } },
    { status: { stdout: " M a.ts\n" } },
  ]) {
    assert.deepEqual(await pulls(answers), [], JSON.stringify(answers))
  }
})

test("source 가 directory 이고 경로가 글자인 마켓플레이스만 로컬 폴더로 본다", (t) => {
  const f = localFixture(t)
  assert.deepEqual(localMarketplace(f.home), { path: f.checkout, version: "1.0.0" })
  for (const source of [
    { source: "github", path: f.checkout },
    { source: "directory", path: 5 },
  ]) {
    f.known(source)
    assert.equal(localMarketplace(f.home), null, JSON.stringify(source))
  }
})

// stopChildren 이 적은 신호는 이 프로세스에서 지워지지 않는다. 파일의 마지막에 둔다
test("종료 신호를 받으면 받던 checkout 을 더 바꾸지 않고, 다음 설치본의 갱신과 옛 버전 정리를 하지 않는다", async (t) => {
  const f = localFixture(t)
  f.add(f.home, "project", "1.0.0", f.root)
  let pruned = false
  const prune = () => {
    pruned = true
    return { removed: 0, failed: 0, bytes: 0 }
  }
  const { exec, commands, updates } = fakeExec((command) => {
    if (command.startsWith("git status")) void stopChildren("SIGTERM", 0)
  })
  const report = await update({ ...optionsOf(f), exec, now: 1000, prune })
  assert.deepEqual(
    commands.filter((command) => command.startsWith("git pull")),
    [],
  )
  assert.equal(updates().length, 1)
  assert.equal(report?.results.length, 1)
  assert.equal(pruned, false)
})
