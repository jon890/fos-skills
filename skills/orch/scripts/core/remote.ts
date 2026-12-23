// remote 절(config.json)을 읽는다. heavy-slot.ts 와 orch doctor 가 쓴다. 값의 꼴은 키 정의 표(config-keys.ts 의 REMOTE)가 소유하고 검사표도 그 표를 쓴다.
// 스펙 docs/features/orch/machine-load/spec.md REQ11, REQ12, REQ14, REQ16, REQ18. 설계 design.md "원격 실행(PR4)".
//
// 키:
//   host      ssh 별칭 하나. 이 별칭이 곧 허용 목록이다. 영문이나 숫자로 시작하고 영문, 숫자, 밑줄, 점, 하이픈만 쓴다.
//             `-` 로 시작하는 값은 ssh 가 옵션으로 읽으므로 받지 않는다
//   commands  원격 대상 명령의 JS 정규식 문자열 목록(비지 않음). 명령 조각 하나라도 맞으면 대상이다
//   when      always(기본, 맥이 한가해도 원격) 나 busy(맥 상태가 닫힘일 때만 원격)
//   slots     그 호스트의 동시 실행 상한. 양의 정수, 기본 2
//   node      원격에 필요한 node 버전. `22` 나 `22.12` 처럼 앞자리부터 맞춘다. 없으면 버전을 보지 않는다
//   secrets   원격 검사에 필요한 환경 변수 이름 목록. 값은 보내지 않는다. 준비 목록(orch doctor)에만 쓴다
//   jdk       원격에 필요한 JDK 주 버전(`21` 처럼 숫자 하나). 원격 `java -version` 의 주 버전과 같아야 한다. 없으면 보지 않는다
//   browsers  원격에 필요한 Playwright 브라우저 이름 목록(`["chromium"]`). 영문 소문자로 시작하고 영문 소문자, 숫자, 하이픈만 쓴다.
//             의존성 캐시의 playwright-core 가 정한 리비전 폴더가 원격 브라우저 캐시에 있어야 한다. 없으면 보지 않는다
//   deps      원격에서 의존성을 설치할 저장소 루트 기준 폴더 목록(`["web"]`, 루트는 `.`). 비었으면 루트의 package-lock.json 만 설치한다.
//             있으면 목록의 폴더만 설치한다. 설치 방법은 slot/remote-run.ts 머리 주석의 5 가 소유한다
//   jdk, browsers 는 docs/features/orch/instance-distribution/spec.md REQ9, REQ10 이 더했다.
//
// 절이 없거나 빈 객체면 null(원격 실행 꺼짐)이다. 키가 하나라도 있으면 host 와 commands 가 있어야 한다.
// core 경계: core 안의 상대 모듈만 import 한다.

import { isObject } from "./json.ts"
import { ALIAS_RE, REMOTE_SLOTS_DEFAULT } from "./config-keys.ts"
import type { RemoteWhen } from "./config-keys.ts"
import { configError, readKeys } from "./config-zone.ts"
import type { Config } from "./config.ts"

export { ALIAS_RE, REMOTE_SLOTS_DEFAULT }
export type { RemoteWhen }
export type Remote = { host: string; commands: RegExp[]; when: RemoteWhen; slots: number; node?: string; secrets: string[]; jdk?: string; browsers: string[]; deps: string[] }

// remote 절(설정 파일의 remote 값)을 판정한다. 없거나 빈 객체면 null 이고, 틀리면 ConfigError 다.
// host 를 먼저 읽어 빠졌는지 보고 나머지를 읽는다. 지금처럼 host 의 문제를 먼저 알린다
export function remoteSettings(body: unknown): Remote | null {
  if (body === undefined || (isObject(body) && Object.keys(body).length === 0)) return null
  const config = { remote: body } as Config
  const { host } = readKeys(config, "remote", ["host"])
  if (host === undefined) throw configError("remote.host", "remote 절을 두면 commands 와 함께 있어야 한다", body)
  const read = readKeys(config, "remote", ["commands", "when", "slots", "node", "secrets", "jdk", "browsers", "deps"])
  if (read.commands === undefined) throw configError("remote.commands", "remote 절을 두면 host 와 함께 있어야 한다", body)
  return {
    host,
    commands: read.commands,
    when: read.when,
    slots: read.slots,
    ...(read.node !== undefined ? { node: read.node } : {}),
    secrets: read.secrets,
    ...(read.jdk !== undefined ? { jdk: read.jdk } : {}),
    browsers: [...new Set(read.browsers)],
    deps: [...new Set(read.deps)],
  }
}

// 명령 조각(heavy-slot 의 분류와 같은 나누기)이 원격 대상인지. 이유는 기록과 출력에 쓴다
export type Target = { remote: true } | { remote: false; why: "off" | "not-target" | "local-only" | "forced-local" }

// forceLocal 은 부른 쪽이 HEAVY_LOCAL=1 로 이 맥에서 돌라고 한 경우다(claude 가 필요한 플러그인 검사, 이 맥의 실측)
export function remoteTarget(pieces: string[], remote: Remote | null, localOnly: RegExp[], forceLocal = false): Target {
  if (!remote) return { remote: false, why: "off" }
  const any = (patterns: RegExp[]) => pieces.some((piece) => patterns.some((pattern) => pattern.test(piece)))
  if (!any(remote.commands)) return { remote: false, why: "not-target" }
  if (any(localOnly)) return { remote: false, why: "local-only" }
  if (forceLocal) return { remote: false, why: "forced-local" }
  return { remote: true }
}
