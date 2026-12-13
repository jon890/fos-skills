import type { Config } from './config.ts'
import { readKeys } from './config-zone.ts'

// plan/scripts/adr-docs.ts 의 AREA_NAME 과 같은 ADR 접두사에 숫자로 시작하는 기존 파일도 받는다
const ADR_FILE = /^(ADR-[A-Za-z]*)?(\d+)-[^/\r\n]+\.md$/

export function adrFileNumber(path: string): { prefix: string; digits: string } | null {
  const match = ADR_FILE.exec(path.slice(path.lastIndexOf('/') + 1))
  return match ? { prefix: match[1] ?? '', digits: match[2] } : null
}

// plan/scripts/adr-docs.ts 의 DATE_NAME 과 같다. 여덟 자리만 날짜 꼴이다. ADR-07 과 ADR-B30 은 번호 꼴이다.
const ADR_DATE_FILE = /^ADR-(\d{8})-(.+)\.md$/

export function adrDateName(path: string): { digits: string; slug: string } | null {
  const match = ADR_DATE_FILE.exec(path.slice(path.lastIndexOf('/') + 1))
  return match ? { digits: match[1], slug: match[2] } : null
}

// orch 설정의 adr.dirs. 모듈 이름에서 저장소 루트 기준 폴더(끝 슬래시를 뗀다)로 간다. 꼴은 키 정의 표(config-keys.ts 의 ADR)가 판정하고, 틀리면 ConfigError 다
export function adrDirs(config: Config): Record<string, string> {
  return readKeys(config, 'adr', ['dirs']).dirs ?? {}
}
