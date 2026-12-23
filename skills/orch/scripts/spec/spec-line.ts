// `worker-start --spec` 에 넘길 첫 지시 줄을 지시서에서 만든다.
//
// `--spec` 에는 지시서 경로를 담은 한 줄만 준다. 사용자가 허락한 외부 동작(push, PR 열기)이 지시서 파일 안에만 있으면
// Codex worker 가 그 허락을 사용자의 직접 요청으로 볼지 실행마다 달라, 일부는 GitHub 게시가 금지됐다며 멈춘다.
// 공용 판독 결과의 허락을 첫 지시 줄에 붙인다. 새 형식은 permissions 에서, 기존 형식은 허락 줄에서 읽는다.
//
// 기존 형식에는 이렇게 적는다. 같은 줄의 `허락:` 뒤가 붙는 문구다. 여러 줄이면 차례로 붙인다.
// 목록 기호와 굵은 글씨(`- **허락:** ...`)도 같은 줄로 본다. 줄 판정은 lib/spec/spec.ts 의 permissionsOf 가 소유한다.
//
//     허락: push 와 draft PR 생성(base main)은 사용자가 허락했다.
//
// 사용법:
//     spec-line.ts SPEC_FILE [--require-permission]
//
//     --require-permission  기존 형식의 `허락:` 줄이 없으면 종료 코드 1 로 끝난다. 새 형식은 빈 목록도 명시한 값이다
//
// 출력:
//     `지시서 <실경로> 를 끝까지 읽고 수행한다. <허락 문구> 못 읽으면 escalation 으로 알린다.` 한 줄
//
// 종료 코드:
//     0  만들었다
//     1  새 형식 오류나 직접 쓴 출력 경로가 있다. 또는 --require-permission 인데 기존 형식의 허락 줄이 없다
//     2  사용법 오류, 지시서를 읽지 못했다
//
// 옵션은 고유 접두로 줄여 쓸 수 있다(lib/args.ts).

import { existsSync, readFileSync, realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { real } from "../lib/fs.ts"
import { specInstruction } from "../lib/spec/spec.ts"
import { renderHelp, usageLine } from "../lib/help/format.ts"
import { SPEC_HELP } from "../lib/help/spec.ts"

const HELP = SPEC_HELP["spec line"]
const USAGE = usageLine(HELP)

export function main(argv: string[]): number {
  let parsed
  try {
    const options = { "require-permission": { type: "boolean" }, help: { type: "boolean", short: "h" } } as const
    parsed = parseArgs({ args: expandArgs(argv, options), options, allowPositionals: true })
  } catch (e) {
    process.stderr.write(`${USAGE}\nspec-line: ${(e as Error).message}\n`)
    return 2
  }
  if (parsed.values.help) {
    process.stdout.write(`${renderHelp(HELP)}\n`)
    return 0
  }
  if (parsed.positionals.length !== 1) {
    process.stderr.write(`${USAGE}\nspec-line: 지시서 하나를 준다\n`)
    return 2
  }
  const made = specLine(parsed.positionals[0], parsed.values["require-permission"] ?? false)
  if (!made.ok) {
    process.stderr.write(`${made.message}\n`)
    return made.code
  }
  process.stdout.write(`${made.line}\n`)
  return 0
}

// 첫 지시 줄을 만든다. CLI 와 launch-worker 가 함께 부른다. 실패의 code 와 message 는 CLI 의 종료 코드, stderr 한 줄과 같다
export function specLine(path: string, requirePermission: boolean): { ok: true; line: string } | { ok: false; code: 1 | 2; message: string } {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch (e) {
    return { ok: false, code: 2, message: `spec-line: 지시서를 읽지 못했다: ${(e as Error).message}` }
  }
  try {
    return { ok: true, line: specInstruction(real(path), text, requirePermission) }
  } catch (error) {
    return { ok: false, code: 1, message: `spec-line: ${(error as Error).message}` }
  }
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
