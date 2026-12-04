#!/usr/bin/env node
// 본문 파일을 korean-check 의 검사기로 검사한다.
//
// 판정 기준과 검사기는 korean-check 스킬이 소유한다. 여기서는 그것을 찾아 부른다.
// 절대경로를 박지 않는 이유는 저장소마다 스킬 배치가 달라서다.
// 이 저장소는 export-only-skills/ 아래, 설치본은 스킬 폴더 아래라 어느 쪽이든
// korean-check 가 형제 디렉터리에 온다.
//
// 사용법:
//   node style-check.ts <파일.md> [<파일.md>...]
//   node style-check.ts --mode task|comment <파일.md> [<파일.md>...]
//   node style-check.ts --text "<제목>"
//
// 종료 코드는 korean-check 의 check.ts 와 같다.
//   0  통과
//   1  위반 발견
//   2  검사기를 찾지 못했거나 돌지 못함
//
// --where 를 그대로 넘기면 찾은 korean-check 의 경로를 낸다.
// 검토 단계가 그 스킬의 references/ 를 열어야 하므로, 경로를 여기서 받아 간다.
//
// 찾는 순서는 KOREAN_CHECK 환경 변수, 이 스킬의 형제 디렉터리, 개인 스킬 디렉터리(~/.claude/skills/korean-check)다.
// korean-check 의 check.ts 를 node 로 부른다. 실행 권한은 필요 없다.

import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { constants as osConstants, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { reportTaskLinks } from './dooray-preview/task-links.ts'
import { isMain, write } from './io.ts'
import { pyReadText } from './kit/py.ts'

const isFile = (path: string) => {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

const MISSING_CHECK =
  'korean-check 를 찾지 못해 표기 검사를 돌리지 못했다.\n' +
  '찾은 곳은 셋이다. KOREAN_CHECK, 이 스킬의 형제 디렉터리, 개인 스킬 디렉터리다.\n' +
  'korean-check 를 함께 받거나 KOREAN_CHECK 로 경로를 준다.\n'

const PREVIEW_BLOCKED = '표기 검사를 돌리지 못해 미리보기를 만들지 않는다.\n'
const PREVIEW_REJECTED = '표기 검사에 걸려 미리보기를 만들지 않는다.\n'

// 스킬 디렉터리가 심링크라 논리 경로로는 저장소 밖으로 나가므로 실체 경로를 잡는다.
// 순서는 KOREAN_CHECK, 이 스킬의 형제 디렉터리, 개인 스킬 디렉터리다. 없으면 빈 문자열이다.
function findKoreanCheck(): string {
  const skillDir = realpathSync(join(import.meta.dirname, '..'))
  const sibling = join(dirname(skillDir), 'korean-check')
  for (const cand of [`${process.env.KOREAN_CHECK ?? ''}/scripts/check.ts`, join(sibling, 'scripts/check.ts'), `${process.env.HOME ?? ''}/.claude/skills/korean-check/scripts/check.ts`]) {
    if (cand === '/scripts/check.ts' || !isFile(cand)) continue
    return cand
  }
  return ''
}

export type PreviewStyleMode = 'task' | 'comment' | 'messenger' | 'github'
export type PreviewStyleGate = { code: number; warnings: string[] }

// 미리보기 생성기가 HTML 을 만들기 전에 이 명령과 같은 검사를 본문에 돌린다.
// task 와 comment 는 업무 링크 검사도 한다. messenger 와 github 는 본문 표기만 본다.
// 우회 옵션은 없다. 통과 안내는 내지 않는다. 생성기가 내는 성공 출력과 섞이지 않게 한다.
// 종료 코드 0 은 통과, 1 은 위반이고 걸린 줄은 stderr, 2 는 검사기가 돌지 못함이다.
export function gatePreviewBody(body: string, mode: PreviewStyleMode): PreviewStyleGate {
  const dir = mkdtempSync(join(tmpdir(), 'content-preview-style-'))
  const file = join(dir, 'body.md')
  const warnings: string[] = []
  const emit = (text: string) => {
    const relabeled = text.split(file).join('(본문)')
    if (!relabeled) return
    write(2, relabeled.endsWith('\n') ? relabeled : `${relabeled}\n`)
  }
  try {
    writeFileSync(file, body)
    if (mode === 'task' || mode === 'comment') {
      const links = reportTaskLinks([body])
      warnings.push(...links.warnings)
      if (links.failed) return { code: 1, warnings }
    }

    const check = findKoreanCheck()
    if (!check) {
      write(2, MISSING_CHECK)
      write(2, PREVIEW_BLOCKED)
      return { code: 2, warnings }
    }

    const done = spawnSync(process.execPath, [check, file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
    if (done.error) {
      write(2, `${check}: ${done.error.message}\n`)
      write(2, PREVIEW_BLOCKED)
      return { code: 2, warnings }
    }
    if (done.signal) {
      write(2, PREVIEW_BLOCKED)
      return { code: 2, warnings }
    }
    const code = done.status ?? 2
    if (code === 0) return { code: 0, warnings }
    emit(done.stdout ?? '')
    write(2, code === 1 ? PREVIEW_REJECTED : PREVIEW_BLOCKED)
    return { code: code === 1 ? 1 : 2, warnings }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function main(argv: string[]): number {
  if (argv.length === 0) {
    write(2, '검사할 파일이나 --text 가 필요하다\n')
    return 2
  }

  const modeIndex = argv[0]?.startsWith('-') && !argv[0].startsWith('--mode') ? -1
    : argv.findIndex((arg) => arg === '--mode' || arg.startsWith('--mode='))
  if (modeIndex >= 0) {
    const option = argv[modeIndex]
    const mode = option === '--mode' ? argv[modeIndex + 1] : option.slice('--mode='.length)
    argv = [...argv.slice(0, modeIndex), ...argv.slice(modeIndex + (option === '--mode' ? 2 : 1))]
    if ((mode !== 'task' && mode !== 'comment') || !argv.length || argv.some((arg) => arg.startsWith('-') || !arg.endsWith('.md'))) {
      write(2, '--mode task 또는 --mode comment 뒤에 검사할 Markdown 파일을 넣으세요.\n')
      return 2
    }
    let bodies: string[]
    try {
      bodies = argv.map(pyReadText)
    } catch (error) {
      write(2, `검사할 본문 파일을 읽지 못했습니다. ${(error as Error).message}\n`)
      return 2
    }
    if (reportTaskLinks(bodies).failed) return 1
  }

  // 조용히 통과시키지 않는다. 검사기가 돌지 않은 것이 통과로 보이는 상황이 가장 위험하다
  const check = findKoreanCheck()
  if (!check) {
    write(2, MISSING_CHECK)
    return 2
  }

  const done = spawnSync(process.execPath, [check, ...argv], { stdio: 'inherit' })
  if (done.error) {
    write(2, `${check}: ${done.error.message}\n`)
    return 126
  }
  if (done.signal) return 128 + (osConstants.signals[done.signal] ?? 0)
  return done.status ?? 1
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
