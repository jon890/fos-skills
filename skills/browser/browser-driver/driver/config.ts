// 설정 파일과 기본 제한 시간.

import { readdirSync, statSync } from "node:fs"
import { dirname } from "node:path"
import { JsonDecodeError, exists, isFile, loadJson, osErrorMessage, pyExpanduser, pyHomePrefix, pyPath, pyReadText, pyResolve, pyStrCompare, pyTruthy, shQuote } from "./pylike.ts"
import { UsageError } from "./errors.ts"
import { eprint } from "./io.ts"
import { currentRuntime, runtimeEnv } from "./runtime.ts"

export const READY_TIMEOUT_DEFAULT = 30000n
export const WAIT_TIMEOUT_DEFAULT = 10000n
export const WAIT_INTERVAL = 150

type Env = Record<string, string | undefined>

// 예전 버전이 읽던 설정 위치다. 이제 읽지 않고, 파일이 남아 있으면 옮기라고 경고만 한다.
const oldConfig = (home?: string): string => pyPath(`${home === undefined ? pyHomePrefix() : home}/.claude/browser.config.json`)

export function claudeConfigDir(env: Env, home?: string): string {
  if (env.CLAUDE_CONFIG_DIR) return pyResolve(pyExpanduser(env.CLAUDE_CONFIG_DIR))
  return pyPath(`${home === undefined ? pyHomePrefix() : home}/.claude`)
}

// 본체가 플러그인 설치 캐시 안에 있으면 그 플러그인의 데이터 폴더를 낸다. 아니면 null.
//
// <루트>/plugins/cache/<마켓플레이스>/<플러그인>/<버전>/skills/browser/browser-driver/driver/config.ts
// 위 경로에서만 데이터 폴더를 돌려준다.
// 어느 도구의 설치본인지는 <루트>/config.toml 로 구분한다.
//   - config.toml 이 파일이면 Codex 설치본이다. Codex 에는 데이터 폴더가 없어서
//     두 도구를 함께 쓰는 사람의 설정이 하나가 되도록 Claude 설정 폴더의 것을 쓴다.
//     <Claude 설정 폴더>/plugins/data/<플러그인>-<마켓플레이스>/
//     Claude 설정 폴더는 환경변수 CLAUDE_CONFIG_DIR 가 비어 있지 않으면 그 값, 아니면 ~/.claude 다.
//   - 없으면 Claude Code 설치본이다. <루트>/plugins/data/<플러그인>-<마켓플레이스>/
// 이름 규칙은 Claude Code 2.1.286 과 Codex 0.159.3 에서 실측했다.
// 저장소 체크아웃이나 ~/.claude/scripts/ 링크는 이 꼴이 아니므로 실체 경로를 본다.
// 읽기만 한다.
export function pluginDataDir(moduleFile: string, env: Env, home?: string): string | null {
  const parts = pyResolve(moduleFile).split("/")
  const tail = ["skills", "browser", "browser-driver", "driver"]
  if (parts.length < 11 || !tail.every((name, i) => parts.at(i - 5) === name)) return null
  const [plugins, cache, marketplace, plugin] = parts.slice(-10, -6)
  if (plugins !== "plugins" || cache !== "cache") return null
  let root = pyPath(parts.slice(0, -10).join("/") || "/")
  if (isFile(pyPath(`${root}/config.toml`))) root = claudeConfigDir(env, home)
  return `${root}/plugins/data/${plugin}-${marketplace}`
}

// path 가 빈 문자열이면 쓸 설정 파일이 없다는 뜻이다. 설정 없이 자동 감지로 돈다.
export type ConfigResolution = { path: string; reason: string; searched: string[]; warning: string }

// 설정 경로와 판정 근거를 함께 낸다.
//
// BROWSER_CONFIG, 캐시의 해당 플러그인 데이터, 캐시 밖의 단일 후보 순이다.
// 캐시 안에서는 데이터 파일이 없어도 그 경로를 낸다. 캐시 밖에서 후보가 하나가 아니면 경로가 없다.
// 캐시 밖에서는 Claude 설정 폴더의 plugins/data/*/browser.config.json 을 찾는다.
// 후보가 여럿이면 고르지 않고 경고한다.
// 고른 파일이 없는데 예전 위치(~/.claude/browser.config.json)에 파일이 있으면 읽지 않고 옮기는 법을 경고에 담는다.
// 읽기만 한다. 폴더를 만들거나 파일을 옮기지 않는다.
export function resolveConfig(env: Env, moduleFile: string, home?: string): ConfigResolution {
  if (env.BROWSER_CONFIG) {
    const path = pyPath(env.BROWSER_CONFIG)
    return { path, reason: "환경변수 BROWSER_CONFIG", searched: [path], warning: "" }
  }
  const searched: string[] = []
  const warnings: string[] = []
  let path = ""
  let reason: string
  const data = pluginDataDir(moduleFile, env, home)
  if (data !== null) {
    path = `${data}/browser.config.json`
    searched.push(path)
    if (isFile(path)) return { path, reason: "설치 캐시의 해당 플러그인 데이터 폴더", searched, warning: "" }
    reason = "해당 플러그인 데이터 폴더에 설정이 없어 설정 없이 돈다"
  } else {
    const dataRoot = `${claudeConfigDir(env, home)}/plugins/data`
    searched.push(`${dataRoot}/*/browser.config.json`)
    const candidates = globConfigs(dataRoot)
    searched.push(...candidates)
    if (candidates.length === 1) return { path: candidates[0], reason: "설치 캐시 밖에서 플러그인 데이터 설정 후보가 하나", searched, warning: "" }
    if (candidates.length > 0) {
      reason = "설치 캐시 밖에서 플러그인 데이터 설정 후보가 여러 개여서 설정 없이 돈다"
      warnings.push(`경고: ${reason}\n후보 목록:\n${candidates.map((p) => `  ${p}`).join("\n")}\n쓸 파일을 BROWSER_CONFIG 로 지정한다.`)
    } else {
      reason = "설치 캐시 밖에서 플러그인 데이터 설정 후보가 없어 설정 없이 돈다"
    }
  }
  const old = oldConfig(home)
  if (isFile(old)) warnings.push(oldConfigNotice(old, path))
  return { path, reason, searched, warning: warnings.join("\n") }
}

// 예전 위치의 설정을 읽지 않는다는 경고와 옮기는 명령이다
function oldConfigNotice(old: string, target: string): string {
  const head = `경고: ${old} 는 예전 설정 위치라 읽지 않는다.`
  if (target) return `${head} 플러그인 데이터 폴더로 옮긴다:\n  mkdir -p ${shQuote(dirname(target))} && mv ${shQuote(old)} ${shQuote(target)}`
  return `${head} 쓸 파일을 BROWSER_CONFIG 로 지정한다:\n  export BROWSER_CONFIG=${shQuote(old)}`
}

// Path(data_root).glob("*/browser.config.json") 가운데 파일인 것을 이름순으로. 폴더가 없거나 읽을 수 없으면 비었다
function globConfigs(dataRoot: string): string[] {
  let names: string[]
  try {
    names = readdirSync(dataRoot)
  } catch {
    return []
  }
  return names
    .filter((name) => {
      const dir = `${dataRoot}/${name}`
      try {
        return statSync(dir).isDirectory()
      } catch {
        return false
      }
    })
    .sort(pyStrCompare)
    .map((name) => `${dataRoot}/${name}/browser.config.json`)
    .filter(isFile)
}

// 캐시 밖에서 여러 후보가 있을 때의 경고는 stdout 대신 stderr 로 낸다
const defaultResolution = resolveConfig(process.env, import.meta.filename)
if (defaultResolution.warning) eprint(defaultResolution.warning)
const resolutions = new WeakMap<object, ConfigResolution>()
export function configResolution(): ConfigResolution {
  const runtime = currentRuntime()
  if (!runtime) return defaultResolution
  let resolution = resolutions.get(runtime)
  if (!resolution) {
    resolution = resolveConfig(runtimeEnv(), import.meta.filename)
    resolutions.set(runtime, resolution)
    if (resolution.warning) eprint(resolution.warning)
  }
  return resolution
}
export const configPath = (): string => configResolution().path
// 안내 문구에 넣을 설정 파일 이름이다. 경로가 없으면 BROWSER_CONFIG 로 지정하라고 쓴다
export const configTarget = (): string => configPath() || "BROWSER_CONFIG 로 지정한 설정 파일"

// 용도별 프로필 설정이 없을 때 실제 탐색 경로와 복구 명령을 안내한다
export function profileConfigGuidance(): string {
  const paths = configResolution()
    .searched.map((p) => `  ${p}`)
    .join("\n")
  return (
    `\n설정 파일: ${configPath() || "(없음)"}\n설정 판정: ${configResolution().reason}` +
    `\n찾아본 경로:\n${paths}` +
    "\negoProfiles 가 있는 설정 파일을 BROWSER_CONFIG 로 지정한다." +
    '\n  export BROWSER_CONFIG="/실제/설정/browser.config.json"'
  )
}

// 설정 파일에서 키 하나를 읽는다. 파일이나 키가 없으면 null. 값이 거짓(0, 빈 문자열 등)이면 없는 것으로 본다
export function configValue(key: string): unknown {
  if (!configPath() || !exists(configPath())) return null
  let data: unknown
  try {
    data = loadJson(pyReadText(configPath()))
  } catch (error) {
    if (error instanceof JsonDecodeError) throw new UsageError(`${configPath()} 를 읽지 못했다: ${error.message}`)
    if ((error as NodeJS.ErrnoException).code === "ERR_ENCODING_INVALID_ENCODED_DATA") throw new UsageError(`${configPath()} 를 읽지 못했다: UTF-8 이 아니다`)
    if ((error as NodeJS.ErrnoException).code) throw new UsageError(`${configPath()} 를 읽지 못했다: ${osErrorMessage(error, configPath())}`)
    throw error
  }
  if (!(data instanceof Map)) throw new UsageError(`${configPath()} 를 읽지 못했다: 최상위가 JSON 객체가 아니다`)
  const value = data.get(key)
  return pyTruthy(value) ? value : null
}
