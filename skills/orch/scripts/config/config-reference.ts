// 설정 참고 파일을 지금 번들의 기본값으로 만들거나 바꾼다. 진입점과 상주 루프가 참고 파일이 낡았을 때 자식 프로세스로 부른다.
// 사용법: config-reference.ts --repo DIR [--create]
//   --create 가 없으면 orch 루트가 있을 때만 쓴다.
// 종료 코드: 0 성공(쓰지 않아도 되는 경우와 보존 포함), 1 쓰지 못했다(이유를 stderr 에 낸다), 2 사용법 오류.
import { existsSync, realpathSync } from "node:fs"
import { resolve } from "node:path"
import { parseArgs } from "node:util"
import { fileURLToPath } from "node:url"
import { RETRY_MS } from "../lib/config-reference-stamp.ts"
import { keptMessage, refreshReference } from "../lib/setup/config-reference.ts"
import { pathOf } from "../lib/paths.ts"

const SCRIPTS = resolve(fileURLToPath(new URL("..", import.meta.url)))

export function main(argv: string[]): number {
  let values
  try {
    values = parseArgs({ args: argv, options: { repo: { type: "string" }, create: { type: "boolean" } } }).values
  } catch (e) {
    process.stderr.write(`config-reference: ${(e as Error).message}\n사용법: config-reference.ts --repo DIR [--create]\n`)
    return 2
  }
  const repo = resolve(values.repo ?? process.cwd())
  try {
    const result = refreshReference(repo, { scriptsDir: SCRIPTS, create: values.create })
    const kept = keptMessage(result.status, result.file)
    if (kept) process.stderr.write(`${kept}\n`)
    return 0
  } catch (e) {
    process.stderr.write(
      `orch: 설정 참고 파일(${pathOf("reference", repo)})을 갱신하지 못했다: ${(e as Error).message}. 이전 파일을 그대로 두고 ${RETRY_MS / 60_000}분 뒤의 orch 실행에서 다시 시도한다\n`,
    )
    return 1
  }
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
