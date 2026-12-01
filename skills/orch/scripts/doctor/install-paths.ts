// doctor 와 worker 가 같은 설치 기록을 읽어 끊긴 경로와 복구 방법을 안내한다.

import { existsSync, statSync } from 'node:fs'
import { installPathAlternatives, readInstallRecords, recordFile } from '../lib/install-record.ts'
import { shQuote } from '../lib/py.ts'

function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

export function checkInstallPaths(configDir: string): { lines: string[]; blocked: boolean } {
  const lines: string[] = []
  let blocked = false
  for (const [name, entries] of Object.entries(readInstallRecords(configDir))) {
    if (!Array.isArray(entries)) continue
    for (const entry of entries as { installPath?: unknown; scope?: unknown; projectPath?: unknown }[]) {
      const target = entry?.installPath
      if (typeof target !== 'string' || !target || existsSync(target)) continue
      const scope = typeof entry.scope === 'string' ? entry.scope : '-'
      lines.push(`PLUGIN-PATH-MISSING ${name} ${scope} ${target}`)
      const [current, shared] = installPathAlternatives(configDir, target)
      if (current && isDirectory(current)) {
        lines.push(`  현재 설정 폴더에 같은 경로가 있다: ${current}`)
      } else if (shared && isDirectory(shared)) {
        lines.push(`  기본 설정 폴더에 같은 경로가 있다: ${shared}`)
      } else {
        blocked = true
        if (scope === 'user' || scope === 'project' || scope === 'local') {
          const claude = `CLAUDE_CONFIG_DIR=${shQuote(configDir)} claude plugin`
          const args = `--scope ${scope} -- ${shQuote(name)}`
          const reinstall = `${claude} uninstall --keep-data ${args} && ${claude} install ${args}`
          if (scope !== 'user' && typeof entry.projectPath === 'string' && entry.projectPath) {
            lines.push(`  다시 설치: (cd -- ${shQuote(entry.projectPath)} && ${reinstall})`)
          } else {
            const location = scope === 'user' ? '' : '해당 프로젝트 폴더에서 '
            lines.push(`  다시 설치: ${location}${reinstall}`)
          }
        }
      }
    }
  }
  if (lines.length > 0) {
    lines.push(
      '  끊긴 경로의 플러그인은 Claude Code 에서 빠질 수 있다',
      `  고치기: ${recordFile(configDir)} 을 백업한 뒤 찾은 경로로 installPath 를 고치거나 해당 범위에서 플러그인을 다시 설치한다`,
      '  반영: /reload-plugins',
    )
  }
  return { lines, blocked }
}
