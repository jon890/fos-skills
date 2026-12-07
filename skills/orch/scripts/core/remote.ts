// remote 절(config.json)의 값 판정. heavy-slot.ts, 설정 검사표(config-schema.ts), orch doctor 가 함께 쓴다.
// 스펙 docs/features/machine-load/spec.md REQ11, REQ12, REQ14, REQ16, REQ18. 설계 design.md "원격 실행(PR4)".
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
//   jdk, browsers 는 docs/features/instance-distribution/spec.md REQ9, REQ10 이 더했다.
//
// 절이 없거나 빈 객체면 null(원격 실행 꺼짐)이다. 키가 하나라도 있으면 host 와 commands 가 있어야 한다.
// core 경계: core 안의 상대 모듈만 import 한다.

import { ConfigError } from './config.ts'

export type RemoteWhen = 'always' | 'busy'
export type Remote = { host: string; commands: RegExp[]; when: RemoteWhen; slots: number; node?: string; secrets: string[]; jdk?: string; browsers: string[] }

export const REMOTE_SLOTS_DEFAULT = 2
export const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/
const NODE_RE = /^\d+(\.\d+){0,2}$/
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const JDK_RE = /^[1-9]\d*$/
const BROWSER_RE = /^[a-z][a-z0-9-]*$/

// remote 절을 판정한다. 틀리면 ConfigError, 정규식이 틀리면 badRegex 가 만든 오류다
export function remoteSettings(body: Record<string, unknown>, badRegex: (message: string) => Error = (message) => new ConfigError(message)): Remote | null {
  if (Object.keys(body).length === 0) return null
  const { host, commands, when, slots, node, secrets, jdk, browsers } = body
  if (typeof host !== 'string' || !ALIAS_RE.test(host)) {
    throw new ConfigError('설정 파일의 remote.host 는 ssh 별칭 하나여야 한다(영문이나 숫자로 시작하고 영문, 숫자, 밑줄, 점, 하이픈만 쓴다)')
  }
  if (!Array.isArray(commands) || commands.length === 0 || !commands.every((item) => typeof item === 'string' && item !== '')) {
    throw new ConfigError('설정 파일의 remote.commands 는 비지 않은 정규식 문자열의 비지 않은 목록이어야 한다')
  }
  const compiled = commands.map((source: string) => {
    try {
      return new RegExp(source)
    } catch (e) {
      throw badRegex(`remote.commands 의 정규식이 틀렸다: ${source}: ${(e as Error).message}`)
    }
  })
  if (when !== undefined && when !== 'always' && when !== 'busy') throw new ConfigError('설정 파일의 remote.when 은 always 나 busy 여야 한다')
  if (slots !== undefined && (typeof slots !== 'number' || !Number.isSafeInteger(slots) || slots < 1)) {
    throw new ConfigError('설정 파일의 remote.slots 는 양의 안전한 정수여야 한다')
  }
  if (node !== undefined && (typeof node !== 'string' || !NODE_RE.test(node))) {
    throw new ConfigError('설정 파일의 remote.node 는 22 나 22.12 같은 node 버전 문자열이어야 한다')
  }
  if (secrets !== undefined && (!Array.isArray(secrets) || !secrets.every((item) => typeof item === 'string' && ENV_NAME_RE.test(item)))) {
    throw new ConfigError('설정 파일의 remote.secrets 는 환경 변수 이름 문자열의 목록이어야 한다')
  }
  if (jdk !== undefined && (typeof jdk !== 'string' || !JDK_RE.test(jdk))) {
    throw new ConfigError('설정 파일의 remote.jdk 는 21 같은 JDK 주 버전 문자열이어야 한다')
  }
  if (browsers !== undefined && (!Array.isArray(browsers) || !browsers.every((item) => typeof item === 'string' && BROWSER_RE.test(item)))) {
    throw new ConfigError('설정 파일의 remote.browsers 는 chromium 같은 Playwright 브라우저 이름 문자열의 목록이어야 한다')
  }
  return {
    host,
    commands: compiled,
    when: (when as RemoteWhen | undefined) ?? 'always',
    slots: (slots as number | undefined) ?? REMOTE_SLOTS_DEFAULT,
    ...(node !== undefined ? { node: node as string } : {}),
    secrets: (secrets as string[] | undefined) ?? [],
    ...(jdk !== undefined ? { jdk: jdk as string } : {}),
    browsers: [...new Set((browsers as string[] | undefined) ?? [])],
  }
}

// 명령 조각(heavy-slot 의 분류와 같은 나누기)이 원격 대상인지. 이유는 기록과 출력에 쓴다
export type Target = { remote: true } | { remote: false; why: 'off' | 'not-target' | 'local-only' }

export function remoteTarget(pieces: string[], remote: Remote | null, localOnly: RegExp[]): Target {
  if (!remote) return { remote: false, why: 'off' }
  const any = (patterns: RegExp[]) => pieces.some((piece) => patterns.some((pattern) => pattern.test(piece)))
  if (!any(remote.commands)) return { remote: false, why: 'not-target' }
  if (any(localOnly)) return { remote: false, why: 'local-only' }
  return { remote: true }
}

