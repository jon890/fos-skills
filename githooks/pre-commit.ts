// 인덱스에서 변경 조각과 TypeScript 파일을 읽어 커밋될 내용을 검사한다.
// 지정한 Oxlint 버전이 PATH 에 없으면 설치 안내를 내고 TypeScript 검사를 건너뛴다.
//
// 종료 코드: 0 커밋한다, 1 검사에 걸리거나 스테이징된 내용을 읽지 못해 막는다
// 설치: node githooks/install.ts

import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkFragment } from '../scripts/release/skill_changes.ts'

const CHANGE_FRAGMENT = /(?:^|\/)[^/]+\/changes\/[^/]+\.md$/
const OXLINT_VERSION = '1.97.0'
const OXLINT_CONFIG = fileURLToPath(new URL('../.oxlintrc.json', import.meta.url))

function checkFragments(fragments: string[]): number {
  const problems: string[] = []
  for (const path of fragments) {
    const blob = spawnSync('git', ['show', `:${path}`], { encoding: 'utf8' })
    if (blob.error || blob.status !== 0) {
      problems.push(`${path}: 스테이징된 내용을 읽지 못했다${blob.stderr?.trim() ? ` (${blob.stderr.trim()})` : ''}`)
      continue
    }
    problems.push(...checkFragment(basename(path), blob.stdout).map((problem) => `${path}: ${problem}`))
  }

  if (problems.length === 0) return 0
  process.stderr.write(`${problems.join('\n')}\n`)
  process.stderr.write('변경 조각 형식이 맞지 않아 커밋하지 않았다. 조각을 고쳐 스테이징한 뒤 다시 커밋한다.\n')
  return 1
}

function lintStaged(files: string[]): number {
  if (files.length === 0) return 0
  const version = spawnSync('oxlint', ['--version'], { encoding: 'utf8' })
  if ((version.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
      || (version.status === 0 && version.stdout.trim() !== `Version: ${OXLINT_VERSION}`)) {
    process.stderr.write(`pre-commit: Oxlint ${OXLINT_VERSION}을 설치하면 커밋할 TypeScript 파일을 검사한다. npm install -g oxlint@${OXLINT_VERSION}\n`)
    return 0
  }
  if (version.error || version.status !== 0) {
    process.stderr.write(`pre-commit: Oxlint를 실행하지 못했다. ${version.error?.message ?? version.stderr.trim()}\n`)
    return 1
  }

  const snapshot = mkdtempSync(join(tmpdir(), 'pre-commit-oxlint-'))
  try {
    for (const file of files) {
      const blob = spawnSync('git', ['show', `:${file}`], { maxBuffer: 64 * 1024 * 1024 })
      if (blob.error || blob.status !== 0) {
        process.stderr.write(`pre-commit: ${file}의 스테이징된 내용을 읽지 못했다. ${blob.error?.message ?? blob.stderr.toString().trim()}\n`)
        return 1
      }
      const copy = join(snapshot, file)
      mkdirSync(dirname(copy), { recursive: true })
      writeFileSync(copy, blob.stdout)
    }
    const lint = spawnSync('oxlint', ['--config', OXLINT_CONFIG, '--deny-warnings', '--', ...files], { cwd: snapshot, stdio: 'inherit' })
    if (lint.error) process.stderr.write(`pre-commit: Oxlint를 실행하지 못했다. ${lint.error.message}\n`)
    return lint.status === 0 ? 0 : 1
  } finally {
    rmSync(snapshot, { recursive: true, force: true })
  }
}

export function main(): number {
  // --no-renames 와 -z 를 함께 써서 변경마다 메타데이터와 경로를 하나씩 받는다.
  const staged = spawnSync('git', ['diff', '--cached', '--raw', '--no-renames', '--diff-filter=AMT', '-z'], { encoding: 'utf8' })
  if (staged.error || staged.status !== 0) {
    process.stderr.write(`pre-commit: 스테이징된 파일을 읽지 못했다. ${staged.stderr?.trim() ?? staged.error?.message ?? ''}\n`)
    return 1
  }

  const entries = staged.stdout.split('\0')
  const fragments: string[] = []
  const sources: string[] = []
  for (let i = 0; i + 1 < entries.length; i += 2) {
    const [metadata, file] = [entries[i], entries[i + 1]]
    if (CHANGE_FRAGMENT.test(file)) fragments.push(file)
    // 심볼릭 링크의 blob 에는 TypeScript 대신 링크 대상 경로가 들어 있다.
    if (file.endsWith('.ts') && /^:\d{6} 100(?:644|755) /.test(metadata)) sources.push(file)
  }
  return checkFragments(fragments) || lintStaged(sources)
}
