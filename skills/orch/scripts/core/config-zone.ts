// 설정 타입 구역. 명령은 readKeys 로 옮긴 절에서 자기가 읽는 키만, 기본값이 채워진 타입 값으로 받는다(docs/features/orch/config-zone/design.md).
//
// 규칙(스펙 DECISION3, DECISION7, DECISION9)
//   - 절이 객체가 아니거나 절에 모르는 키가 있으면 ConfigError 다. 모르는 키는 이름 순 첫 키 하나만 알린다
//   - keys 에 든 키의 값만 표의 값 꼴로 판정한다. 같은 절의 다른 키가 틀려도 멈추지 않는다
//   - 생략한 키와 nullIsAbsent 인 키의 null 은 표의 기본값으로 채운다
//   - 틀린 첫 값에서 ConfigError 를 던진다. 명령은 지금처럼 종료 코드 2 로 바꾼다
// 파일을 읽지 않고 값을 캐시하지 않는다. 다시 읽는 때는 loadConfig 를 부르는 명령이 정한다(스펙 REQ7, DECISION10).
// 표(config-keys.ts)와 이 파일은 zod 와 검사표(config-schema.ts)를 불러오지 않는다(스펙 REQ3).

import { atPath, CONFIG_KEYS, valueAt } from "./config-keys.ts"
import type { Form, KeyDef, SectionKeys } from "./config-keys.ts"
import { ConfigError } from "./config.ts"
import type { Config } from "./config.ts"
import { isObject } from "./json.ts"

export type ZoneSection = keyof typeof CONFIG_KEYS
type Table<S extends ZoneSection> = (typeof CONFIG_KEYS)[S]
export type Filled<S extends ZoneSection, K extends keyof Table<S>> = Table<S>[K] extends KeyDef<any, infer R> ? R : never

// 타입 구역이 던지는 메시지의 한 꼴. path 는 <절>.<키>[.<하위 키>] 다
export function configError(path: string, reason: string, value: unknown): ConfigError {
  return new ConfigError(`설정 파일의 ${path} 는 ${reason}: ${JSON.stringify(value) ?? String(value)}`)
}

function formOf(def: KeyDef<any, any>, reader: string | undefined): Form<unknown> {
  if (reader !== undefined && def.readers && Object.hasOwn(def.readers, reader)) return def.readers[reader]
  return def.form
}

// 표 하나로 절 본문을 읽는다. readKeys 와 테스트가 쓴다
export function readFrom(table: SectionKeys, name: string, config: Config, keys: readonly string[], reader?: string): Record<string, unknown> {
  const body = (config as Record<string, unknown>)[name] ?? {}
  if (!isObject(body)) throw new ConfigError(`설정 파일의 "${name}" 절은 객체여야 한다`)
  const unknown = Object.keys(body)
    .filter((key) => !Object.hasOwn(table, key))
    .sort()
  if (unknown.length > 0) throw configError(`${name}.${unknown[0]}`, "모르는 키다", body[unknown[0]])
  const out: Record<string, unknown> = {}
  for (const key of keys) {
    const def = table[key]
    const raw = body[key]
    if (raw === undefined || (raw === null && def.nullIsAbsent)) {
      out[key] = def.fill(undefined)
      continue
    }
    const result = formOf(def, reader)(raw)
    if (!result.ok) throw configError(atPath(`${name}.${key}`, result.at), result.reason, valueAt(raw, result.at))
    out[key] = def.fill(result.value)
  }
  return out
}

// 옮긴 절에서 keys 의 값을 기본값을 채워 받는다. reader 는 표의 readers 가운데 그 명령의 꼴을 고른다
export function readKeys<S extends ZoneSection, K extends keyof Table<S> & string>(config: Config, section: S, keys: readonly K[], opts: { reader?: string } = {}): { [P in K]: Filled<S, P> } {
  return readFrom(CONFIG_KEYS[section], section, config, keys, opts.reader) as { [P in K]: Filled<S, P> }
}

// 절이 객체인지와 모르는 키만 보고 원본 본문을 돌려준다. 값은 판정하지 않는다.
// 값이 틀려도 설정 오류를 내지 않고 문자열일 때만 쓰는 너그러운 읽기가 쓴다(readKeys(config, 절, []) 와 같은 검사다)
export function rawSection(config: Config, section: ZoneSection): Record<string, unknown> {
  readKeys(config, section, [])
  return (config as Record<string, Record<string, unknown> | undefined>)[section] ?? {}
}
