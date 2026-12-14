// 저장소가 검사에서 뺄 외부 사본을 적는 .claude/korean-check-exclude.txt 를 읽고 맞춰 본다.
// 형식은 references/markdown-readability.md 의 「표기」 가 소유한다. 이 목록을 쓰는 곳은 저장소 전체 테스트와 check-diff.ts --staged 뿐이다.
//
//     readExclusions(root)        저장소 루트의 목록을 읽는다. 없으면 빈 배열이다. 잘못된 항목이 있으면 ExclusionError 를 던진다
//     isExcluded(name, entries)   저장소 기준 경로(name)가 목록에 걸리는가. 파일 항목은 같은 경로, / 로 끝나는 항목은 그 아래 경로다

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const EXCLUDE_FILE = join('.claude', 'korean-check-exclude.txt')

export class ExclusionError extends Error {}

export function readExclusions(root: string): string[] {
  const config = join(root, EXCLUDE_FILE)
  if (!existsSync(config)) return []
  const entries: string[] = []
  readFileSync(config, 'utf8')
    .split('\n')
    .forEach((line, i) => {
      const entry = line.trim()
      if (!entry || entry.startsWith('#')) return
      // 절대 경로, 상위 경로, 와일드카드는 받지 않는다. 받으면 저장소 밖이나 뜻하지 않은 문서까지 검사에서 빠진다
      const parts = entry.replace(/\/+$/, '').split('/')
      if (parts.some((part) => ['', '.', '..'].includes(part)) || /[*?[\]\\]/.test(entry)) throw new ExclusionError(`${config}:${i + 1}: 저장소 기준 파일이나 디렉터리 경로를 쓴다: ${entry}`)
      entries.push(entry)
    })
  return entries
}

export function isExcluded(name: string, entries: readonly string[]): boolean {
  return entries.some((entry) => (entry.endsWith('/') ? name.startsWith(entry) : name === entry))
}
