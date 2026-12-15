// 사실 전체를 대소문자와 공백까지 같은 문자열로 찾는다. 추적 중인 저장소 Markdown,
// Claude 설치 기록이 가리키는 캐시 번들과 Codex 캐시의 skills 와 export-only-skills 아래 Markdown 을 본다.
// 저장소, Claude, Codex 각각 1초까지 검색한다. 실패한 위치를 건너뛰고 문서 경로만 돌려준다.

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { git } from '../lib/git.ts'

const SEARCH_TIMEOUT_MS = 1000
const SKILL_DOCS = [':(glob)**/skills/**/*.md', ':(glob)**/export-only-skills/**/*.md']

function claudeBundles(config: string): string[] {
  try {
    const plugins = JSON.parse(readFileSync(join(config, 'plugins', 'installed_plugins.json'), 'utf8')).plugins ?? {}
    const cache = join(config, 'plugins', 'cache')
    const sharedCache = join(homedir(), '.claude', 'plugins', 'cache')
    const paths = Object.values(plugins).flatMap((rows) => (Array.isArray(rows) ? rows : []))
    return [
      ...new Set(
        paths.flatMap((row) => {
          if (typeof row?.installPath !== 'string' || !isAbsolute(row.installPath)) return []
          const bundle = resolve(row.installPath)
          return [cache, sharedCache].some((root) => bundle.startsWith(root + sep)) ? [bundle] : []
        }),
      ),
    ]
  } catch {
    return []
  }
}

export function matchingDocuments(repo: string, fact: string): string[] {
  const claude = resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'))
  const codex = resolve(process.env.CODEX_HOME || join(homedir(), '.codex'), 'plugins', 'cache')
  const search = (dir: string, patterns: string[], timeoutMs: number, extra: string[] = []) => {
    const found = git(dir, ['grep', ...extra, '-z', '-l', '-F', '-e', fact, '--', ...patterns], { timeoutMs, killSignal: 'SIGKILL' })
    return found.code === 0
      ? found.stdout
          .split('\0')
          .filter(Boolean)
          .map((file) => resolve(dir, file))
      : []
  }
  const paths = search(repo, [':(top,glob)**/*.md'], SEARCH_TIMEOUT_MS)
  const claudeUntil = performance.now() + SEARCH_TIMEOUT_MS
  for (const bundle of claudeBundles(claude)) {
    const left = Math.floor(claudeUntil - performance.now())
    if (left <= 0) break
    paths.push(...search(bundle, SKILL_DOCS, left, ['--no-index']))
  }
  paths.push(...search(codex, SKILL_DOCS, SEARCH_TIMEOUT_MS, ['--no-index']))
  return paths
}
