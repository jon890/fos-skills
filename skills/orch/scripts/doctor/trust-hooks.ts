// orch doctor trust-hooks [--dry-run] [--cwd <폴더>]
//     Codex 홈마다 신뢰를 기다리는 hook 을 보고, 설치된 플러그인과 그 홈 hooks.json 의 hook 은 신뢰로 기록한다.
//     플러그인을 갱신해 hook 해시가 바뀌어도 Codex worker 가 「Hooks need review」 에서 멈추지 않게 한다(사용자 결정 2026-12-03).
//     orch doctor 도 같은 함수(hookTrustLines)를 늘 부른다.
// 옵션:
//     --dry-run   기록하지 않고 무엇을 신뢰할지만 HOOK-WOULD-TRUST 로 낸다
//     --cwd       hooks/list 에 줄 작업 폴더. 저장소 안 .codex/hooks.json 을 함께 본다. 기본은 지금 폴더다
// 대상 홈, 자동 신뢰하는 출처, 출력 줄(HOOK-TRUSTED, HOOK-WOULD-TRUST, HOOK-KEPT, HOOK-TRUST-FAIL), 백업과 잠금은
// lib/accounts/codex-hook-trust.ts 머리 주석이 소유한다.
// `codex` 명령이 없으면 아무 줄도 내지 않는다. 모두 신뢰돼 있으면 홈마다 HOOK-TRUST-OK <홈> 을 낸다(doctor 에서는 내지 않는다).
// 종료 코드: 0 늘(HOOK-KEPT, HOOK-TRUST-FAIL 이 있어도 경고다), 2 사용법 오류
import { existsSync, realpathSync } from "node:fs"
import { parseArgs } from "node:util"
import { fileURLToPath } from "node:url"
import { expandArgs } from "../lib/args.ts"
import { codexHomes, keepHookTrust } from "../lib/accounts/codex-hook-trust.ts"
import { findCodex } from "./codex-version.ts"
import { renderHelp } from "../lib/help/format.ts"
import { TRUST_HOOKS } from "../lib/help/doctor.ts"

const USAGE = "usage: orch doctor trust-hooks [--dry-run] [--cwd <폴더>]"

export function hookTrustLines(cwd: string, opts: { dryRun?: boolean; quietOk?: boolean; env?: NodeJS.ProcessEnv } = {}): string[] {
  const env = opts.env ?? process.env
  if (!findCodex(env)) return []
  const lines: string[] = []
  for (const home of codexHomes(env)) {
    const kept = keepHookTrust({ home, failure: null }, cwd, { dryRun: opts.dryRun })
    if (kept.lines.length) lines.push(...kept.lines)
    else if (!opts.quietOk) lines.push(`HOOK-TRUST-OK ${home}`)
  }
  return lines
}

function main(argv: string[]): number {
  let values
  try {
    const options = { "dry-run": { type: "boolean", default: false }, cwd: { type: "string" }, help: { type: "boolean", short: "h" } } as const
    values = parseArgs({ args: expandArgs(argv, options), options }).values
  } catch (e) {
    process.stderr.write(`${USAGE}\ntrust-hooks: ${(e as Error).message}\n다음: orch doctor trust-hooks --help 로 옵션을 확인한다\n`)
    return 2
  }
  if (values.help) {
    process.stdout.write(`${renderHelp(TRUST_HOOKS)}\n`)
    return 0
  }
  const lines = hookTrustLines(values.cwd ?? process.cwd(), { dryRun: values["dry-run"] })
  if (lines.length) process.stdout.write(`${lines.join("\n")}\n`)
  return 0
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
