// 개선 후보를 정해진 칸으로만 적는다. migrate 는 미리보기가 기본이고 --apply 일 때만 원본을 휴지통으로 옮긴다.
// 종료 코드: 0 성공, 1 중복·없는 후보·옮기기 실패, 2 사용법 오류.
import { createHash } from 'node:crypto'
import { constants, copyFileSync, existsSync, realpathSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { expandArgs } from '../lib/args.ts'
import { ensure, pathOf } from '../lib/paths.ts'
import { isOpen, parse, parseLegacy, render, scan, targetOf, TARGETS, validStatus, type Field } from '../lib/records/feedback.ts'
import { collectFeedback, notifyFeedback } from '../lib/records/feedback-loop.ts'
import { oneLine, validSlug } from '../lib/records/study.ts'

const USAGE = [
  '사용법: orch feedback add --slug 이름 --title 제목 --target "core 스킬 | 이 저장소" --skill 스킬 --file 스킬파일 --situation 상황 --problem 문제 --want 바라는기능 --evidence 근거 --significance 유의미한이유 --nontrivial 단순함정이아닌이유 --structural 구조로막는방법 [--repo DIR]',
  '        orch feedback list [--open] [--repo DIR]',
  '        orch feedback set --slug 이름 --status "후보 | 채택 #PR | 기각(이유) | 보류(이유)" [--target "core 스킬 | 이 저장소"] [--repo DIR]',
  '        orch feedback migrate [--apply] [--trash DIR] [--repo DIR]',
  '        orch feedback collect',
  '          각 후보 줄의 마지막 두 칸은 slug 와 후보 파일의 절대경로다.',
  '        orch feedback notify [--trash DIR]',
  '후보 파일은 add 와 set 으로만 기록하고 고친다. 파일에 직접 글을 덧붙이지 않는다.',
  '--slug 는 영문 소문자, 숫자, 하이픈으로 짓는다. 다른 저장소에서도 생기면 --target 은 "core 스킬", 이 저장소에 한정되면 "이 저장소" 다.',
  '실제 시간이나 실패가 줄고, 단순 함정이 아니며, 스크립트·검사기·구조로 막을 수 있을 때만 후보로 올린다. 세 이유를 각각 적는다.',
  '후보는 주 checkout 의 orch 루트 아래 feedback/ 에 쌓인다. 1 은 중복 또는 처리 실패, 2 는 빠진 인자나 사용법 오류다.',
].join('\n')
const OPTIONS = {
  ...Object.fromEntries(
    ['slug', 'title', 'target', 'skill', 'file', 'situation', 'problem', 'want', 'evidence', 'significance', 'nontrivial', 'structural', 'status', 'repo', 'trash'].map((key) => [
      key,
      { type: 'string' as const },
    ]),
  ),
  open: { type: 'boolean' as const },
  apply: { type: 'boolean' as const },
  help: { type: 'boolean' as const, short: 'h' },
}
class Usage extends Error {}
class Refused extends Error {}

function migratedSlug(file: string, index: number): string {
  const name =
    basename(file, '.md')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 45)
      .replace(/-$/, '') || 'memo'
  const hash = createHash('sha256').update(basename(file)).digest('hex').slice(0, 8)
  return `migrated-${name}-${hash}-${index + 1}`
}

export function main(argv: string[]): number {
  try {
    let parsed
    try {
      parsed = parseArgs({
        args: expandArgs(argv, OPTIONS, ['title', 'skill', 'file', 'situation', 'problem', 'want', 'evidence', 'significance', 'nontrivial', 'structural', 'status']),
        options: OPTIONS,
        allowPositionals: true,
      })
    } catch (error) {
      throw new Usage((error as Error).message)
    }
    const { values, positionals } = parsed
    if (values.help) {
      process.stdout.write(`${USAGE}\n`)
      return 0
    }
    const [command, ...rest] = positionals
    if (!['add', 'list', 'set', 'migrate', 'collect', 'notify'].includes(command) || rest.length) throw new Usage('add, list, set, migrate, collect, notify 가운데 하나를 준다')
    const allowed: Record<string, string[]> = {
      add: ['slug', 'title', 'target', 'skill', 'file', 'situation', 'problem', 'want', 'evidence', 'significance', 'nontrivial', 'structural'],
      list: ['open'],
      set: ['slug', 'status', 'target'],
      migrate: ['apply', 'trash'],
      collect: ['trash'],
      notify: ['trash'],
    }
    for (const key of Object.keys(values)) if (!['repo', ...allowed[command]].includes(key)) throw new Usage(`${command} 에 --${key} 를 쓸 수 없다`)
    const need = (key: string): string => {
      const value = values[key]
      if (typeof value !== 'string' || !value.trim()) throw new Usage(`--${key} 를 준다`)
      return oneLine(value)
    }
    if (command === 'collect' || command === 'notify') {
      if (values.repo) throw new Usage(`${command} 에 --repo 를 쓸 수 없다`)
      const trash = resolve(typeof values.trash === 'string' ? values.trash : join(homedir(), '.Trash', 'orch-feedback'))
      const collected = collectFeedback(undefined, trash)
      if (command === 'collect') {
        for (const group of ['판정할 core 후보', '저장소 몫', '보낼 알림', '버전 대기', 'PR 머지 대기', '닫힌 PR', '조회 실패', '보류', '받은 알림']) {
          const rows = collected.rows.filter((row) => row.group === group)
          if (!rows.length) continue
          process.stdout.write(`[${group}]\n`)
          for (const row of rows)
            process.stdout.write(
              `${row.repo.name}\t${targetOf(row.candidate)}\t${row.candidate.values.상태}\t${row.candidate.title}${row.version ? `\t${row.version}` : ''}${row.detail ? `\t${row.detail}` : ''}\t${row.candidate.slug}\t${resolve(row.candidate.file)}\n`,
            )
        }
        for (const error of collected.errors) process.stdout.write(`READ-FAIL ${error}\n`)
      } else {
        for (const line of notifyFeedback(collected, trash)) process.stdout.write(`${line}\n`)
        for (const error of collected.errors) process.stdout.write(`READ-FAIL ${error}\n`)
      }
      return 0
    }
    const repo = typeof values.repo === 'string' ? values.repo : process.cwd()
    const dir = pathOf('feedback', repo)
    const found = scan(dir)
    if (command === 'list') {
      for (const candidate of found.candidates) {
        if (!values.open || isOpen(candidate)) process.stdout.write(`${candidate.slug}\t${candidate.values.상태}\t${candidate.title}\n`)
      }
      for (const file of found.legacy) process.stderr.write(`옛 메모는 feedback migrate 로 미리 본다: ${file}\n`)
    } else if (command === 'add' || command === 'set') {
      const slug = need('slug')
      if (!validSlug(slug)) throw new Usage('--slug 는 영문 소문자, 숫자, 하이픈으로 80자 안이다')
      const file = join(dir, `${slug}.md`)
      if (command === 'add') {
        const title = need('title')
        const target = need('target')
        if (!TARGETS.includes(target as (typeof TARGETS)[number])) throw new Usage('--target 은 "core 스킬" 또는 "이 저장소" 다')
        const fields: Record<Field, string> = {
          스킬: `${need('skill')} (${need('file')})`,
          대상: target,
          상황: need('situation'),
          문제: need('problem'),
          '바라는 기능': need('want'),
          근거: need('evidence'),
          판단: `유의미한가: ${need('significance')} / 단순 함정이 아닌가: ${need('nontrivial')} / 구조로 막을 수 있는가: ${need('structural')}`,
          상태: '후보',
        }
        if (existsSync(file)) throw new Refused(`파일이 이미 있다: ${file}`)
        ensure('feedback', repo)
        writeFileSync(file, render(title, fields), { flag: 'wx' })
        process.stdout.write(`ADDED ${slug} ${file}\n`)
      } else {
        const status = need('status')
        if (!validStatus(status) || status.startsWith('반영됨 ')) throw new Usage('--status 는 후보, 채택 #PR, 기각(이유), 보류(이유) 가운데 하나다')
        const target = values.target === undefined ? undefined : need('target')
        if (target !== undefined && !TARGETS.includes(target as (typeof TARGETS)[number])) throw new Usage('--target 은 "core 스킬" 또는 "이 저장소" 다')
        const candidate = found.candidates.find((c) => c.slug === slug)
        if (!candidate) throw new Refused(`${slug} 후보가 없다. feedback list 로 이름을 본다`)
        const temp = `${file}.tmp-${process.pid}`
        writeFileSync(temp, render(candidate.title, { ...candidate.values, ...(target === undefined ? {} : { 대상: target }), 상태: status }))
        renameSync(temp, file)
        process.stdout.write(`SET ${slug} ${status}\n`)
      }
    } else {
      const trash = resolve(typeof values.trash === 'string' ? values.trash : join(homedir(), '.Trash', 'orch-feedback'))
      if (trash === resolve(dir) || trash.startsWith(`${resolve(dir)}${sep}`)) throw new Usage('--trash 는 후보 폴더 밖에 둔다')
      const parsed = found.legacy.map((file) => ({
        file,
        dest: join(trash, basename(file)),
        candidates: parseLegacy(readFileSync(file, 'utf8'), join(trash, basename(file))).map((candidate, i) => ({
          file: join(dir, `${migratedSlug(file, i)}.md`),
          text: render(candidate.title, candidate.values),
        })),
      }))
      // 옮긴 후보를 같은 파서로 다시 읽지 못하면 그 원본은 옮기지 않고 다른 원본은 계속 옮긴다.
      const refused = parsed.filter((plan) => plan.candidates.some((candidate) => !parse(candidate.text)))
      for (const plan of refused) {
        const bad = plan.candidates.filter((candidate) => !parse(candidate.text)).map((candidate) => candidate.file)
        process.stderr.write(`REFUSED ${plan.file} 옮긴 후보를 다시 읽지 못해 원본을 남긴다: ${bad.join(', ')}\n`)
      }
      const plans = parsed.filter((plan) => !refused.includes(plan))
      // 쓰기 전에 모두 확인하고 기존 후보와 휴지통 파일을 덮어쓰지 않는다.
      for (const plan of plans) {
        if (existsSync(plan.dest)) throw new Refused(`휴지통에 같은 이름이 있다: ${plan.dest}`)
        for (const candidate of plan.candidates)
          if (existsSync(candidate.file) && readFileSync(candidate.file, 'utf8') !== candidate.text) throw new Refused(`옮길 파일이 이미 있다: ${candidate.file}`)
      }
      for (const plan of plans) {
        const created: string[] = []
        try {
          if (values.apply) mkdirSync(trash, { recursive: true })
          for (const candidate of plan.candidates) {
            if (values.apply && !existsSync(candidate.file)) {
              writeFileSync(candidate.file, candidate.text, { flag: 'wx' })
              created.push(candidate.file)
            }
          }
          if (values.apply) {
            try {
              renameSync(plan.file, plan.dest)
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
              copyFileSync(plan.file, plan.dest, constants.COPYFILE_EXCL)
              try {
                unlinkSync(plan.file)
              } catch (error) {
                rmSync(plan.dest)
                throw error
              }
            }
          }
        } catch (error) {
          for (const file of created) rmSync(file, { force: true })
          throw new Refused(`옮기지 못했다. 원본을 남겼으니 같은 명령으로 다시 실행한다: ${plan.file}: ${(error as Error).message}`)
        }
        for (const candidate of plan.candidates) process.stdout.write(`${values.apply ? 'MIGRATED' : 'PREVIEW'} ${plan.file} -> ${candidate.file}\n${candidate.text}`)
        if (values.apply) process.stdout.write(`TRASHED ${plan.file} ${plan.dest}\n`)
      }
      process.stdout.write(`${values.apply ? 'APPLIED' : 'DRY-RUN'} ${plans.length} files ${plans.reduce((n, p) => n + p.candidates.length, 0)} candidates\n`)
      if (refused.length) return 1
    }
    return 0
  } catch (error) {
    return failure(error)
  }
}

// 실패를 종료 코드와 안내 줄로 바꾼다. 같은 이름을 동시에 적어 wx 쓰기가 EEXIST 로 지면 스택 없이 안내하고 1 이다
export function failure(error: unknown): number {
  if (error instanceof Usage) {
    process.stderr.write(`${USAGE}\n${error.message}\n`)
    return 2
  }
  if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
    process.stderr.write(`다른 실행이 같은 이름을 먼저 저장했다. feedback list 로 확인한다: ${(error as NodeJS.ErrnoException).path ?? ''}\n`)
    return 1
  }
  if (error instanceof Refused) {
    process.stderr.write(`${error.message}\n`)
    return 1
  }
  process.stderr.write(`feedback: ${(error as Error).message}\n`)
  return 1
}

// 테스트는 main 을 함수로 부른다. 직접 실행할 때만 스스로 부른다
if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
