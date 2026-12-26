// 루프 부모가 30분마다 머신의 fos-skills 캐시 설치본을 확인한다. 테스트는 설정 폴더와 명령 실행기를 임시 폴더로 주입한다.
//
// 대상: ~/.claude 와 Orca 프로필 home 들이다. 프로필의 plugins 는 보통 ~/.claude/plugins 링크라(lib/accounts/claude-profile.ts) 설치 기록이 같다.
//     plugins 폴더의 실제 경로(realpath)가 같은 설정 폴더는 하나로 묶어 처음 것(~/.claude 가 앞)만 갱신한다(distinctConfigDirs).
//     묶지 않으면 같은 기록을 프로필 수만큼 갱신하고, 앞 갱신이 끝난 기록을 낡은 값으로 다시 보고 결과를 겹쳐 적었다.
// 성공: 갱신 뒤 설치 기록의 version 이 main 이상이다. 낮으면 실패이고 이유에 실제 version 과 설정 폴더를 적는다.
//     마켓플레이스가 로컬 폴더(known_marketplaces.json 의 source 가 directory)면 claude 는 그 폴더의 version 을 설치한다.
//     로컬 버전이 뒤처졌고 checkout 이 깨끗한 main 이면 fast-forward 로 받은 뒤 갱신한다.
//     그래도 설치 기록이 main 보다 낮으면 이유에 로컬 폴더와 그 폴더의 version 을 붙인다.
// 정리: 이번에 갱신에 성공한 설정 폴더마다 fos-skills 옛 버전 폴더 가운데 설치 기록에 없고 실행 중 프로세스가 쓰지 않는 것을 지운다.
//     판정과 삭제는 machine-cleanup 의 delete_plugin_cache.ts(pruneOldVersions)가 소유한다. 같은 플러그인 안의 스킬이라 그대로 가져다 쓴다.
//     정리할 때만 동적 import 한다. 그 폴더가 없는 번들(일부만 복사한 테스트 번들 등)에서도 루프와 갱신은 그대로 돌고 정리만 실패로 남는다.
//     갱신 전에 뜬 Claude 세션이 읽고 있을 수 있는 버전은 남긴다. 버전마다 설치 기록에서 처음 빠진 것을 본 시각을 상태 폴더의
//     plugin-cache-retired.json 에 남기고, 그 시각이 가장 오래된 세션의 시작보다 앞선 버전만 지운다.
//     갱신 직전 설치 기록이 가리키던 폴더는 넘겨서 옛 시각을 버린다. 빠졌다가 다시 설치된 버전도 이번 갱신으로 빠진 것으로 다시 센다.
//     결과는 report.prune 에 남겨 updateSummary 가 갱신 결과 줄 옆에 한 줄로 보인다. 판정이나 삭제가 실패해도 results 는 바꾸지 않는다.
// 갱신 예정(willSelfUpdate): orch doctor 가 낡은 설치본을 사용자에게 알릴지 정할 때 쓴다. 아래를 모두 채워야 참이다.
//     설치본이 갱신 대상(updateTargets)에 있다. 다른 플러그인과 대상 밖 설정 폴더의 설치본은 아니다.
//     갱신이 돌고 있다. 부르는 쪽 저장소에 갱신을 켠 상주 루프가 있거나, 결과 기록의 checkedAt 이 확인 주기의 두 배 안이고
//         그 기록을 쓴 루프(loopPid)가 아직 살아 있다. 결과 기록은 머신 공용이라 다른 저장소의 루프가 갱신해도 참이다.
//         루프를 모두 멈추면 기록이 새것이어도 거짓이다.
//     마지막 확인에서 그 설치본의 갱신이 실패하지 않았고, main 버전 읽기가 두 번 잇따라 실패하지 않았다(mainFailures).
import { randomUUID } from "node:crypto"
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, statSync, unlinkSync, writeSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { writeFileAtomic } from "../../../../modules/kit/atomic-write.ts"
import { compareFosPluginVersions as comparePluginVersion } from "../../../../modules/kit/fos-plugin-version.ts"
import { reclaim } from "../lib/coordinator/events.ts"
import { identity, sameIdentity } from "../lib/process.ts"
import { runAsync, stopping } from "../lib/proc.ts"
import type { RunOptions, RunResult } from "../lib/proc.ts"
import { profilesRoot } from "../lib/accounts/claude-profile.ts"
import { canonical, PLUGIN } from "../lib/install-record.ts"
import type { PruneSummary } from "../../../machine-cleanup/scripts/delete_plugin_cache.ts"

export const UPDATE_MS = 30 * 60 * 1000
const COMMAND_MS = 180_000
const MARKETPLACE = PLUGIN.split("@")[1]
type Entry = { scope?: unknown; projectPath?: unknown; installPath?: unknown; version?: unknown }
export type UpdateResult = { configDir: string; scope: string; projectPath?: string; oldVersion: string; result: "success" | "failed" | "skipped"; reason?: string }
export type PruneReport = PruneSummary | { error: string }
export type UpdateReport = {
  version: string
  checkedAt: number
  results: UpdateResult[]
  failureNotified?: string
  notifyFailure?: boolean
  prune?: PruneReport
  mainFailures?: number
  loopPid?: number
}
type Exec = (argv: string[], options?: RunOptions) => Promise<RunResult>
// 갱신한 설정 폴더들의 plugins 폴더를 받아 옛 버전 폴더를 지운다. retiredFile 은 버전이 설치 기록에서 빠진 시각을 남기는 파일이고,
// installedBefore 는 갱신 직전 설치 기록이 가리키던 폴더다. 쓰는 버전을 확인하지 못하면 던진다
export type Prune = (pluginsDirs: string[], retiredFile: string, installedBefore: string[]) => PruneSummary | Promise<PruneSummary>
type Options = { home?: string; profiles?: string; stateDir?: string; repository?: string; now?: number; exec?: Exec; prune?: Prune }

const [PLUGIN_NAME] = PLUGIN.split("@")

const defaultPrune: Prune = async (dirs, retiredFile, installedBefore) => {
  const { pruneOldVersions } = await import("../../../machine-cleanup/scripts/delete_plugin_cache.ts")
  return pruneOldVersions(dirs, { marketplace: MARKETPLACE, plugin: PLUGIN_NAME, retiredFile, installedBefore })
}

// 머리 주석의 「정리」. 실패는 이유만 남긴다
export async function pruneAfterUpdate(configDirs: string[], stateDir: string, installedBefore: string[], prune: Prune = defaultPrune): Promise<PruneReport | undefined> {
  if (configDirs.length === 0) return undefined
  try {
    return await prune(
      configDirs.map((dir) => join(dir, "plugins")),
      join(stateDir, "plugin-cache-retired.json"),
      installedBefore,
    )
  } catch (e) {
    return { error: (e instanceof Error ? e.message : String(e)).split("\n")[0] }
  }
}

export { comparePluginVersion }

export function configDirs(home: string, profiles: string): string[] {
  let ids: string[] = []
  try {
    ids = readdirSync(profiles)
  } catch {
    /* Orca 미설치 */
  }
  return [...new Set([home, ...ids.map((id) => join(profiles, id, "home"))].map((dir) => resolve(dir)))]
}

// plugins 폴더의 실제 경로가 같은 설정 폴더를 하나로 묶는다(머리 주석의 「대상」). plugins 가 없으면 설정 폴더 경로로 센다
export function distinctConfigDirs(dirs: string[]): string[] {
  const seen = new Set<string>()
  return dirs.filter((dir) => {
    let key: string
    try {
      key = realpathSync(join(dir, "plugins"))
    } catch {
      key = dir
    }
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

// 마켓플레이스가 로컬 폴더면 그 폴더와 그 폴더의 플러그인 version. 아니거나 읽지 못하면 null
export function localMarketplace(configDir: string): { path: string; version: string } | null {
  try {
    const known = JSON.parse(readFileSync(join(configDir, "plugins", "known_marketplaces.json"), "utf8"))?.[MARKETPLACE]
    const source = known?.source
    if (source?.source !== "directory" || typeof source.path !== "string") return null
    let version = "-"
    try {
      version = String(JSON.parse(readFileSync(join(source.path, ".claude-plugin", "plugin.json"), "utf8")).version ?? "-")
    } catch {
      /* 폴더가 없으면 - */
    }
    return { path: source.path, version }
  } catch {
    return null
  }
}

// 갱신 뒤 기록이 main 보다 낮을 때의 이유(머리 주석의 「성공」)
export function behindReason(configDir: string, recorded: string | undefined, main: string): string {
  const local = localMarketplace(configDir)
  const hint = local ? `. 마켓플레이스가 로컬 폴더 ${local.path}(version ${local.version})라 그 checkout 을 main 으로 받아야 한다` : ""
  return `설치 기록의 version ${recorded || "-"} 이 main ${main} 보다 낮다(${configDir})${hint}`
}

function records(dir: string): Entry[] {
  try {
    const rows: unknown = JSON.parse(readFileSync(join(dir, "plugins", "installed_plugins.json"), "utf8")).plugins?.[PLUGIN]
    return Array.isArray(rows) ? rows.filter((row): row is Entry => row !== null && typeof row === "object") : []
  } catch {
    return []
  }
}

function cacheEntry(entry: Entry, configDirs: string[]): entry is Entry & { installPath: string; scope: "user" | "project" | "local" } {
  const installPath = entry.installPath
  if (typeof installPath !== "string" || !configDirs.some((dir) => installPath.startsWith(join(dir, "plugins", "cache", "fos-skills", "fos-skills") + "/"))) return false
  if (!["user", "project", "local"].includes(String(entry.scope))) return false
  return entry.scope === "user" || (typeof entry.projectPath === "string" && entry.projectPath.length > 0)
}

// 갱신 대상. 설치 기록을 함께 쓰는 설정 폴더는 하나로 묶는다(머리 주석의 「대상」)
function updateTargets(home: string, profiles: string) {
  const dirs = configDirs(home, profiles)
  return distinctConfigDirs(dirs).flatMap((configDir) =>
    records(configDir)
      .filter((entry) => cacheEntry(entry, dirs))
      .map((entry) => ({ configDir, entry })),
  )
}

const projectOf = (entry: Entry): string | undefined => (typeof entry.projectPath === "string" ? entry.projectPath : undefined)

const defaultHome = (): string => process.env.ORCH_PLUGIN_UPDATE_HOME ?? join(homedir(), ".claude")

// pid 가 살아 있는 상주 루프 프로세스인지. pid 가 다른 프로세스에 다시 쓰인 것은 명령줄로 거른다. 읽지 못하면 아니라고 본다
function loopRunning(pid: number): boolean {
  try {
    return identity(pid)?.includes("orch-loop") ?? false
  } catch {
    return false
  }
}

type Judge = Pick<Options, "home" | "profiles" | "stateDir" | "now"> & { isLoop?: (pid: number) => boolean }

// 머리 주석의 「갱신 예정」. loopHere 는 부르는 쪽 저장소에 갱신을 켠 상주 루프가 있는지다
export function willSelfUpdate(bundle: string, loopHere: boolean, options: Judge = {}): boolean {
  const target = canonical(bundle)
  const mine = updateTargets(options.home ?? defaultHome(), options.profiles ?? profilesRoot()).filter(({ entry }) => canonical(entry.installPath) === target)
  if (mine.length === 0) return false
  const report = readUpdateReport(options.stateDir ?? updateStateDir())
  if (!report) return loopHere
  if ((report.mainFailures ?? 0) >= 2) return false
  const failed = report.results.some(
    (row) => row.result === "failed" && mine.some(({ configDir, entry }) => row.configDir === configDir && row.scope === entry.scope && row.projectPath === projectOf(entry)),
  )
  if (failed) return false
  if (loopHere) return true
  const fresh = (options.now ?? Date.now()) - report.checkedAt < 2 * UPDATE_MS
  return fresh && report.loopPid !== undefined && (options.isLoop ?? loopRunning)(report.loopPid)
}

function installedVersion(entry: Entry): string {
  if (typeof entry.version === "string" && comparePluginVersion(entry.version, entry.version) !== null) return entry.version
  try {
    const manifest = JSON.parse(readFileSync(join(String(entry.installPath), ".claude-plugin", "plugin.json"), "utf8"))
    return typeof manifest.version === "string" ? manifest.version : ""
  } catch {
    return ""
  }
}

function stateFile(dir: string): string {
  return join(dir, "plugin-auto-update.json")
}

export function updateStateDir(): string {
  return process.env.ORCH_PLUGIN_UPDATE_STATE_DIR ?? join(homedir(), ".cache", "fos-skills")
}

export function readUpdateReport(dir: string): UpdateReport | null {
  try {
    const value = JSON.parse(readFileSync(stateFile(dir), "utf8"))
    return typeof value.version === "string" && typeof value.checkedAt === "number" && Array.isArray(value.results) ? value : null
  } catch {
    return null
  }
}

function saveReport(dir: string, report: UpdateReport): void {
  writeFileAtomic(stateFile(dir), JSON.stringify(report) + "\n")
}

// 보내지 못한 실패 알림의 알린 표시를 지운다. 그 사이 다른 루프가 새로 확인했으면 그 기록을 둔다
export function forgetFailureNotice(report: UpdateReport, stateDir = updateStateDir()): void {
  const saved = readUpdateReport(stateDir)
  if (saved?.checkedAt !== report.checkedAt || saved.failureNotified !== report.version) return
  saveReport(stateDir, { ...saved, failureNotified: undefined })
}

function lockContent(file: string): string | null {
  try {
    return readFileSync(file, "utf8")
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null
    throw e
  }
}

export function acquireUpdateLock(file: string): string | null {
  const own = identity(process.pid)
  if (!own) throw new Error("현재 프로세스 식별 정보를 읽지 못했다")
  const token = JSON.stringify({ pid: process.pid, identity: own, nonce: randomUUID() })
  for (;;) {
    let fd: number
    try {
      fd = openSync(file, "wx")
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e
      const seen = lockContent(file)
      if (seen === null) continue
      if (!seen.trim() && Date.now() - statSync(file).mtimeMs < 1000) return null
      let holder: { pid?: unknown; identity?: unknown } = {}
      try {
        holder = JSON.parse(seen)
      } catch {
        /* 깨진 잠금은 회수한다 */
      }
      if (Number.isInteger(holder.pid)) {
        // 주인이 살아 있는데 식별 정보를 읽지 못하면 identity 가 던져 잠금을 회수하지 않는다
        const now = identity(Number(holder.pid))
        if (typeof holder.identity === "string" && sameIdentity(holder.identity, now)) return null
      }
      if (reclaim(file, seen) === "retry") continue
      return null
    }
    try {
      writeSync(fd, token)
    } finally {
      closeSync(fd)
    }
    return token
  }
}

function releaseUpdateLock(file: string, token: string): void {
  if (lockContent(file) === token) unlinkSync(file)
}

function lastLine(command: RunResult): string {
  return (command.stderr || command.stdout || `종료 코드 ${command.code}`).trim().split("\n").at(-1) ?? ""
}

async function pullLocalMarketplace(configDir: string, version: string, exec: Exec): Promise<string | undefined> {
  const local = localMarketplace(configDir)
  if (!local || comparePluginVersion(local.version, version) !== -1) return
  const options = { cwd: local.path, timeoutMs: COMMAND_MS, group: true }
  const top = await exec(["git", "rev-parse", "--show-prefix"], options)
  if (top.code !== 0 || top.stdout.trim()) return
  const branch = await exec(["git", "symbolic-ref", "--quiet", "--short", "HEAD"], options)
  if (branch.code !== 0 || branch.stdout.trim() !== "main") return
  const status = await exec(["git", "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"], options)
  if (status.code !== 0 || status.stdout.trim() || stopping()) return
  const pull = await exec(["git", "pull", "--ff-only", "--no-autostash"], options)
  if (pull.code !== 0) return "로컬 마켓플레이스를 받지 못했다: " + lastLine(pull)
}

async function mainVersion(repository: string, exec: Exec): Promise<string> {
  const head = await exec(["git", "ls-remote", repository, "refs/heads/main"], { timeoutMs: 10_000 })
  const sha = /^([0-9a-f]{40})\s+refs\/heads\/main$/m.exec(head.stdout)?.[1]
  if (head.code !== 0 || !sha) throw new Error("main 커밋을 읽지 못했다")
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/.]+?)(?:\.git)?\/?$/.exec(repository)
  if (!match) throw new Error("GitHub 저장소 주소를 읽지 못했다")
  const url = `https://raw.githubusercontent.com/${match[1]}/${match[2]}/${sha}/.claude-plugin/plugin.json`
  const manifest = await exec(["curl", "-fsSL", "--max-time", "10", url], { timeoutMs: 12_000 })
  if (manifest.code !== 0) throw new Error("main 플러그인 버전을 읽지 못했다")
  const version = JSON.parse(manifest.stdout).version
  if (typeof version !== "string" || comparePluginVersion(version, version) === null) throw new Error("main 플러그인 버전이 올바르지 않다")
  return version
}

export async function updatePlugins(options: Options = {}): Promise<UpdateReport | null> {
  const home = options.home ?? defaultHome()
  const profiles = options.profiles ?? profilesRoot()
  const stateDir = options.stateDir ?? updateStateDir()
  const exec = options.exec ?? runAsync
  const now = options.now ?? Date.now()
  mkdirSync(stateDir, { recursive: true })
  const lock = join(stateDir, "plugin-auto-update.lock")
  const token = acquireUpdateLock(lock)
  if (!token) return null
  try {
    const previous = readUpdateReport(stateDir)
    if (previous && now - previous.checkedAt < UPDATE_MS) return null
    const targets = updateTargets(home, profiles)
    if (targets.length === 0) return null
    const manifestFile = fileURLToPath(new URL("../../../../.claude-plugin/plugin.json", import.meta.url))
    const repository = options.repository ?? JSON.parse(readFileSync(manifestFile, "utf8")).repository
    let version: string
    try {
      version = await mainVersion(repository, exec)
    } catch (e) {
      const mainFailures = (previous?.mainFailures ?? 0) + 1
      saveReport(stateDir, { version: previous?.version ?? "", checkedAt: now, results: previous?.results ?? [], failureNotified: previous?.failureNotified, mainFailures, loopPid: process.pid })
      throw e
    }
    const results: UpdateResult[] = []
    // 마켓플레이스 사본이 낡으면 update 가 낡은 버전을 최신으로 본다. 프로필마다 update 전에 한 번 갱신한다.
    const marketplace = new Map<string, string | undefined>()
    const updated = new Set<string>()
    const installedBefore = targets.map(({ entry }) => String(entry.installPath))
    for (const { configDir, entry } of targets) {
      const projectPath = typeof entry.projectPath === "string" ? entry.projectPath : undefined
      const oldVersion = installedVersion(entry)
      const comparison = comparePluginVersion(oldVersion, version)
      if (comparison === null) {
        results.push({ configDir, scope: entry.scope, projectPath, oldVersion: oldVersion || "-", result: "failed", reason: "설치본 버전을 읽지 못했다" })
        continue
      }
      if (comparison >= 0) {
        const earlier =
          comparison === 0 && previous?.version === version
            ? previous.results.find((row) => row.configDir === configDir && row.scope === entry.scope && row.projectPath === projectPath && row.result === "success")
            : undefined
        results.push(earlier ?? { configDir, scope: entry.scope, projectPath, oldVersion, result: "skipped", reason: comparison === 0 ? "이미 최신" : "main 보다 높음" })
        continue
      }
      if (stopping()) break
      if (!marketplace.has(configDir)) {
        const pullFailure = await pullLocalMarketplace(configDir, version, exec)
        const refreshed = await exec(["claude", "plugin", "marketplace", "update", MARKETPLACE], {
          cwd: configDir,
          env: { CLAUDE_CONFIG_DIR: configDir },
          timeoutMs: COMMAND_MS,
          group: true,
        })
        const failures = [pullFailure, refreshed.code === 0 ? undefined : "마켓플레이스 갱신 실패: " + lastLine(refreshed)]
        marketplace.set(configDir, failures.filter(Boolean).join(". ") || undefined)
      }
      const marketplaceFailure = marketplace.get(configDir)
      const cwd = entry.scope === "user" ? configDir : String(entry.projectPath)
      const command = await exec(["claude", "plugin", "update", PLUGIN, "--scope", entry.scope, "--yes"], {
        cwd,
        env: { CLAUDE_CONFIG_DIR: configDir },
        timeoutMs: COMMAND_MS,
        group: true,
      })
      const row = records(configDir).find((found) => found.scope === entry.scope && found.projectPath === entry.projectPath)
      const recorded = typeof row?.version === "string" ? row.version : undefined
      const reached = recorded !== undefined && (comparePluginVersion(recorded, version) ?? -1) >= 0
      if (command.code === 0 && reached) {
        updated.add(configDir)
        results.push({ configDir, scope: entry.scope, projectPath, oldVersion, result: "success", ...(marketplaceFailure ? { reason: marketplaceFailure } : {}) })
      } else {
        const reason = command.code !== 0 ? lastLine(command) : behindReason(configDir, recorded, version)
        results.push({ configDir, scope: entry.scope, projectPath, oldVersion, result: "failed", reason: marketplaceFailure ? `${reason} (${marketplaceFailure})` : reason })
      }
    }
    const notifyFailure = results.some((row) => row.result === "failed") && previous?.failureNotified !== version
    const prune = stopping() ? undefined : await pruneAfterUpdate([...updated], stateDir, installedBefore, options.prune)
    const report: UpdateReport = {
      version,
      checkedAt: now,
      loopPid: process.pid,
      results,
      failureNotified: notifyFailure ? version : previous?.failureNotified,
      ...(notifyFailure ? { notifyFailure: true } : {}),
      ...(prune ? { prune } : {}),
    }
    saveReport(stateDir, report)
    return report
  } finally {
    releaseUpdateLock(lock, token)
  }
}

export function updateSummary(report: UpdateReport): string {
  const lines = report.results.map(
    (row) =>
      `${row.configDir} ${row.scope}${row.projectPath ? " " + row.projectPath : ""}: ${row.oldVersion} → ${row.result === "success" ? report.version + " 성공" : row.result === "skipped" ? row.reason : "실패: " + row.reason}`,
  )
  const headline = report.results.some((row) => row.result === "success")
    ? `fos-skills ${report.version} 설치됨, 세션은 쉴 때 다시 읽는다`
    : report.results.some((row) => row.result === "failed")
      ? `fos-skills ${report.version} 설치 실패`
      : `fos-skills ${report.version} 변경 없음`
  const prune = pruneLine(report.prune)
  return [headline, ...lines, ...(prune ? [prune] : [])].join("\n")
}

// 옛 버전 폴더 정리 결과 한 줄. 지운 것도 실패도 없으면 줄을 내지 않는다
export function pruneLine(prune: PruneReport | undefined): string | null {
  if (!prune) return null
  if ("error" in prune) return `옛 버전 폴더 정리 안 함: ${prune.error}`
  if (prune.removed === 0 && prune.failed === 0) return null
  return `옛 버전 폴더 ${prune.removed}개 ${sizeText(prune.bytes)} 지움${prune.failed ? `, 실패 ${prune.failed}개` : ""}`
}

// machine-cleanup 의 human 과 같은 꼴(1024 단위, 소수 한 자리). 이 파일을 불러올 때 그 스킬을 읽지 않으려고 따로 둔다
function sizeText(bytes: number): string {
  let num = bytes
  for (const unit of ["B", "KB", "MB"]) {
    if (num < 1024) return `${num.toFixed(1)}${unit}`
    num /= 1024
  }
  return `${num.toFixed(1)}GB`
}
