// <orch 루트>/config.json 읽기의 한 벌이다.
//
// 최상위는 절(Section)마다 객체 하나다. 절과 키의 원본은 core/config-keys.ts 이고 `orch config show --all <절>` 이 보인다.
// 키 이름은 그 절을 읽는 명령의 옵션 이름에서 하이픈을 밑줄로 바꾼 것이다.
// docker 절은 lib/cleanup/docker.ts 의 dockerRules 가 읽는다.
//
// 판정:
//   - 파일도 링크도 없으면 빈 객체다. 끊긴 링크나 열 수 없는 파일은 없는 것으로 보지 않고 ConfigError 다
//   - JSON 이 깨졌거나, 최상위가 객체가 아니거나, 모르는 최상위 절이 있거나, 절이 객체가 아니면 ConfigError 다
//     모르는 최상위 절도 막는 것은 절 이름의 오타(queu)가 조용히 무시되지 않게 하려는 것이다
//   - 절 안의 키는 명령이 타입 구역(core/config-zone.ts 의 readKeys, rawSection)으로 읽는다. 아는 키는 키 정의 표(core/config-keys.ts)가 갖고,
//     모르는 키가 있으면 ConfigError 다
// 명령은 ConfigError 를 사용법 오류(종료 코드 2)로 바꾼다. orch doctor 만 문제를 INVALID-CONFIG 와 종료 코드 1 로 알린다.
//
// 쓰기(orch config set/unset, orch init --apply, doctor migrate-hooks)는 updateConfig 로만 한다. config.json.lock 을 쥔 채 설정을 다시 읽고 저장한 뒤
// 잠금을 푼다(규칙은 docs/adr/029-board-write-lock.md). 링크를 따라간 실제 파일에 원래 권한으로 쓴다. 파일에는 기본값을 바꿀 키만 둔다.
// orch init --apply 는 확인 파일에서 사용자가 고른 재정의 값과 worker.common 만 쓴다.
// readConfigFile 은 검사 없이 읽는다(파일 없음, 깨진 JSON 과 값을 구분해 돌려준다). orch doctor 가 쓴다.
//
// REMOVED_CONFIG_KEYS 는 orch 5.2.0 에서 지운 키다. 실행 전에 거부하고 핸들러로 옮기는 명령(orch doctor migrate-hooks --apply)을 알린다.
//   worker 와 머지 큐가 끝난 뒤 옮긴다. 짝이던 명령줄 옵션 --before, --verify-merged, --after-merged, --complete-cmd 도 받지 않는다.
//   queue.verify_merged_when 과 finish.task_pattern 은 계속 쓴다.
// 읽지 않는 옛 키 queue.hold_check 가 남으면 orch doctor 가 삭제 명령을 알린다(HOLD-CHECK-RETIRED). 그 검사도 일반 CI 실패 알림을 따른다.

import { writeFileAtomic } from "../../../../modules/kit/atomic-write.ts"
import { isObject } from "../core/json.ts"
import { SECTIONS } from "../core/config.ts"
import { ConfigError, RemovedConfigError, REMOVED_CONFIG_KEYS, REMOVED_SECTIONS } from "../core/config.ts"
import type { Config } from "../core/config.ts"
import { chmodSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { orchWord } from "./commands.ts"
import { livePath, liveSetting } from "./folder-paths.ts"
import { mainCheckout } from "./git.ts"
import { ensure, pathOf } from "./paths.ts"
import { shQuote } from "./py.ts"
import { withFileLock, type LockOptions } from "../../../../modules/file-lock.ts"
import { makeFolder, rethrowUnavailable } from "./folder-place.ts"

const missing = (error: unknown): boolean => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")

// 설정 파일의 글. 파일도 링크도 없으면 null 이다. 가리키는 파일이 없는 링크와 다른 읽기 실패는 던진다.
// 없는 것으로 보면 기본값으로 바뀌어 클라우드가 꺼지거나 다른 보드를 쓴다.
// 읽기와 링크 확인은 같은 자리에서 한다. 없으면 지금 자리를 다시 정하고, 자리가 달라졌거나 그사이 파일이 생겼으면 둘 다 다시 한다
function configText(file: string): string | null {
  for (let at = file; ;) {
    try {
      return readFileSync(at, "utf8")
    } catch (error) {
      if (!missing(error)) throw error
      if (linked(at)) throw error
      const live = livePath(file)
      // 추적하는 설정은 옮기는 동안 없어졌다가 같은 자리로 돌아온다. livePath 가 이동을 기다렸을 수 있어 자리가 같아도 다시 본다
      if (live === at && !linked(at)) return null
      at = live
    }
  }
}

function linked(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch (error) {
    return !missing(error)
  }
}

// opts.file 이 없으면 <orch 루트>/config.json 이다. 상대경로 file 은 작업 디렉터리 기준이다.

export function loadConfig(repo: string, opts: { file?: string } = {}): Config {
  const file = opts.file ? resolve(opts.file) : pathOf("config", repo)
  let parsed: unknown
  try {
    const text = configText(file)
    if (text === null) return {}
    parsed = JSON.parse(text)
  } catch (e) {
    rethrowUnavailable(e)
    throw new ConfigError(`설정 파일을 읽지 못했다: ${file}: ${(e as Error).message}`)
  }
  return validateConfig(repo, file, parsed)
}

// Bash 훅은 작업 폴더 이동을 기다려 읽은 내용을 그대로 검사한다.
export function validateConfig(repo: string, file: string, parsed: unknown): Config {
  if (!isObject(parsed)) throw new ConfigError(`${file} 의 최상위는 객체여야 한다`)
  const gone = REMOVED_SECTIONS.filter(({ section }) => Object.hasOwn(parsed, section))
  if (gone.length > 0)
    throw new RemovedConfigError(
      `${file} 에 지운 절이 있다: ${gone.map(({ section }) => section).join(", ")}. ${gone.map(({ section }) => `${orchWord()} config unset ${section} --repo ${shQuote(repo)}`).join(", ")} 로 지운다`,
    )
  const unknown = Object.keys(parsed)
    .filter((key) => !(SECTIONS as readonly string[]).includes(key))
    .sort()
  if (unknown.length > 0) throw new ConfigError(`${file} 에 모르는 절이 있다: ${unknown.join(", ")}. ${SECTIONS.join(", ")} 중 하나다`)
  for (const [name, value] of Object.entries(parsed)) {
    if (!isObject(value)) throw new ConfigError(`${file} 의 "${name}" 절은 객체여야 한다`)
  }
  const removed = REMOVED_CONFIG_KEYS.filter(({ section, key }) => Object.hasOwn((parsed[section] ?? {}) as object, key))
  if (removed.length > 0) {
    const names = removed.map(({ section, key }) => `${section}.${key}`).join(", ")
    throw new RemovedConfigError(`orch 5.2.0 에서 삭제한 설정: ${names}. ${orchWord()} doctor migrate-hooks --repo ${shQuote(repo)} --apply 로 핸들러에 옮긴다`)
  }
  return withLivePaths(repo, parsed) as Config
}

// 작업 폴더를 가리킬 수 있는 키. 폴더를 옮긴 뒤에도 설정의 글자는 옛 이름일 수 있어 읽을 때 지금 자리로 바꾼다
const FOLDER_KEYS = [
  ["finish", "board"],
  ["finish", "specs_dir"],
  ["cleanup", "board"],
  ["cleanup", "orch_dir"],
  ["cleanup", "previews"],
] as const

function withLivePaths(repo: string, config: Record<string, unknown>): Record<string, unknown> {
  for (const [section, key] of FOLDER_KEYS) {
    const values = config[section] as Record<string, unknown> | undefined
    const value = values?.[key]
    if (typeof value !== "string" || !value) continue
    // 다른 저장소의 폴더를 정하지 못해도 이 저장소의 설정은 읽는다. 그 경로를 여는 쪽이 멈춘다
    values![key] = liveSetting(mainCheckout(repo), value)
  }
  return config
}

// 검사 없이 읽는다. 파일도 링크도 없으면 exists false, JSON 이 깨졌거나 읽지 못했으면 error 에 이유, 아니면 value 다.
// loadConfig 는 검사하며 읽어 던지지만, 설정 문제를 모두 알리는 곳(orch doctor)은 검사표(core/config-schema.ts)로 따로 본다.
export function readConfigFile(repo: string, file = pathOf("config", repo)): { file: string; exists: boolean; value?: unknown; error?: string } {
  try {
    const text = configText(file)
    return text === null ? { file, exists: false } : { file, exists: true, value: JSON.parse(text) }
  } catch (e) {
    rethrowUnavailable(e)
    return { file, exists: true, error: (e as Error).message }
  }
}

// change 는 잠금 안에서 다시 읽은 값만 받는다. undefined 반환은 쓰지 않는다는 뜻이다.
// 검사표를 import 하지 않아 기존 설정 읽기는 npm 의존 없이 계속 돈다.
export function updateConfig(repo: string, change: (value: unknown, exists: boolean) => unknown, opts: LockOptions & { file?: string } = {}): void {
  const file = opts.file ?? pathOf("config", repo)
  makeFolder(dirname(file))
  withFileLock(
    file,
    (lock) => {
      const read = readConfigFile(repo, file)
      if (read.error) throw new ConfigError(`설정 파일을 읽지 못했다: ${file}: ${read.error}`)
      const next = change(read.exists ? read.value : {}, read.exists)
      if (next === undefined) return
      if (opts.file === undefined) ensure("config", repo)
      // 링크에 그대로 쓰면 링크가 일반 파일로 바뀐다. 권한은 umask 가 지운 비트까지 되돌린다
      const target = read.exists ? realpathSync(file) : file
      const mode = read.exists ? statSync(target).mode & 0o7777 : undefined
      writeFileAtomic(target, `${JSON.stringify(next, null, 2)}\n`, {
        mode,
        beforeRename: (temporary) => {
          if (mode !== undefined) chmodSync(temporary, mode)
          if (!lock.held()) throw new ConfigError(`설정 파일 잠금을 잃었다: ${file}. 다시 실행한다`)
        },
      })
    },
    opts,
  )
}

export { ConfigError, RemovedConfigError, CLEANUP_KEYS, HOOK_EVENT_NAMES, QUEUE_LOOP_KEYS, QUEUE_GATE_KEYS, REMOVED_CONFIG_KEYS, REMOVED_SECTIONS } from "../core/config.ts"
export type { Section, Config } from "../core/config.ts"
