// orch init. 저장소를 읽어 설정 제안을 보여 주고, 확인받은 변경만 적용한다.
// 사용법: orch init [--repo DIR] [--json] [--out <확인 파일>] | orch init [--repo DIR] --apply <확인 파일>
//   제안: 설정과 공통 지시서를 쓰지 않고 조사 중 찾은 명령을 실행하지 않는다. --out 은 확인 파일 초안을 준 경로에만 쓴다.
//   적용: 확인 파일의 지문이 지금 설정과 공통 지시서와 같을 때만 쓴다. 다르면 쓰지 않고 새 제안을 낸다.
// 판정은 core/init.ts, 근거는 lib/setup/init-evidence.ts, 쓰기는 lib/setup/init-apply.ts 가 맡는다. 확인 파일 형식은 skills/orch/references/onboarding.md 다.
// 종료 코드: 0 제안이나 적용 성공, 1 적용하지 않았거나 일부를 거절했다(이유를 INIT- 줄로 낸다), 2 사용법이나 파일 오류.
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { bundleRoot } from '../lib/bundle.ts'
import { inside, realPath } from '../lib/fs.ts'
import { requireMigrated } from '../lib/paths.ts'
import { LockTimeout } from '../../../../modules/file-lock.ts'

const USAGE = '사용법: orch init [--repo DIR] [--json] [--out <확인 파일>] | orch init [--repo DIR] --apply <확인 파일>'
const SCRIPTS = resolve(fileURLToPath(new URL('..', import.meta.url)))

export async function main(argv: string[]): Promise<number> {
  let values
  try {
    values = parseArgs({
      args: argv,
      options: { repo: { type: 'string' }, json: { type: 'boolean' }, out: { type: 'string' }, apply: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    }).values
  } catch (e) {
    process.stderr.write(`orch init: ${(e as Error).message}\n${USAGE}\n`)
    return 2
  }
  if (values.help) {
    console.log(USAGE)
    return 0
  }
  if (values.apply !== undefined && (values.out !== undefined || values.json)) {
    process.stderr.write(`orch init: --apply 는 --out, --json 과 함께 쓰지 않는다\n${USAGE}\n`)
    return 2
  }
  const dir = resolve(values.repo ?? process.cwd())
  if (!requireMigrated(dir, 'orch-init', null)) return 2
  // 검사표가 zod 를 읽는다. 의존 설치가 실패한 머신에서는 다른 명령처럼 이유를 알린다
  let core: typeof import('../core/init.ts')
  let evidence: typeof import('../lib/setup/init-evidence.ts')
  try {
    core = await import('../core/init.ts')
    evidence = await import('../lib/setup/init-evidence.ts')
  } catch (e) {
    process.stderr.write(`orch init: 의존을 읽지 못했다. 플러그인을 다시 설치하거나 플러그인 폴더에서 npm ci 를 돈다: ${(e as Error).message}\n`)
    return 2
  }
  let ev
  try {
    ev = evidence.gatherEvidence(dir)
  } catch (e) {
    process.stderr.write(`orch init: ${(e as Error).message}\n`)
    return 2
  }

  if (values.apply === undefined) {
    const proposal = core.propose(ev)
    if (values.out !== undefined) {
      const out = resolve(values.out)
      const real = realPath(out)
      if ([ev.workdir, ev.repo, ev.orchRoot].some((root) => inside(out, root) || inside(real, realPath(root)))) {
        process.stderr.write(`orch init: 확인 파일 초안을 저장소 안(${out})에 쓰지 않는다. orch paths tmp 가 만든 폴더를 준다\n`)
        return 2
      }
      writeFileSync(out, `${JSON.stringify(core.confirmDraft(proposal), null, 2)}\n`)
    }
    process.stdout.write(values.json ? `${JSON.stringify({ proposal, draft: core.confirmDraft(proposal) }, null, 2)}\n` : core.renderProposal(proposal))
    if (values.out !== undefined && !values.json) console.log(`INIT-DRAFT ${resolve(values.out)}`)
    return 0
  }

  let input: unknown
  const file = isAbsolute(values.apply) ? values.apply : resolve(values.apply)
  try {
    input = JSON.parse(readFileSync(file, 'utf8'))
  } catch (e) {
    process.stderr.write(`orch init: 확인 파일을 읽지 못했다: ${file}: ${(e as Error).message}\n`)
    return 2
  }
  const { plan, errors } = core.planOf(input, { repo: ev.repo, orchRoot: ev.orchRoot })
  if (errors.length > 0) {
    for (const error of errors) console.log(`INIT-INVALID ${error}`)
    return 2
  }
  const apply = await import('../lib/setup/init-apply.ts')
  const template = readFileSync(process.env.SPEC_TEMPLATE || join(bundleRoot(), 'templates', 'spec-common.md'), 'utf8')
  let result: ReturnType<typeof apply.applyPlan>
  try {
    result = apply.applyPlan(ev.repo, plan, {
      state: (input as { state: { config: string; spec: string } }).state,
      specFile: evidence.specCommonPath(ev.repo),
      template,
      tracked: evidence.trackedFiles(ev.workdir),
      // 기준 브랜치를 유지하거나 고르지 않았으면 설정의 값, 없으면 origin/HEAD 로 새 지시서를 채운다
      fallbackBase: typeof plan.baseCurrent === 'string' && plan.baseCurrent ? plan.baseCurrent : ev.originBase,
    })
  } catch (e) {
    if (!(e instanceof LockTimeout)) throw e
    console.log(`INIT-BUSY 설정이나 공통 지시서를 다른 orch 명령이 쓰고 있다. 잠시 뒤 같은 명령을 다시 실행한다: ${e.message}`)
    return 1
  }
  if (result.stale) {
    console.log(`INIT-STALE 확인 파일을 만든 뒤 설정이나 공통 지시서가 바뀌어 아무것도 쓰지 않았다. 아래 새 제안을 다시 확인받는다`)
    process.stdout.write(core.renderProposal(core.propose(evidence.gatherEvidence(dir))))
    return 1
  }
  for (const line of result.lines) console.log(line)
  // 참고 파일은 설정 잠금을 쓰므로 적용의 잠금을 놓은 뒤 맞춘다. 실패해도 적용 결과는 그대로다
  try {
    const reference = await import('../lib/setup/config-reference.ts')
    const done = reference.refreshReference(ev.repo, { scriptsDir: SCRIPTS, create: true })
    const kept = reference.keptMessage(done.status, done.file)
    if (kept) process.stderr.write(`${kept}\n`)
  } catch (e) {
    process.stderr.write(`orch init: 설정 참고 파일을 갱신하지 못했다: ${(e as Error).message}. 다음 orch 실행에서 다시 시도한다\n`)
  }
  return result.failed ? 1 : 0
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2))
}
