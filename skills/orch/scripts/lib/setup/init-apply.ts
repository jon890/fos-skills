// orch init --apply. 확인 파일의 계획(core/init.ts 의 planOf)을 설정과 공통 지시서에 반영한다.
//
// 잠금 차례는 설정, 지시서다. updateConfig 가 설정 잠금을 잡은 콜백 안에서 지시서 잠금을 잡고 두 파일의 지문을 다시 잰다.
// 지문이 확인 파일과 다르면 아무것도 쓰지 않는다(stale). 부른 쪽이 새 제안을 낸다.
// 설정 JSON 이 깨졌으면 updateConfig 가 읽지 못하므로 설정 잠금만 직접 잡고 지시서만 다룬다.
// 파일은 하나씩 원자적으로 바꾼다. 지시서를 쓴 뒤 설정 쓰기가 거절되면 지시서는 남고, 재실행이 지금 상태로 남은 변경을 제안한다.
//
// 설정: 검사표(config-schema)의 문제로 새 문제를 거절한다. 기존 문제가 있으면 그 경로를 고치거나 지우는 변경만 받는다.
//   지운 키(REMOVED_CONFIG_KEYS)를 건드리는 변경은 핸들러 이행이 필요해 거절한다.
// 지시서: 있으면 verify 표지 항목(없으면 표지 없는 검증 줄 후보 하나)의 명령만 바꾼다. 없으면 틀을 채워 만든다.
//   틀의 자리표시자가 하나라도 남으면 만들지 않는다. FORMAT_CMD 는 확인받은 값이 없으면 그 줄을 뺀다.
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { ConfigError, REMOVED_CONFIG_KEYS } from '../../core/config.ts'
import { getAt, parsePath, rejectedProblems, setAt, touched, unsetAt, within } from '../../core/config-edit.ts'
import { knownPath, PAIRS, problems } from '../../core/config-schema.ts'
import { fingerprint } from '../../core/init.ts'
import type { Change, Plan } from '../../core/init.ts'
import { isObject } from '../../core/json.ts'
import { ruleBodies, sameBody } from '../spec/common-rules.ts'
import { readConfigFile, updateConfig } from '../config.ts'
import { atomicWrite } from '../fs.ts'
import { ensure, pathOf } from '../paths.ts'
import { verifyCandidates, withVerifyCommand } from '../../spec/sync-common.ts'
import { withFileLock } from '../../../../../modules/file-lock.ts'

export type ApplyResult = { stale: boolean; lines: string[]; failed: boolean }

const READ_FIRST_FILES = ['README.md', 'AGENTS.md', 'CLAUDE.md', 'CONTRIBUTING.md', 'docs/contributing.md']

// 새 공통 지시서의 칸. 확인 파일의 spec_values 가 앞선다. 명령 칸은 확인받은 값만 쓴다
export function specValues(plan: Plan, ctx: { repo: string; base: string; verify: string; tracked: string[] }): Record<string, string | null> {
  const guides = READ_FIRST_FILES.filter((file) => ctx.tracked.includes(file)).map((file) => `\`${file}\``)
  return {
    REPO: ctx.repo,
    BASE: ctx.base,
    VERIFY_CMD: ctx.verify,
    READ_FIRST: guides.length ? guides.join(', ') : '저장소의 안내 문서',
    COMMIT_FORMAT: '저장소 `git log` 관례의',
    FORMAT_CMD: plan.formatCommand,
    PR_FORMAT: '저장소의 PR 템플릿(없으면 배경, 변경, 확인, 남은 범위 절을 두는 본문)',
    DESIGN_DIR: 'docs/features/<기능>/',
    REMOTE_ACCESS_RULE: '서버 원격 접속은 하지 않는다. 필요하면 `orch worker ask` 로 코디네이터에게 맡긴다.',
    ...plan.specValues,
  }
}

// 틀을 채운다. 값이 null 인 칸이 든 줄은 뺀다. 남은 자리표시자가 있으면 그 이름을 돌려준다
export function fillTemplate(template: string, values: Record<string, string | null>): { text: string; missing: string[] } {
  const kept = template.split('\n').filter((line) => ![...line.matchAll(/\{\{([A-Z_]+)\}\}/g)].some((m) => Object.hasOwn(values, m[1]) && values[m[1]] === null))
  const text = kept.join('\n').replace(/\{\{([A-Z_]+)\}\}/g, (all, name: string) => (typeof values[name] === 'string' ? (values[name] as string) : all))
  return { text, missing: [...new Set([...text.matchAll(/\{\{([A-Z_]+)\}\}/g)].map((m) => m[1]))] }
}

// 기존 지시서의 검증 명령만 바꾼 본문. 바꿀 곳을 정하지 못하면 reason 이다
export function withVerify(text: string, template: string, command: string): { text: string } | { reason: string } {
  // 줄 번호는 ruleBodies 와 verifyCandidates 와 같은 규칙으로 센다. 원래 줄바꿈 문자는 그대로 다시 붙인다
  const parts = text.split(/(\r\n|[\n\r\u2028\u2029])/)
  const lines = parts.filter((_, i) => i % 2 === 0)
  const marked = ruleBodies(text).get('verify')
  let row: number
  let mark = ''
  if (marked) row = marked.head
  else {
    const rows = verifyCandidates(text)
    if (rows.length !== 1)
      return {
        reason: `verify 표지가 없고 검증 줄 후보가 ${rows.length === 0 ? '없다' : `${rows.length}개다(${rows.map((r) => r + 1).join(', ')}줄)`}. 검증 줄 하나에 <!-- orch-rule: verify --> 를 붙이고 다시 적용한다`,
      }
    row = rows[0]
    const want = ruleBodies(template).get('verify')
    const probe = [...lines]
    probe[row] += ' <!-- orch-rule: verify -->'
    mark = want && sameBody(want.body, ruleBodies(probe.join('\n')).get('verify')!.body) ? ' <!-- orch-rule: verify -->' : ' <!-- orch-rule: verify keep -->'
  }
  const next = withVerifyCommand(lines[row], command)
  if (next === null) return { reason: `${row + 1}줄의 verify 항목에 \`검증 명령(\`...\`)\` 자리가 없다. 명령을 백틱으로 감싸 다시 적용한다` }
  parts[row * 2] = next + mark
  return { text: parts.join('') }
}

// 설정 변경을 검사해 다음 값을 만든다. 거절하면 reason 이다
export function nextConfig(raw: unknown, changes: Change[]): { next: Record<string, unknown> } | { reason: string } {
  if (!isObject(raw)) return { reason: '설정 파일의 최상위가 객체가 아니다' }
  const paths: string[][] = []
  for (const change of changes) {
    let names: string[]
    try {
      names = parsePath(change.path)
    } catch (e) {
      return { reason: (e as Error).message }
    }
    if (REMOVED_CONFIG_KEYS.some((entry) => within(change.path, `${entry.section}.${entry.key}`))) {
      return { reason: `${change.path} 는 orch 5.2.0 에서 지운 설정이다. 지우거나 바꾸지 않고 orch doctor migrate-hooks --apply 로 핸들러에 옮긴다` }
    }
    if (change.op === 'set' && knownPath(names) !== 'known') return { reason: `모르는 키: ${change.path}` }
    paths.push(names)
  }
  const before = problems(raw)
  // 지운 키는 핸들러로 옮길 대상이라 위에서 따로 막는다. 그 키가 남아 있다고 관계없는 변경까지 막지 않는다
  const errors = before.filter((problem) => problem.kind !== 'removed')
  if (errors.length > 0) {
    const unrelated = paths.filter((names) => !errors.some((problem) => touched(problem, [names], PAIRS)))
    if (unrelated.length > 0) {
      return { reason: `설정에 오류가 있어(${errors.map((p) => p.path).join(', ')}) 오류를 고치는 변경만 받는다. 받지 않은 변경: ${unrelated.map((n) => n.join('.')).join(', ')}` }
    }
  }
  const next = structuredClone(raw)
  for (const [i, change] of changes.entries()) {
    if (change.op === 'set') setAt(next, paths[i], change.value)
    else unsetAt(next, paths[i])
  }
  const rejected = rejectedProblems(before, problems(next), paths, PAIRS)
  if (rejected.length > 0) return { reason: rejected.map((p) => `${p.path}: ${p.reason}`).join('; ') }
  return { next }
}

const read = (file: string): string | null => {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

export function applyPlan(
  repo: string,
  plan: Plan,
  opts: { state: { config: string; spec: string }; specFile: string; template: string; tracked: string[]; fallbackBase: string | null },
): ApplyResult {
  const lines: string[] = []
  // 설정 변경 줄은 updateConfig 가 파일을 바꾼 뒤에 낸다
  const written: string[] = []
  let stale = false
  let failed = false
  const configFile = pathOf('config', repo)
  const specFile = opts.specFile

  // 지시서 쪽. 설정 잠금을 쥔 채 부른다
  const writeSpec = () => {
    if (plan.verify === null) return
    const text = read(specFile)
    if (text === null) {
      const base = plan.base ?? opts.fallbackBase
      if (!base) {
        lines.push('INIT-SKIPPED spec: 기준 브랜치를 정하지 않아 새 공통 지시서를 만들지 않았다. 기준 브랜치를 골라 다시 적용한다')
        return
      }
      const filled = fillTemplate(opts.template, specValues(plan, { repo, base, verify: plan.verify, tracked: opts.tracked }))
      if (filled.missing.length > 0) {
        lines.push(`INIT-REJECTED spec: 틀의 칸 ${filled.missing.join(', ')} 를 채우지 못해 만들지 않았다. 확인 파일의 spec_values 에 값을 준다`)
        failed = true
        return
      }
      ensure('specs', repo)
      mkdirSync(dirname(specFile), { recursive: true })
      const temp = `${specFile}.${process.pid}.tmp`
      try {
        writeFileSync(temp, filled.text, { flag: 'wx' })
        renameSync(temp, specFile)
      } finally {
        rmSync(temp, { force: true })
      }
      lines.push(`INIT-APPLIED spec ${specFile}: 틀을 채워 새로 만들었다`)
      return
    }
    const done = withVerify(text, opts.template, plan.verify)
    if ('reason' in done) {
      lines.push(`INIT-MANUAL spec ${specFile}: ${done.reason}`)
      failed = true
      return
    }
    if (done.text === text) {
      lines.push(`INIT-UNCHANGED spec ${specFile}: 검증 명령이 이미 같다`)
      return
    }
    atomicWrite(realpathSync(specFile), done.text)
    lines.push(`INIT-APPLIED spec ${specFile}: 검증 명령을 \`${plan.verify}\` 로 바꿨다`)
  }

  const underSpecLock = (work: () => void) => {
    mkdirSync(dirname(specFile), { recursive: true })
    withFileLock(existsSync(specFile) ? realpathSync(specFile) : specFile, work)
  }
  const fresh = () => fingerprint(read(configFile)) === opts.state.config && fingerprint(read(specFile)) === opts.state.spec

  // 적용은 쓰는 명령이다. orch 루트와 Git 제외를 먼저 맞춰 잠금 파일이 제외되지 않은 폴더에 생기지 않게 한다
  ensure('specs', repo)
  const broken = readConfigFile(repo).error
  if (broken) {
    withFileLock(configFile, () =>
      underSpecLock(() => {
        if (!fresh()) {
          stale = true
          return
        }
        if (plan.changes.length > 0) {
          lines.push(`INIT-REJECTED config ${configFile}: JSON 을 읽지 못해 설정 변경을 적용하지 않았다: ${broken}`)
          failed = true
        }
        writeSpec()
      }),
    )
  } else {
    // 설정 파일이 없고 바꿀 것도 없으면 빈 config.json 을 만들지 않으려고 updateConfig 를 거치지 않는다
    const work = (raw: unknown) => {
      let out: unknown
      underSpecLock(() => {
        if (!fresh()) {
          stale = true
          return
        }
        if (plan.changes.length > 0) {
          const next = nextConfig(raw, plan.changes)
          if ('reason' in next) {
            lines.push(`INIT-REJECTED config ${configFile}: ${next.reason}`)
            failed = true
          } else {
            out = next.next
            for (const change of plan.changes)
              written.push(
                `INIT-APPLIED config ${change.op === 'set' ? `set ${change.path} ${JSON.stringify(change.value)}` : `unset ${change.path}`} (이전: ${JSON.stringify(getAt(raw, change.path.split('.'))) ?? '없음'})`,
              )
          }
        }
        writeSpec()
      })
      return out
    }
    if (plan.changes.length === 0 && !existsSync(configFile))
      withFileLock(configFile, () => {
        work({})
      })
    else {
      try {
        updateConfig(repo, (raw) => work(raw))
        lines.push(...written)
      } catch (e) {
        if (!(e instanceof ConfigError)) throw e
        lines.push(`INIT-REJECTED config ${configFile}: ${e.message}`)
        failed = true
      }
    }
  }
  if (!stale) {
    for (const skipped of plan.skipped) lines.push(`INIT-SKIPPED ${skipped}`)
    for (const note of plan.notes) lines.push(`INIT-NOTE ${note}`)
  }
  return { stale, lines, failed }
}
