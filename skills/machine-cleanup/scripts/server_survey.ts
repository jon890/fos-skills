#!/usr/bin/env node
// 리눅스 컴퓨터의 디스크, 메모리와 정리 후보를 조사해 JSON 하나로 쓴다. 이 컴퓨터에서 돈다. 아무것도 지우지 않는다.
//
// 사용법:
//   server_survey.ts TARGET --json-out SURVEY [--no-fetch] [--no-check-prs] [--no-disk-tree]
//
// TARGET 은 server_target.ts 가 쓴 대상 파일이다. 대상이 이 컴퓨터여도 같은 코드가 돈다.
//
// 어느 서버에나 있는 것은 셸 연결 하나로 표준 명령(df, du, find, cat, docker 등)만 돌려 읽는다. 서버에 Node 가 없어도 된다.
// 설정에 적은 항목(백업, git 저장소, Hermes, 설정이 가리키는 이미지)과 대화 기록은 remote_survey.ts 를 서버로 보내 Node 로 읽는다.
//
// 못 읽은 것과 없는 것을 나눈다.
//   error    있는데 읽지 못했다. 설정이 있는 서버면 server_classify.ts 가 삭제를 모두 막는다
//   skipped  도구가 없거나 설정에 적지 않았다. 이유를 보이고 나머지를 계속한다
// --no-disk-tree 는 디스크 전체의 큰 폴더를 재지 않는다. 정리 뒤 다시 잴 때 쓴다.
//
// 종료 코드: 0 조사 완료, 1 접속 실패나 다른 서버, 2 사용법이나 입력 오류.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { isMain, write, type RunResult } from "./io.ts"
import { sendScript } from "./remote.ts"
import { type CachePlaces, snapPlaces, TOOL_CACHES, TRASH, WHOLE } from "./server_classify.ts"
import { foreignEngine, isConfigured, parseRef, recentPulls, taggedAt } from "./lib/image_refs.ts"
import type { OwnedLinks, RealPaths } from "./lib/owned_paths.ts"
import { needsNode, type Json } from "./lib/server_config.ts"
import { probe } from "./lib/server_probe.ts"
import { hasNode, loadTarget, MIN_NODE_MAJOR, type Target } from "./lib/server_state.ts"
import { COMMON_LOCK, COMMON_LOCK_FAILED, openSession, type Session, SessionError } from "./lib/session.ts"

const USAGE = "usage: server_survey.ts TARGET --json-out FILE [--no-fetch] [--no-check-prs] [--no-disk-tree]\n"

export const SYSTEM_PATHS = ["/tmp", "/var/tmp", "/var/cache/apt", "/var/log"]
export const COMMON_HOME_PATHS = [TRASH, "~/.npm"]
// 설정 파일이 있는 서버에서만 보는 자리
export const CONFIG_HOME_PATHS = ["~/.local/share/pnpm", "~/.cache"]
const EXISTS = '[ -e "$1" ] || [ -L "$1" ]'
// 사용자마다 홈에 둔 snap 리비전의 데이터. 있으면 `=경로`, 볼 권한이 없어 있는지 모르면 `?경로` 를 낸다. 없는 것이 확인되면 내지 않는다
export const SNAP_HOMES = `if [ -e "$3" ] && [ ! -r "$3" ]; then printf '?%s\\0' "$3"; fi
for h in "$3"/* "$4"; do
  [ -e "$h" ] || continue
  at="$h/snap/$1/$2"
  if [ -e "$at" ] || [ -L "$at" ]; then printf '=%s\\0' "$at"; continue; fi
  d="$at"
  while [ ! -e "$d" ] && [ ! -L "$d" ]; do d="\${d%/*}"; done
  [ -x "$d" ] || printf '?%s\\0' "$at"
done`
const DU_SEC = 600
const SWAP_TOP = 10
const TOOLS = ["docker", "npm", "pnpm", "journalctl", "snap", "timeout", "nice"]

class SectionError extends Error {}

// ---------- 출력 읽기 ----------

export const zeroList = (text: string): string[] => text.split("\0").filter(Boolean)

// `du -k` 출력(`KB<탭>경로` 줄)을 [경로, 바이트] 로 읽는다
export function parseDu(text: string): Map<string, number> {
  const out = new Map<string, number>()
  for (const line of text.split("\n")) {
    const m = /^(\d+)\t(.+)$/.exec(line)
    if (m) out.set(m[2], Number(m[1]) * 1024)
  }
  return out
}

export function parseDf(text: string): { disk_total: number | null; disk_free: number | null } {
  const f = text.trim().split("\n").at(-1)!.split(/\s+/)
  const at = f.findIndex((v) => /^\d+%$/.test(v))
  return at >= 3 ? { disk_total: Number(f[at - 3]) * 1024, disk_free: Number(f[at - 1]) * 1024 } : { disk_total: null, disk_free: null }
}

const REAL_FS = new Set(["ext2", "ext3", "ext4", "xfs", "btrfs", "zfs", "f2fs", "jfs", "reiserfs", "bcachefs"])

// 디스크에 있는 마운트. 같은 장치를 여러 곳에 붙인 것(bind mount)은 가장 바깥 하나만 남긴다
export function parseMounts(text: string): string[] {
  const best = new Map<string, { root: string; point: string }>()
  const unescape = (s: string) => s.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)))
  for (const line of text.split("\n")) {
    const f = line.split(" ")
    const dash = f.indexOf("-", 6)
    if (dash < 0) continue
    const [dev, root, point, type] = [f[2], unescape(f[3]), unescape(f[4]), f[dash + 1]]
    if (point !== "/" && !REAL_FS.has(type)) continue
    const key = point === "/" ? "/" : type === "btrfs" || type === "zfs" ? `${dev} ${root}` : dev
    const old = best.get(key)
    if (!old || root.length < old.root.length || (root.length === old.root.length && point.length < old.point.length)) best.set(key, { root, point })
    // 루트 파일 시스템의 일부를 다른 곳에 붙인 것은 `/` 를 잴 때 이미 들어간다
    if (point === "/") best.set(dev, { root: "", point })
  }
  return [...new Set([...best.values()].map((v) => v.point))].sort()
}

export const BIG_DIRS = 15

// 큰 폴더. 크기의 대부분이 안쪽 폴더 하나에서 나오면 안쪽만 남겨 어디가 큰지 바로 보이게 한다
export function bigDirs(sizes: Map<string, number>, mount: string, limit = BIG_DIRS): { path: string; size: number }[] {
  const biggestChild = new Map<string, number>()
  for (const [path, size] of sizes) {
    const parent = path.slice(0, path.lastIndexOf("/")) || "/"
    if (path !== parent) biggestChild.set(parent, Math.max(biggestChild.get(parent) ?? 0, size))
  }
  return [...sizes]
    .filter(([path, size]) => path !== mount && size > 0 && (biggestChild.get(path) ?? 0) < size * 0.8)
    .map(([path, size]) => ({ path, size }))
    .sort((a, b) => b.size - a.size)
    .slice(0, limit)
}

// du 가 읽지 못한 폴더
export const deniedPaths = (stderr: string): string[] => [...stderr.matchAll(/^du: [^/]*(\/.*?)['’"]?: Permission denied$/gm)].map((m) => m[1])

export function parseMeminfo(text: string): Json {
  const kib = (key: string): number | null => {
    const m = new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(text)
    return m ? Number(m[1]) * 1024 : null
  }
  const swapTotal = kib("SwapTotal")
  const swapFree = kib("SwapFree")
  return { mem_total: kib("MemTotal"), mem_available: kib("MemAvailable"), swap_total: swapTotal, swap_used: swapTotal !== null && swapFree !== null ? swapTotal - swapFree : null }
}

// 이어 붙인 /proc/<pid>/status 에서 스왑을 많이 쓰는 프로세스를 고른다
export function parseSwapTop(text: string, limit = SWAP_TOP): Json[] {
  const rows: Json[] = []
  for (const block of text.split(/^(?=Name:)/m)) {
    const swap = /^VmSwap:\s+(\d+)\s*kB/m.exec(block)
    const pid = /^Pid:\s*(\d+)/m.exec(block)
    if (!swap || !pid || swap[1] === "0") continue
    rows.push({ pid: Number(pid[1]), name: /^Name:\s*(.*)$/m.exec(block)?.[1] ?? "?", swap: Number(swap[1]) * 1024 })
  }
  return rows.sort((a, b) => b.swap - a.swap).slice(0, limit)
}

const UNITS: Record<string, number> = { B: 1, KB: 1e3, KIB: 1024, MB: 1e6, MIB: 1024 ** 2, GB: 1e9, GIB: 1024 ** 3, TB: 1e12, TIB: 1024 ** 4 }

// docker stats 의 "95.51MiB" 같은 값을 바이트로
export function parseDockerSize(text: string): number | null {
  const m = /^([\d.]+)\s*([A-Za-z]+)$/.exec(text.trim())
  if (!m) return null
  const unit = UNITS[m[2].toUpperCase()]
  return unit ? Math.round(Number(m[1]) * unit) : null
}

// docker stats 줄과 inspect 의 한도를 컨테이너 이름으로 합친다
export function containerMemory(statsJsonLines: string, inspectLines: string): Json[] {
  const limits = new Map<string, [number, number]>()
  for (const line of inspectLines.split("\n").filter(Boolean)) {
    const [name, mem, swap] = line.trim().split(/\s+/)
    limits.set(name.replace(/^\//, ""), [Number(mem), Number(swap)])
  }
  return statsJsonLines
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .map((s) => {
      const usage = parseDockerSize(String(s.MemUsage ?? "").split("/")[0] ?? "")
      const [limit, swapLimit] = limits.get(s.Name) ?? [0, 0]
      return { name: s.Name, usage, limit: limit || null, swap_limit: swapLimit || null }
    })
    .sort((a, b) => (b.usage ?? 0) - (a.usage ?? 0))
}

export function parseJournal(text: string): string | null {
  const m = /take up ([\d.]+[KMGT]?)/.exec(text)
  return m ? m[1] : null
}

// 지금 쓰는 리비전이 따로 있는 snap 의 이전 리비전. 사용자가 꺼 둔 앱은 하나뿐인 리비전도 disabled 라 뺀다
export function parseSnaps(text: string): { name: string; revision: string }[] {
  const rows = text
    .split("\n")
    .slice(1)
    .map((l) => l.split(/\s+/).filter(Boolean))
    .filter((f) => f.length >= 6)
  const off = (f: string[]) => f[f.length - 1].includes("disabled")
  const active = new Set(rows.filter((f) => !off(f)).map((f) => f[0]))
  return rows.filter((f) => off(f) && active.has(f[0])).map((f) => ({ name: f[0], revision: f[2] }))
}

// 실패한 작업이나 직접 만든 사본으로 보이는 이름. 고정 경로 목록에 없어도 확인 필요로 낸다
export const COPY_NAME = /\.failed-|\.bak(?:$|[.-])|-backup(?:$|[.-])/
export const HOME_TOP = 10

// 가장 최근에 지난 매일 정리 시각의 epoch 초. now 와 zone(`+0900`)은 그 서버의 시각이다
export function lastDailyPrune(now: number, zone: string, hhmm: string): number {
  const offset = (zone.startsWith("-") ? -1 : 1) * (Number(zone.slice(1, 3)) * 3600 + Number(zone.slice(3, 5)) * 60)
  const [h, m] = hhmm.split(":").map(Number)
  const midnight = Math.floor((now + offset) / 86400) * 86400 - offset
  const at = midnight + h * 3600 + m * 60
  return at > now ? at - 86400 : at
}

// ---------- 조사 ----------

const why = (r: RunResult): string => (r.failure ? r.message : r.stderr.trim().split("\n")[0] || `종료 코드 ${r.code}`)

export class Surveyor {
  private readonly s: Session
  private readonly target: Target
  readonly tools = new Set<string>()
  constructor(session: Session, target: Target) {
    this.s = session
    this.target = target
  }

  private get config(): Json | null {
    return this.target.config
  }

  private expand(path: string): string {
    return expandIn(this.target, path)
  }

  // 오래 걸릴 수 있는 명령. 서버의 timeout 이 먼저 끝내 연결은 살아 있다
  private slow(argv: string[], sec: number): Promise<RunResult> {
    return this.s.run(this.tools.has("timeout") ? ["timeout", String(sec), ...argv] : argv, { timeoutSec: sec + 30 })
  }

  async findTools(): Promise<void> {
    const found = await Promise.all(TOOLS.map((t) => this.s.run(["sh", "-c", 'command -v "$1"', "sh", t])))
    TOOLS.forEach((t, i) => {
      if (!found[i].failure && found[i].code === 0) this.tools.add(t)
    })
    // BusyBox 의 flock 은 삭제에 쓰는 옵션을 받지 않는다. 다른 정리가 잠금을 쥐고 있어도 쓸 수 있는 것이다
    const lock = await this.s.run(["flock", "-E", String(COMMON_LOCK_FAILED), "-n", COMMON_LOCK, "true"])
    if (!lock.failure && [0, COMMON_LOCK_FAILED].includes(lock.code) && this.tools.has("timeout")) this.tools.add("flock")
  }

  // 설정의 잠금 파일이 아직 없으면 알린다. 배포가 처음 돌 때 생기는 파일일 수 있어 막지는 않는다.
  // 경로가 틀렸을 수도 있어, 이미지는 lock 을 적지 않은 서버처럼 다룬다(lock_missing)
  async lockNote(): Promise<string | null> {
    if (!this.config?.lock) return null
    const there = await this.s.run(["test", "-e", this.expand(this.config.lock)])
    return there.code === 0 ? null : `설정의 잠금 파일이 없다(${this.config.lock}). 배포가 쓰는 경로와 같은지 확인한다`
  }

  async clock(): Promise<Json> {
    const text = await this.s.text(["date", "+%s %z"])
    const m = /^(\d+) ([+-]\d{4})\s*$/.exec(text ?? "")
    if (!m) throw new SectionError("date 를 읽지 못했다")
    const now = Number(m[1])
    return { now, last_daily_prune: this.config?.daily_prune ? lastDailyPrune(now, m[2], this.config.daily_prune) : null }
  }

  async disk(): Promise<Json> {
    const text = await this.s.text(["df", "-kP", "/"])
    if (text === null) throw new SectionError("df 가 실패했다")
    return parseDf(text)
  }

  // 디스크 전체의 큰 폴더. 다른 파일 시스템으로 넘어가지 않게 마운트마다 따로 잰다
  async diskTree(): Promise<Json[]> {
    const mounts = parseMounts((await this.s.text(["cat", "/proc/self/mountinfo"])) ?? "")
    const out: Json[] = []
    for (const mount of mounts.length ? mounts : ["/"]) {
      // 파일 하나만 붙인 마운트(컨테이너의 /etc/hosts 등)는 폴더가 아니다
      if ((await this.s.run(["test", "-d", mount])).code !== 0) continue
      const [df, du] = await Promise.all([this.s.text(["df", "-kP", mount]), this.slow([...(this.tools.has("nice") ? ["nice", "-n", "19"] : []), "du", "-x", "-k", "-d", "3", mount], DU_SEC)])
      const denied = deniedPaths(du.stderr)
      out.push({
        mount,
        ...(df === null ? {} : parseDf(df)),
        dirs: bigDirs(parseDu(du.stdout), mount),
        denied: denied.slice(0, 20),
        denied_count: denied.length,
        error: du.failure ? du.message : du.code === 124 || du.code === 143 ? `${DU_SEC}초 안에 다 재지 못했다. 잰 데까지 보인다` : null,
      })
    }
    return out
  }

  async memory(): Promise<Json> {
    const [info, status] = await Promise.all([this.s.text(["cat", "/proc/meminfo"]), this.s.run(["sh", "-c", "cat /proc/[0-9]*/status 2>/dev/null"])])
    if (info === null) throw new SectionError("/proc/meminfo 를 읽지 못했다")
    const out: Json = { ...parseMeminfo(info), swap_top: parseSwapTop(status.stdout) }
    if (!this.tools.has("docker")) return out
    const stats = await this.slow(["docker", "stats", "--no-stream", "--format", "{{json .}}"], 90)
    if (stats.failure || stats.code !== 0) return { ...out, containers_error: "docker stats 를 읽지 못했다" }
    const ids = ((await this.s.text(["docker", "ps", "-q"])) ?? "").split(/\s+/).filter(Boolean)
    const inspect = ids.length ? (await this.s.run(["docker", "inspect", "--format", "{{.Name}} {{.HostConfig.Memory}} {{.HostConfig.MemorySwap}}", ...ids])).stdout : ""
    return { ...out, containers: containerMemory(stats.stdout, inspect) }
  }

  // now 는 서버의 시각이다
  async docker(now: number): Promise<Json> {
    const foreign = await foreignEngine(this.s)
    if (foreign) throw new SectionError(`docker 명령이 이 서버가 아닌 엔진을 가리킨다(${foreign})`)
    const info = await this.s.run(["docker", "info", "--format", "{{json .}}"])
    let engine: Json = {}
    try {
      engine = JSON.parse(info.stdout)
    } catch {
      engine = {}
    }
    if (info.failure || info.code !== 0 || !engine.ServerVersion) throw new SectionError(`docker 에 접속하지 못했다: ${why(info)}`)
    const ps = await this.s.run(["docker", "ps", "-aq", "--no-trunc"])
    if (ps.failure || ps.code !== 0) throw new SectionError(`docker ps 가 실패했다: ${why(ps)}`)
    const ids = ps.stdout.split(/\s+/).filter(Boolean)
    const inUse = new Map<string, string>()
    if (ids.length) {
      // 그 사이 사라진 컨테이너가 있으면 inspect 가 1 로 끝나도 남은 결과는 낸다
      const done = await this.s.run(["docker", "inspect", "--format", "{{.Image}} {{.Config.Image}}", ...ids], { timeoutSec: 120 })
      for (const line of done.stdout.split("\n").filter(Boolean)) {
        const sp = line.indexOf(" ")
        inUse.set(line.slice(0, sp), parseRef(line.slice(sp + 1))[0])
      }
      if (inUse.size === 0) throw new SectionError(`docker inspect 가 실패했다: ${why(done)}`)
    }
    const ls = await this.s.run(["docker", "image", "ls", "-q", "--no-trunc"])
    if (ls.failure || ls.code !== 0) throw new SectionError(`docker image ls 가 실패했다: ${why(ls)}`)
    const imageIds = [...new Set(ls.stdout.split(/\s+/).filter(Boolean))].sort()
    let details: Json[] = []
    if (imageIds.length) {
      // 그 사이 지워진 이미지가 있으면 1 로 끝나도 남은 것은 낸다. 하나도 못 읽으면 실패다
      const done = await this.s.run(["docker", "image", "inspect", ...imageIds], { timeoutSec: 120 })
      try {
        details = JSON.parse(done.stdout.trim() || "[]")
      } catch {
        details = []
      }
      if (!details.length) throw new SectionError(`docker image inspect 가 실패했다: ${why(done)}`)
    }
    const [df, volumes, pulls] = await Promise.all([
      this.slow(["docker", "system", "df", "--format", "{{json .}}"], 120),
      this.s.text(["docker", "volume", "ls", "-q", "--filter", "dangling=true"]),
      recentPulls(this.s, now),
    ])
    const runningRepos = new Set(inUse.values())
    return {
      summary: (df.failure || df.code !== 0 ? "" : df.stdout)
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l)),
      // containerd 저장소는 직접 빌드한 이미지에도 digest 를 붙인다. digest 로 다시 받을 수 있는지 알 수 없다
      containerd: JSON.stringify(engine.DriverStatus ?? "").includes("io.containerd.snapshotter"),
      unused_images: details
        .filter((d) => !inUse.has(d.Id))
        .map((d) => {
          const tags: string[] = d.RepoTags ?? []
          const digests: string[] = d.RepoDigests ?? []
          const repos = [...new Set([...tags, ...digests].map((r) => parseRef(r)[0]))].sort()
          return {
            id: d.Id,
            tags,
            repos,
            digests,
            created: d.Created,
            tagged: taggedAt(d.Metadata?.LastTagTime, d.Id, [...tags, ...digests], pulls ?? new Map()),
            size: d.Size,
            running_other_version: repos.some((r) => runningRepos.has(r)),
          }
        }),
      dangling_volumes: volumes === null ? null : volumes.split(/\s+/).filter(Boolean).length,
      containers_in_use: ids.length,
      pulls_unknown: pulls === null,
    }
  }

  // 경로 하나의 크기. 없으면 null. 인자 하나씩 따로 잰다(한 번에 넘기면 겹치는 경로를 빼고 센다)
  private async sizeOf(path: string): Promise<{ size: number | null; complete: boolean } | null> {
    const there = await this.s.run(["sh", "-c", EXISTS, "sh", path])
    if (there.failure) throw new SectionError(there.message)
    if (there.code !== 0) return null
    const done = await this.slow(["du", "-sk", path], DU_SEC)
    if (done.failure) throw new SectionError(done.message)
    return { size: parseDu(done.stdout).get(path) ?? null, complete: done.code === 0 }
  }

  async paths(): Promise<Json[]> {
    const items: { path: string; owner: string | null }[] = [
      ...[...COMMON_HOME_PATHS, ...(this.config ? CONFIG_HOME_PATHS : []), ...SYSTEM_PATHS].map((path) => ({ path, owner: null })),
      ...(this.config?.owned_paths ?? []).map((o: Json) => ({ path: o.path, owner: o.owner })),
    ]
    const sizes = await Promise.all(items.map((i) => this.sizeOf(this.expand(i.path))))
    return items.flatMap((item, i) => (sizes[i] ? [{ ...item, ...sizes[i] }] : [])).sort((a, b) => (b.size ?? 0) - (a.size ?? 0))
  }

  // 정리 후보인 도구 캐시가 실제로 있는 폴더. 후보가 아니면 묻지 않는다. 묻기만 해도 도구가 기본 폴더를 만들 수 있다
  async toolCaches(paths: Json[]): Promise<Record<string, CachePlaces>> {
    const tools = TOOL_CACHES.filter(([tool, path]) => this.tools.has(tool) && paths.some((p) => p.path === path && !p.owner)).map(([tool]) => tool)
    return Object.fromEntries(await Promise.all(tools.map(async (tool) => [tool, await cachePlaces((argv) => this.slow(argv, 60), tool)])))
  }

  // 폴더 바로 아래의 이름. 폴더가 없으면 빈 목록이다
  private async children(dir: string, ...only: string[]): Promise<string[]> {
    if ((await this.s.run(["test", "-d", dir])).code !== 0) return []
    const done = await this.s.run(["find", dir, "-mindepth", "1", "-maxdepth", "1", ...only, "-print0"])
    if (done.failure || done.code !== 0) throw new SectionError(`${dir} 의 목록을 읽지 못했다: ${why(done)}`)
    return zeroList(done.stdout)
      .map((p) => p.slice(p.lastIndexOf("/") + 1))
      .sort()
  }

  async homeDirs(): Promise<Json> {
    const { home } = this.target
    const names = await this.children(home, "-type", "d")
    if (!names.length) return { complete: true, rows: [] }
    const done = await this.slow(["du", "-sk", "-x", ...names.map((n) => `${home}/${n}`)], DU_SEC)
    if (done.failure) throw new SectionError(done.message)
    const sizes = parseDu(done.stdout)
    const rows = names.map((name) => ({ name, size: sizes.get(`${home}/${name}`) ?? null, copy: COPY_NAME.test(name) })).sort((a, b) => (b.size ?? 0) - (a.size ?? 0))
    return { complete: done.code === 0, rows: rows.filter((r, i) => i < HOME_TOP || r.copy) }
  }

  async cacheDirs(): Promise<Json[]> {
    const base = this.expand("~/.cache")
    const rows = await Promise.all((await this.children(base)).map(async (name) => ({ name, ...(await this.sizeOf(`${base}/${name}`)) })))
    return rows.sort((a, b) => (b.size ?? 0) - (a.size ?? 0))
  }

  async trash(): Promise<Json[]> {
    const base = this.expand(TRASH)
    const infos = await this.children(`${base}/info`, "-name", "*.trashinfo")
    const rows = await Promise.all(
      infos
        // 깨진 글자가 든 이름은 정확히 가리킬 수 없어 후보로 내지 않는다
        .filter((n) => !n.includes("\uFFFD"))
        .map(async (info) => {
          const name = info.slice(0, -".trashinfo".length)
          const [text, size] = await Promise.all([this.s.text(["cat", `${base}/info/${info}`]), this.sizeOf(`${base}/files/${name}`)])
          return { name, moved: /^DeletionDate=(\S+)/m.exec(text ?? "")?.[1] ?? "", size: size?.size ?? null, complete: size?.complete ?? false }
        }),
    )
    return rows.sort((a, b) => (b.size ?? 0) - (a.size ?? 0))
  }

  // 휴지통에 있지만 후보로 내지 못한 항목의 수. 옮긴 기록이 없거나 이름을 읽지 못한 것이다
  async trashUnlisted(listed: Json[]): Promise<number> {
    const names = new Set(listed.map((t) => t.name))
    return (await this.children(`${this.expand(TRASH)}/files`)).filter((name) => !names.has(name)).length
  }

  async journal(): Promise<string | null> {
    return parseJournal((await this.s.text(["journalctl", "--disk-usage"])) ?? "")
  }

  private async snapHomes(snap: Json): Promise<Json> {
    const done = await this.s.run(["sh", "-c", SNAP_HOMES, "sh", snap.name, snap.revision, "/home", "/root"])
    if (done.failure || done.code !== 0) return {}
    const found = done.stdout.split("\0")
    const of = (mark: string): string[] => found.filter((line) => line.startsWith(mark)).map((line) => line.slice(1))
    return { homes: of("="), unseen_homes: of("?") }
  }

  async snaps(): Promise<Json[]> {
    return Promise.all(
      parseSnaps((await this.s.text(["snap", "list", "--all"])) ?? "").map(async (s) => {
        const size = await this.s.text(["stat", "-c", "%s", `/var/lib/snapd/snaps/${s.name}_${s.revision}.snap`])
        return { ...s, size: size === null ? null : Number(size), ...(this.config?.owned_paths ? await this.snapHomes(s) : {}) }
      }),
    )
  }
}

const expandIn = (target: Target, path: string): string => (path === "~" ? target.home : path.startsWith("~/") ? `${target.home}/${path.slice(2)}` : path)

// 적지 않았을 때 pnpm 이 쓰는 캐시 폴더
export const PNPM_CACHE = 'printf %s "${XDG_CACHE_HOME:-$HOME/.cache}/pnpm"'

// 도구의 정리 명령이 실제로 비우는 폴더를 도구에 물어 읽는다. 설정 파일이나 환경 변수로 옮겼을 수 있다.
// npm 은 캐시 폴더의 _cacache 를 비운다. pnpm 은 store 와, 따로 있는 캐시 폴더의 metadata* 와 dlx 를 비운다.
// npm 은 설정을 묻기만 해도 로그를 쓰고 오래된 로그를 지운다. 로그 폴더를 쓸 수 없는 곳으로 두어 막는다
export async function cachePlaces(run: (argv: string[]) => Promise<RunResult>, tool: string): Promise<CachePlaces> {
  const read = async (...argv: string[]): Promise<string> => {
    const done = await run(argv)
    if (done.failure || done.code !== 0) throw new SectionError(why(done))
    return done.stdout.replace(/\n$/, "")
  }
  // 상대 경로나 여러 줄, UTF-8 이 아닌 이름이면 어느 폴더인지 알 수 없다
  const folder = (text: string): string => {
    if (!text.startsWith("/") || /[\n\uFFFD]/.test(text)) throw new SectionError(`경로가 아닌 답이다: ${text.slice(0, 80) || "빈 답"}`)
    return text
  }
  try {
    if (tool === "npm") {
      const cache = folder(await read("npm", "config", "get", "cache", "--logs-dir=/dev/null", "--no-update-notifier"))
      return { places: [cache, `${cache}/_cacache`] }
    }
    const store = folder(await read("pnpm", "store", "path"))
    const set = await read("pnpm", "config", "get", "cache-dir")
    const cache = folder(set === "undefined" ? await read("sh", "-c", PNPM_CACHE) : set)
    return { places: [store, cache, `${cache}/dlx`] }
  } catch (error) {
    if (!(error instanceof SectionError)) throw error
    return { error: error.message }
  }
}

// 링크를 따라간 실제 경로. 확인하지 못했으면 null. 아직 없는 경로면 readlink 가 답하는 상위 폴더까지 올라가 나머지를 붙인다
async function realOf(s: Session, path: string): Promise<string | null> {
  for (let at = path; at; at = at.slice(0, at.lastIndexOf("/"))) {
    const real = (await s.text(["readlink", "-f", at]))?.replace(/\n$/, "")
    // UTF-8 이 아닌 이름은 U+FFFD 로 바뀌어 다른 자리로 보인다
    if (!real?.startsWith("/") || real.includes("\uFFFD")) continue
    if (at === path) return real
    // 여기부터 정말 없어야 한다. 있으면 그 안을 보지 못한 것이다
    return (await s.run(["sh", "-c", EXISTS, "sh", at])).code === 1 ? `${real}${path.slice(at.length)}` : null
  }
  return null
}

// 홈의 끝에 `/` 가 붙어 있으면 `//` 가 생긴다. readlink 의 답과 견주려고 맞춘다
const plainIn = (target: Target, path: string): string =>
  expandIn(target, path)
    .replace(/\/+/g, "/")
    .replace(/(.)\/$/, "$1")

// 설정의 owned_paths 와 정리할 자리의 실제 경로. 확인하지 못한 것은 null 이다.
// caches 는 도구가 답한 실제 캐시 폴더다(cachePlaces).
// 볼 권한이 없는 다른 사용자의 홈은 구하지 않고 적힌 자리만 비교한다. 모두 null 이면 snap 이 늘 남는다
export async function realPaths(s: Session, target: Target, snaps: Json[] = [], caches: string[] = []): Promise<RealPaths> {
  const paths = [
    "~",
    "~/.cache",
    ...SYSTEM_PATHS,
    ...Object.values(WHOLE).flat(),
    ...caches,
    ...snaps.flatMap((snap) => snapPlaces({ ...snap, unseen_homes: [] })),
    ...target.config!.owned_paths.map((o: Json) => o.path),
  ]
  return Object.fromEntries(await Promise.all(paths.map(async (p) => [p, await realOf(s, plainIn(target, p))])))
}

// Node 가 없는 서버에서는 거치는 자리를 구하지 못한다(remote_survey.ts 의 walkLinks). 실제 경로가 적힌 그대로여서
// 링크를 하나도 거치지 않는 것이 확인된 지킬 경로만 빈 목록이고, 나머지는 모르는 것(null)이다
export function straightOnly(target: Target, reals: RealPaths): OwnedLinks {
  return Object.fromEntries(target.config!.owned_paths.map(({ path }: Json) => [path, reals[path] === plainIn(target, path) ? [] : null]))
}

type Skipped = { section: string; reason: string }

const section = async (fn: () => Promise<any>): Promise<any> => {
  try {
    return await fn()
  } catch (error) {
    if (!(error instanceof SectionError || error instanceof SyntaxError)) throw error
    return { error: error.message }
  }
}

// 설정에 적은 항목을 서버의 Node 로 조사한다
function configSections(target: Target, args: string[]): Json {
  const config = target.config!
  const sections = [
    "sessions",
    ...(config.backup ? ["backups"] : []),
    ...(config.repos ? ["git"] : []),
    ...(config.hermes ? ["hermes"] : []),
    ...(config.configured_images ? ["configured_refs"] : []),
    ...(config.owned_paths ? ["owned_links"] : []),
  ]
  const all = (error: string): Json => Object.fromEntries(sections.map((s) => [s, { error }]))
  const dir = mkdtempSync(join(tmpdir(), "mc-config-"))
  try {
    const file = join(dir, "config.json")
    writeFileSync(file, JSON.stringify(config))
    const done = sendScript({ where: target, inputs: [file], script: "remote_survey.ts", args: ["--config", file, ...args], capture: true })
    if (done.code !== 0) return all(`서버에서 조사 스크립트가 실패했다(종료 코드 ${done.code})`)
    const data = JSON.parse(done.stdout.toString("utf8"))
    return { ...all("조사 결과가 없다"), ...data }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    return all("조사 스크립트의 출력을 읽지 못했다")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export async function survey(target: Target, digest: string, opts: { args: string[]; diskTree: boolean }): Promise<Json> {
  const config = target.config
  const skipped: Skipped[] = []
  const skip = (name: string, reason: string) => void skipped.push({ section: name, reason })
  const session = await openSession(target)
  const data: Json = { target_digest: digest, identity: target.identity, home: target.home }
  try {
    const seen = await probe(session)
    if (seen?.identity !== target.identity) throw new SessionError(1, "대상 파일을 만들 때와 다른 서버다. server_target.ts 부터 다시 돌린다")
    const s = new Surveyor(session, target)
    await s.findTools()
    Object.assign(data, await s.clock())
    const lockNote = await s.lockNote()
    if (lockNote) skip("잠금", lockNote)
    data.lock_missing = lockNote !== null
    data.host = await section(() => s.disk())
    data.memory = await section(() => s.memory())
    if (s.tools.has("docker")) data.docker = await section(() => s.docker(data.now))
    else if (config?.configured_images || config?.owned_images) data.docker = { error: "docker 명령이 없다. 설정에는 이미지 항목이 있다" }
    else skip("Docker", "docker 명령이 없다")
    // configured_images 와 배포 잠금이 모두 있는 서버는 받은 시각을 보지 않는다
    if (data.docker?.pulls_unknown && !(config?.configured_images && config.lock && !data.lock_missing))
      skip("이미지를 받은 기록", "docker events 를 읽지 못해 방금 받은 이미지가 후보에 있을 수 있다. 삭제할 때 다시 읽고, 그때도 읽지 못하면 남긴다")
    data.paths = await section(() => s.paths())
    const caches = await s.toolCaches(Array.isArray(data.paths) ? data.paths : [])
    data.tool_caches = caches
    if (config && s.tools.has("snap")) data.snaps = await section(() => s.snaps())
    if (config?.owned_paths) {
      data.real_paths = await realPaths(
        session,
        target,
        Array.isArray(data.snaps) ? data.snaps : [],
        Object.values(caches).flatMap((c) => ("places" in c ? c.places : [])),
      )
      if (!hasNode(target)) data.owned_links = straightOnly(target, data.real_paths)
    }
    data.trash = await section(() => s.trash())
    if (Array.isArray(data.trash)) data.trash_unlisted = await section(() => s.trashUnlisted(data.trash))
    if (s.tools.has("journalctl")) data.journal = await section(() => s.journal())
    else skip("journal", "journalctl 명령이 없다")
    if (Array.isArray(data.paths) && !data.paths.some((p: Json) => p.path === "/var/cache/apt")) skip("apt 캐시", "/var/cache/apt 가 없다")
    if (config) {
      data.cache_dirs = await section(() => s.cacheDirs())
      data.home_dirs = await section(() => s.homeDirs())
    }
    if (opts.diskTree) data.disks = await section(() => s.diskTree())
    data.tools = [...s.tools]
  } finally {
    await session.close()
  }
  if (config) {
    const names: [string, string][] = [
      ["backup", "백업"],
      ["repos", "git 저장소"],
      ["hermes", "Hermes 세션"],
    ]
    for (const [key, name] of names) if (config[key] === undefined) skip(name, `설정에 ${key} 가 없다`)
    if (hasNode(target)) {
      const more = configSections(target, opts.args)
      const refs = more.configured_refs
      delete more.configured_refs
      Object.assign(data, more)
      if (config.configured_images && data.docker && !data.docker.error) {
        if (Array.isArray(refs?.refs)) {
          for (const i of data.docker.unused_images) i.configured = isConfigured(i.tags, i.digests, refs.refs)
          data.docker.unresolved_refs = refs.unresolved
        } else data.docker = { error: `설정이 가리키는 이미지를 읽지 못했다: ${refs?.error ?? "결과가 없다"}` }
      }
    } else {
      const reason = `서버에 Node ${MIN_NODE_MAJOR} 이상이 없다(${target.node ?? "없음"})`
      skip("대화 기록", reason)
      for (const [key, name] of names) if (needsNode(config).includes(key)) skip(name, reason)
      if (config.configured_images) {
        skip("Docker 이미지 정리", `${reason}. 설정이 가리키는 이미지를 구분하지 못해 모두 남긴다`)
        for (const i of data.docker?.unused_images ?? []) i.configured = "unknown"
      }
    }
  }
  data.skipped = skipped
  return data
}

export async function main(argv: string[]): Promise<number> {
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { "json-out": { type: "string" }, "no-fetch": { type: "boolean" }, "no-check-prs": { type: "boolean" }, "no-disk-tree": { type: "boolean" } },
    })
  } catch (error) {
    write(2, `${USAGE}${(error as Error).message}\n`)
    return 2
  }
  const { values, positionals } = parsed
  if (positionals.length !== 1 || !values["json-out"]) {
    write(2, USAGE)
    return 2
  }
  let loaded
  try {
    loaded = loadTarget(positionals[0])
  } catch (error) {
    write(2, `대상 파일을 읽지 못했다: ${(error as Error).message}\n`)
    return 2
  }
  const args = [...(values["no-fetch"] ? ["--no-fetch"] : []), ...(values["no-check-prs"] ? ["--no-check-prs"] : [])]
  try {
    const data = await survey(loaded.target, loaded.digest, { args, diskTree: !values["no-disk-tree"] })
    writeFileSync(values["json-out"], `${JSON.stringify(data)}\n`)
  } catch (error) {
    if (!(error instanceof SessionError || error instanceof SectionError)) throw error
    write(2, `${error.message}\n`)
    return 1
  }
  write(1, `조사 완료: ${loaded.target.label}\n`)
  return 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = await main(process.argv.slice(2))
