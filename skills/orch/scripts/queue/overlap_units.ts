// PR 을 머지하기 전에 base 최신화가 필요한지 「단위」 겹침으로 판정한다.
//
// 머지 큐(`merge_queue.ts --up-to-date-when overlap`)가 PR 차례마다 부른다. 판정은 큐를 걸 때가 아니라
// 그 PR 차례에 한다. 앞 PR 이 머지되면 base 가 바뀌기 때문이다. 판정 함수는 core/overlap.ts 에 있다.
//
// 사용법:
//     overlap_units.ts --base REF --head REF [--shared-paths 정규식] [--shared-group 이름=정규식 ...] [--unit-prefix 접두]
//                      [--unit-group a,b ...] [--docs-glob G1,G2] [--repo DIR]
//
//     PR 이 바꾼 파일(merge-base..HEAD)과 PR 이 갈라진 뒤 base 에서 바뀐 파일(merge-base..BASE)을 단위로 바꿔 비교한다.
//     - 단위: 접두(기본 `modules/`) 아래의 첫 폴더 하나(`modules/api/x.py` 는 `api`). 그 밖의 파일은 경로 자체가 단위다
//     - 단위 묶음: `--unit-group a,b`(여러 번)로 준 단위들은 한 단위로 센다. 계약 파일 없이 서로의 응답 모양에 기대는
//       모듈 쌍(화면 모듈과 그 BFF)은 폴더가 달라도 묶음 안 어느 쪽이 바뀌든 같은 단위가 바뀐 것이다
//     - 공용 경로: 정규식에 맞는 파일은 어느 쪽에 있든 겹친 것으로 본다(모든 모듈에 영향을 주는 경로).
//       정규식은 Python re 의 글자로 받는다(lib/py.ts 의 pyRegExp). `(?P<이름>...)`, `\A`, `\Z` 를 그대로 쓸 수 있다
//     - 공용 묶음: `--shared-group 이름=정규식`(여러 번)으로 준 묶음은 PR 과 base 가 그 묶음의 파일을 둘 다 바꿨을 때만 겹친 것으로 본다.
//       한쪽만 바꿨으면 다시 합치지 않는다. base 쪽 변경만으로 깨지는 테스트는 base 의 push CI 가 머지 뒤에 잡는다는 전제다.
//       마이그레이션, 가짜 외부 서비스와 그 테스트, 공유 계약 문서처럼 「함께 바뀔 때만 서로 깨지는」 경로를 묶는다. 공용 경로보다 뒤에 본다
//     - 문서 파일: --docs-glob 에 맞는 파일은 세지 않는다. glob 은 merge_queue.ts 와 같이 `*` 가 `/` 도 넘는다
//     - 이름을 바꾼 파일은 옛 경로와 새 경로를 모두 센다
//     다음은 겹침을 따지지 않고 바로 머지로 본다: base 가 갈라진 뒤 문서 밖 변경이 없다(이미 최신이거나 문서만 들어왔다),
//     PR 이 문서만 바꿨다.
//
//     옵션은 고유 접두로 줄여 쓸 수 있다(lib/args.ts). `-` 로 시작하는 정규식은 `--shared-paths=-lock$` 처럼 `=` 로 붙여 준다.
//     띄워 넘기면 옛 명령과 같이 사용법 오류다.
//
// 출력(표준 출력 한 줄): `바로 머지` 또는 `갱신 필요(이유)`. 오류는 표준 오류에 `오류: ...` 를 쓴다.
// 종료 코드: 0 바로 머지, 1 갱신 필요, 2 판정하지 못함(사용법 오류, git 실패, 잘못된 정규식). 호출하는 쪽은 2 를 갱신 필요로 다룬다
//
// 머지 큐는 이 명령을 프로세스로 띄우지 않고 overlapVerdict 를 부른다. 판정과 오류 문구는 명령과 같다.

import { existsSync, realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { unquoteGit } from "../cleanup/steps/shared.ts"
import { expandArgs } from "../lib/args.ts"
import { git } from "../lib/git.ts"
import { groupMap, judge, parseSharedGroup, splitGlobs, verdictText } from "../core/overlap.ts"
import type { SharedGroup, Verdict } from "../core/overlap.ts"
import { pyRegExp } from "../lib/py.ts"
import { short } from "../lib/output.ts"
import { renderHelp, usageLine } from "../lib/help/format.ts"
import { OVERLAP } from "../lib/help/queue.ts"

const USAGE = usageLine(OVERLAP)

function gitLines(repo: string, args: string[]): string[] {
  const done = git(repo, args)
  if (done.code !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr.trim() || `종료 코드 ${done.code}`}`)
  // 한글 경로는 따옴표로 감싸 나와(core.quotePath) 그대로 대조하면 단위와 공용 경로에 맞지 않는다
  return done.stdout
    .split("\n")
    .filter((line) => line)
    .map(unquoteGit)
}

// merge-base 이후 양쪽에서 바뀐 파일. 이름 바꾸기는 옛 경로와 새 경로를 따로 센다.
function changedFiles(repo: string, base: string, head: string): [string[], string[]] {
  const mb = gitLines(repo, ["merge-base", base, head])[0]
  if (!mb) throw new Error(`git merge-base ${base} ${head} 가 커밋을 내지 않았다`)
  return [gitLines(repo, ["diff", "--name-only", "--no-renames", mb, head]), gitLines(repo, ["diff", "--name-only", "--no-renames", mb, base])]
}

export function main(argv: string[]): number {
  const options = {
    base: { type: "string" },
    head: { type: "string" },
    "shared-paths": { type: "string", default: "" },
    "shared-group": { type: "string", multiple: true, default: [] as string[] },
    "unit-prefix": { type: "string", default: "modules/" },
    "unit-group": { type: "string", multiple: true, default: [] as string[] },
    "docs-glob": { type: "string", default: "" },
    repo: { type: "string", default: "." },
    help: { type: "boolean", short: "h" },
  } as const
  let values
  try {
    values = parseArgs({ args: expandArgs(argv, options), options }).values
  } catch (e) {
    process.stderr.write(`${USAGE}\noverlap_units: ${(e as Error).message}\n`)
    return 2
  }
  if (values.help) {
    process.stdout.write(`${renderHelp(OVERLAP)}\n`)
    return 0
  }
  if (!values.base || !values.head) {
    process.stderr.write(`${USAGE}\noverlap_units: --base 와 --head 가 필요하다\n`)
    return 2
  }
  const result = overlapVerdict({
    base: values.base,
    head: values.head,
    sharedPaths: values["shared-paths"],
    sharedGroups: values["shared-group"],
    unitPrefix: values["unit-prefix"],
    unitGroups: values["unit-group"],
    docsGlob: values["docs-glob"],
    repo: values.repo,
  })
  if ("error" in result) {
    process.stderr.write(`오류: ${result.error}\n`)
    return 2
  }
  const verdict = result.verdict
  // 짧은 출력(진입점의 orch queue overlap)은 판정 낱말이다. 사람이 읽는 출력은 머지 큐의 판정 줄과 같은 글이다
  const shown = short() ? (verdict.update ? `UPDATE-NEEDED ${verdict.reason}` : "MERGE-NOW") : verdictText(verdict)
  process.stdout.write(`${shown}\n`)
  return verdict.update ? 1 : 0
}

// 명령의 옵션과 같은 이름의 값이다. 묶음 값(sharedGroups, unitGroups)은 옵션을 여러 번 준 것과 같다
export type OverlapInput = {
  base: string
  head: string
  sharedPaths?: string
  sharedGroups?: readonly string[]
  unitPrefix?: string
  unitGroups?: readonly string[]
  docsGlob?: string
  repo?: string
}

// 명령이 판정하는 일을 함수로 한다. 판정하지 못하면(git 실패, 잘못된 정규식, 잘못된 묶음) error 에 명령이 `오류: ` 뒤에 쓰는 글을 준다
export function overlapVerdict(input: OverlapInput): { verdict: Verdict } | { error: string } {
  const sharedPaths = input.sharedPaths ?? ""
  let groups: string[][]
  let sharedGroups: SharedGroup[]
  let files: [string[], string[]]
  try {
    if (sharedPaths) pyRegExp(sharedPaths)
    sharedGroups = (input.sharedGroups ?? []).map(parseSharedGroup)
    groups = (input.unitGroups ?? []).map(splitGlobs)
    groupMap(groups)
    files = changedFiles(input.repo ?? ".", input.base, input.head)
  } catch (e) {
    return { error: (e as Error).message }
  }
  return {
    verdict: judge(files[0], files[1], {
      sharedPaths,
      sharedGroups,
      unitPrefix: input.unitPrefix ?? "modules/",
      docsGlobs: splitGlobs(input.docsGlob ?? ""),
      groups,
    }),
  }
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
