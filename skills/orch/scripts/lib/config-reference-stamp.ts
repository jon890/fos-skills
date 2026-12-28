// 설정 참고 파일(<orch 루트>/config.reference.jsonc)이 지금 번들의 것인지 판정하고, 낡았으면 생성기를 자식 프로세스로 부른다.
// zod 와 설정 검사표를 읽지 않는다. 진입점(bin/orch.ts)과 상주 루프 시작(loop/lifecycle.ts)이 부르는 가벼운 확인이다.
//
// 지문(referenceStamp): 번들 버전과, 기본값과 설명을 정하는 파일(scripts/core/*.ts, lib/setup/config-reference.ts)의 이름, 크기, 수정 시각을 묶은 해시.
//   설치본은 버전마다 폴더가 따로라 지문이 고정되고, 체크아웃은 파일을 고치면 지문이 바뀐다.
// 파일 첫 줄의 표지(형식은 config-reference-file.schema.ts)로 판정한다.
//   ours     표지가 있다. 지문이 같으면 다시 쓰지 않는다
//   foreign  같은 이름의 파일에 표지가 없다. 사용자가 쓴 파일로 보고 보존한다
//   missing  파일이 없다
// 갱신(refreshInChild): Git 저장소이고 orch 루트가 있을 때만 확인한다. 루트를 새로 만들지 않는다. 낡았거나 없으면 scripts/config/config-reference.ts 를 띄운다.
//   체크아웃 번들(번들 루트에 .git)은 orch 가 만든 파일이 이미 있으면 바꾸지 않는다. 고치는 중인 체크아웃과 설치본이 같은 파일을 번갈아 다시 쓰지 않게 한다.
//   생성기가 쓰지 않고 끝나면 <orch 루트>/state/config-reference.json 에 그 지문을 남긴다(형식은 config-reference.schema.ts). 같은 지문이면
//   reason kept(Git 이 추적해 보존)는 번들이 바뀔 때까지, failed 는 RETRY_MS 동안 다시 띄우지 않는다. 명령마다 생성기를 띄워 느려지지 않게 하려는 것이다.
//   생성기가 실패해도 부른 명령은 계속한다. 이유는 생성기가 stderr 에 낸다.
import { AsyncLocalStorage } from "node:async_hooks"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { parseMark, REFERENCE_MARK } from "./config-reference-file.schema.ts"
import { parseHeld, type Held } from "./config-reference.schema.ts"
import { folderDoubt } from "./folder-place.ts"
import { mainCheckout } from "./git.ts"
import { NAMES, orchDir } from "./paths.ts"
import { stateFile } from "./state-layout.ts"

export const RETRY_MS = 10 * 60_000

function pluginVersion(bundle: string): string {
  try {
    const version: unknown = JSON.parse(readFileSync(join(bundle, ".claude-plugin", "plugin.json"), "utf8")).version
    return typeof version === "string" && version ? version : "-"
  } catch {
    return "-"
  }
}

// scriptsDir 는 번들의 skills/orch/scripts 다. 끝 슬래시나 상대 경로로 받아도 같은 지문이 나오도록 먼저 정규화한다.
// 해시에 넣는 파일 이름은 이 폴더 기준이라, 호출처마다 경로 모양이 다르면 같은 번들이 다른 지문이 되어 참고 파일을 번갈아 다시 쓴다
export function referenceStamp(given: string): { stamp: string; version: string } {
  const scriptsDir = resolve(given)
  const bundle = resolve(scriptsDir, "..", "..", "..")
  const version = pluginVersion(bundle)
  const hash = createHash("sha256").update(version)
  const core = join(scriptsDir, "core")
  const files = [
    ...readdirSync(core)
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".spec.ts"))
      .sort()
      .map((name) => join(core, name)),
    join(scriptsDir, "lib", "setup", "config-reference.ts"),
  ]
  for (const file of files) {
    const stat = statSync(file)
    hash.update(`\n${file.slice(scriptsDir.length)}:${stat.size}:${stat.mtimeMs}`)
  }
  return { stamp: hash.digest("hex").slice(0, 16), version }
}

function readHead(file: string, bytes = 1024): string {
  const fd = openSync(file, "r")
  try {
    const buffer = Buffer.alloc(bytes)
    const read = readSync(fd, buffer, 0, bytes, 0)
    return buffer.subarray(0, read).toString("utf8")
  } finally {
    closeSync(fd)
  }
}

export function readStamp(file: string): { kind: "missing" } | { kind: "foreign" } | { kind: "ours"; stamp: string } {
  let head: string
  try {
    if (!statSync(file).isFile()) return { kind: "foreign" }
    head = readHead(file)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" }
    throw e
  }
  const stamp = parseMark(head)
  return stamp === null ? { kind: "foreign" } : { kind: "ours", stamp }
}

export function stampLine(stamp: { stamp: string; version: string }): string {
  return `// ${REFERENCE_MARK} stamp=${stamp.stamp} version=${stamp.version}`
}

const heldFile = (repo: string) => stateFile(repo, "config-reference.json")

// 생성기가 쓰지 않고 끝난 지문을 남기거나(reason) 지운다(null)
export function markHeld(repo: string, stamp: string, reason: Held["reason"] | null, now = Date.now()): void {
  if (reason === null) return heldFile(repo).read((file) => rmSync(file, { force: true }))
  heldFile(repo).write((file) => writeFileSync(file, `${JSON.stringify({ stamp, reason, at: now } satisfies Held)}\n`))
}

function held(repo: string, stamp: string, now: number): boolean {
  return heldFile(repo).read((file) => {
    try {
      const value = parseHeld(JSON.parse(readFileSync(file, "utf8")))
      return value !== null && value.stamp === stamp && (value.reason === "kept" || now - value.at < RETRY_MS)
    } catch {
      return false
    }
  })
}

const isCheckout = (scriptsDir: string) => existsSync(join(resolve(scriptsDir, "..", "..", ".."), ".git"))

// 생성기를 띄우는 함수의 주입 자리다. 테스트가 상주 루프를 같은 프로세스에서 부를 때 생성기를 띄우지 않게 바꿔 끼운다.
// lib/proc.ts 의 withRun 과 같게 이 호출에서 시작한 비동기 흐름에만 적용한다
const spawners = new AsyncLocalStorage<typeof spawnSync>()

export function withReferenceSpawn<T>(spawn: typeof spawnSync, action: () => T): T {
  return spawners.run(spawn, action)
}

// 진입점과 상주 루프가 부른다. 던지지 않는다. 돌린 결과(확인만 했는지, 생성기를 띄웠는지)를 돌려준다
export function refreshInChild(
  repo: string,
  scriptsDir: string,
  spawn: typeof spawnSync = spawners.getStore() ?? spawnSync,
  now = Date.now(),
): "no-root" | "current" | "foreign" | "held" | "spawned" | "failed" {
  try {
    if (!existsSync(join(mainCheckout(repo), ".git"))) return "no-root"
    // 폴더를 정하지 못하면 기다리지 않는다. 이유는 이어서 도는 명령이 알린다
    if (folderDoubt(repo) !== null) return "no-root"
    const root = orchDir(repo)
    if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) return "no-root"
    const found = readStamp(join(root, NAMES.reference))
    if (found.kind === "foreign") return "foreign"
    if (found.kind === "ours" && isCheckout(scriptsDir)) return "current"
    const stamp = referenceStamp(scriptsDir).stamp
    if (found.kind === "ours" && found.stamp === stamp) return "current"
    if (held(repo, stamp, now)) return "held"
    const env = { ...process.env }
    delete env.ORCH_OUTPUT
    delete env.ORCH_CONTEXT
    const result = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", join(scriptsDir, "config", "config-reference.ts"), "--repo", repo], {
      stdio: ["ignore", "ignore", "inherit"],
      env,
      timeout: 30_000,
    })
    if (result.error || result.status !== 0) {
      markHeld(repo, stamp, "failed", now)
      if (result.error) process.stderr.write(`orch: 설정 참고 파일을 갱신하지 못했다: ${result.error.message}. ${RETRY_MS / 60_000}분 뒤의 orch 실행에서 다시 시도한다\n`)
      return "failed"
    }
    return "spawned"
  } catch (e) {
    process.stderr.write(`orch: 설정 참고 파일을 확인하지 못했다: ${(e as Error).message}. 다음 orch 실행에서 다시 시도한다\n`)
    return "failed"
  }
}
