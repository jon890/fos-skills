// GitHub 포트로 옮긴 영역(PR1: 머지 전 검사의 읽기, PR2: 머지 큐의 동작과 작업 보고, 스펙 리뷰, 훅)의 파일이 gh 를 직접 부르지 않는지 본다(스펙 REQ1).
// 영역 파일은 lib/github/gh.ts 의 gh, ghJson, ghBin 을 import 하지 않고 gh 실행 파일 이름도 쓰지 않는다.
// 메모리 모델은 테스트 fixture 에 있으며, 운영 코드가 import 하지 않는다.

import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '../../scripts')

// PR1, PR2 영역. 다음 영역 PR 이 이 목록을 넓힌다. 훅은 scripts 기준 경로(../hooks/)로 적는다
const AREA = [
  'lib/pr/merge-readiness.ts', 'lib/github/action-job-log.ts', 'lib/review/review-bot.ts', 'lib/review/review-runs.ts', 'lib/pr/pr-files.ts',
  'queue/gate.ts', 'queue/steps/pr.ts', 'queue/steps/checks.ts', 'queue/steps/migrations.ts', 'queue/steps/gate.ts',
  'queue/steps/review.ts', 'core/checks.ts',
  'queue/steps/merge.ts', 'queue/steps/update.ts', 'queue/steps/setup.ts', 'queue/notify-conflicts.ts',
  'queue/merge-with-finish.ts', 'queue/finish-pr.ts', 'queue/reserve-migration.ts', 'queue/review-request.ts',
  'lib/review/review-request.ts', 'worker/worker-report.ts', 'lib/board/fix-hold.ts', 'spec/review-spec.ts', 'lib/review/review-launch.ts',
  'lib/worker/continue-worker.ts', '../hooks/block-worker-done.ts', '../hooks/block-review-cap-comment.ts',
  // 상주 루프와 정리, 보드 동기화, 진단, 대시보드 제목(PR3)
  'loop/completion-watch.ts', 'loop/steps/auto-merge.ts', 'loop/steps/ci.ts', 'loop/steps/merged.ts', 'loop/steps/prs.ts',
  'loop/steps/queue-turns.ts', 'loop/steps/pr-rows.ts', 'loop/steps/external-prs.ts',
  'cleanup/handoff-cleanup.ts', 'cleanup/steps/prs.ts', 'cleanup/steps/remote-branches.ts',
  'board/board-sync.ts', 'board/board-follow.ts', 'board/board-release.ts', 'doctor/orch-doctor.ts',
  'lib/pr/pr-lookup.ts', 'lib/pr/last-pr.ts', 'lib/coordinator/questions.ts', 'lib/usage/routing-log.ts', 'lib/usage/closed-prs.ts', 'lib/advance/followups.ts', 'lib/usage/dashboard-pr-titles.ts',
  'lib/worker/sessions.ts', 'lib/pr/conflicts.ts', 'lib/coordinator/main-guard.ts', 'lib/board/board.ts', 'lib/board/board-events.ts', 'lib/advance/auto-advance.ts',
  'lib/board/feature-advance.ts', 'lib/board/design-table.ts', 'lib/advance/step-checks.ts', 'lib/review/review.ts', 'lib/records/feedback-loop.ts',
]
const FORBIDDEN = new Set(['gh', 'ghJson', 'ghBin'])

// 소스 하나에서 직접 호출의 흔적을 찾는다. 줄 번호와 까닭을 돌려준다
export function directGhUses(source: string): string[] {
  const found: string[] = []
  const lines = source.split('\n')
  const lineOf = (index: number) => source.slice(0, index).split('\n').length
  for (const match of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g)) {
    if (!/(?:^|\/)gh\.ts$/.test(match[2])) continue
    const names = match[1].split(',').map((name) => name.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]).filter(Boolean)
    for (const name of names) if (FORBIDDEN.has(name)) found.push(`${lineOf(match.index)}: lib/github/gh.ts 의 ${name} 을 import 한다`)
  }
  lines.forEach((line, i) => {
    if (/^\s*\/\//.test(line)) return
    if (/(['"`])gh\1/.test(line)) found.push(`${i + 1}: gh 실행 파일 이름을 쓴다`)
  })
  return found
}

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const file = join(dir, name)
    if (statSync(file).isDirectory()) return name === 'node_modules' ? [] : tsFiles(file)
    return file.endsWith('.ts') && !file.endsWith('.spec.ts') ? [file] : []
  })
}

describe('GitHub 포트 영역의 정적 검사', () => {
  test('영역 파일은 gh, ghJson, ghBin 을 import 하지 않고 gh 실행 파일 이름을 쓰지 않는다', () => {
    const problems = AREA.flatMap((file) => directGhUses(readFileSync(join(SCRIPTS, file), 'utf8')).map((found) => `${file}:${found}`))
    assert.deepEqual(problems, [])
  })

  test('검사는 영역 파일에 넣은 직접 호출(gh import, ghJson 별칭, 실행 파일 이름)을 줄 번호와 함께 잡는다', () => {
    const source = [
      "import { apiTarget, gh } from './gh.ts'",
      "import { ghJson as read } from '../../lib/gh.ts'",
      '// 주석의 \'gh\' 는 보지 않는다',
      "const done = run(['gh', 'pr', 'view'])",
      "import { checkSnapshot } from './gh.ts'",
    ].join('\n')
    assert.deepEqual(directGhUses(source), [
      '1: lib/github/gh.ts 의 gh 을 import 한다',
      '2: lib/github/gh.ts 의 ghJson 을 import 한다',
      '4: gh 실행 파일 이름을 쓴다',
    ])
  })

  test('운영 스크립트와 훅은 테스트의 메모리 모델을 import 하지 않는다', () => {
    const memory = fileURLToPath(new URL('../fixtures/github-memory-model.ts', import.meta.url))
    const importers = [...tsFiles(SCRIPTS), ...tsFiles(join(SCRIPTS, '../hooks'))].filter((file) => [...readFileSync(file, 'utf8').matchAll(/(?:import|export)[^'"]*from\s*['"](\.[^'"]+)['"]/g)]
      .some((match) => resolve(dirname(file), match[1]) === memory))
    assert.deepEqual(importers.map((file) => relative(SCRIPTS, file)), [])
  })
})
