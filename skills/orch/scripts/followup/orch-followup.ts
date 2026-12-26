// 배포 뒤 할 일 목록을 보고 끝낸다. 마무리는 더 이상 새 항목을 옮기지 않는다(사용자 결정 2026-11-24). 이미 있는 항목을 끝내는 데 쓴다.
// 배포 확인과 묶은 알림은 상주 루프(lib/advance/followups.ts 머리 주석의 「루프 확인」)다. 값의 규칙은 core/followups.ts 가 소유한다.
//
// 사용법:
//     orch followup list [--all] [--repo DIR]
//         끝나지 않은 항목을 한 줄씩 낸다(core/followups.ts 의 followupLine). --all 은 끝난 항목도 낸다. 없으면 FOLLOWUP-NONE 이다
//     orch followup done <PR> [--note 글] [--no-finish] [--run RUN] [--repo DIR]
//         코디네이터가 배포된 환경에서 확인을 마친 뒤 부른다. 항목을 끝냄으로 적고 `FOLLOWUP-DONE #<PR>` 를 낸다.
//         이미 끝났으면 `FOLLOWUP-ALREADY #<PR>`, 목록에 없으면 `FOLLOWUP-MISSING #<PR>` 과 종료 코드 1 이다.
//         보드 파일이 있으면 연결된 단계를 끝내거나 별도 항목을 done 으로 바꾼다. 실패해도 목록은 끝낸 채 둔다.
//         이어서 그 PR 의 마무리(finish-pr.ts)를 백그라운드로 다시 띄워 지시서 정리, 업무 완료, 보드 done 까지 가게 한다.
//         pid 파일은 처음 마무리가 쓴 것(항목의 pid_file)이고, 없으면 <orch 루트>/queue/finish-<PR>.pid 다. 출력은 그 옆 finish-<PR>.out 이다.
//         `FINISH-STARTED <PR> <로그>` 를 낸다. 같은 PR 의 마무리가 이미 돌면
//         다시 돌기 표시(state/finish-rerun/<PR>)를 남기고 `FINISH-RUNNING <PR> <pid 파일>` 이다.
//         도는 마무리가 끝날 때 그 요청을 보고 끝난 후속 검증으로 한 번 더 돈다. --no-finish 면 다시 띄우지 않는다. 띄우지 못하면 FINISH-START-FAIL 과 종료 코드 1 이다.
//         다시 띄우는 마무리에는 처음 마무리의 옵션(항목의 finish_args: 보드, --complete 같은 마지막 PR 표시, 지시서 폴더, 배포 설정)을 그대로 준다.
//         보드 항목도 그 보드에서 done 으로 바꾼다. --run 을 주면 처음 값 대신 그 값을 넘긴다. 둘 다 없으면 마무리가 설정의 finish.run 을 읽는다
//
// 두 명령 모두 목록이 깨졌거나 옮겨 둔 깨진 목록(.broken-*)이 있으면 파일을 그대로 두고 `FOLLOWUP-BROKEN <이유와 경로>` 와 종료 코드 1 이다.
//
// 종료 코드: 0 성공, 1 없는 항목, 깨진 목록이나 마무리를 띄우지 못함, 2 사용법이나 설정 오류
// FINISH_PR 환경 변수로 마무리 스크립트 경로를 바꾼다.

import { existsSync, realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { followupLine, openFollowups } from "../core/followups.ts"
import { expandArgs } from "../lib/args.ts"
import { usageError } from "../lib/help/format.ts"
import { FOLLOWUP_HELP, followupNext, recordHelp } from "../lib/help/records.ts"
import { finishFollowup, FollowupsBroken, peekFollowups } from "../lib/advance/followups.ts"
import { real } from "../lib/fs.ts"
import { mainCheckout, repoArgProblem } from "../lib/git.ts"
import { guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"

const OPTIONS = {
  ...MAIN_GUARD_OPTIONS,
  repo: { type: "string" },
  run: { type: "string" },
  note: { type: "string" },
  all: { type: "boolean" },
  "no-finish": { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const

function list(repo: string, all: boolean): number {
  const items = peekFollowups(repo)
  const shown = all ? items : openFollowups(items)
  if (shown.length === 0) console.log("FOLLOWUP-NONE")
  for (const item of shown) console.log(followupNext(followupLine(item)))
  return 0
}

async function done(
  repo: string,
  pr: number,
  values: {
    note?: string
    run?: string
    "no-finish"?: boolean
    "not-main"?: string
  },
): Promise<number> {
  const guard = guardWrite(repo, "followup done", values["not-main"], {
    prs: [String(pr)],
  })
  if (guard.code !== 0) return guard.code
  // 끝내기와 마무리 다시 띄우기는 lib/advance/followups.ts 의 「끝내기」 가 맡는다. 배포 뒤 확인의 통과도 같은 함수를 부른다
  const finished = await finishFollowup(repo, pr, {
    note: values.note,
    run: values.run,
    notMain: values["not-main"],
    noFinish: values["no-finish"],
  })
  for (const line of finished.lines) console.log(followupNext(line))
  return finished.ok ? 0 : 1
}

function usageProblem(verb: string | undefined, problem: string): string {
  const doc = FOLLOWUP_HELP[`followup ${verb}`]
  return doc ? usageError(doc, problem) : `${problem}\n${recordHelp(FOLLOWUP_HELP, "followup", undefined)}`
}

export async function main(argv: string[]): Promise<number> {
  let parsed
  try {
    parsed = parseArgs({
      args: expandArgs(argv, OPTIONS, ["note"]),
      options: OPTIONS,
      allowPositionals: true,
    })
  } catch (e) {
    process.stderr.write(`${usageProblem(argv[0], `orch-followup: ${(e as Error).message}`)}\n`)
    return 2
  }
  const { values, positionals } = parsed
  if (values.help) {
    console.log(recordHelp(FOLLOWUP_HELP, "followup", positionals[0]))
    return 0
  }
  const repoArg = values.repo ?? "."
  const problem = repoArgProblem(repoArg)
  if (problem) {
    process.stderr.write(`orch-followup: ${problem}\n`)
    return 2
  }
  const repo = mainCheckout(real(repoArg))
  const [verb, number, ...rest] = positionals
  try {
    if (verb === "list" && number === undefined) return list(repo, values.all ?? false)
    if (verb === "done" && /^\d+$/.test(number ?? "") && rest.length === 0) return await done(repo, Number(number), values)
  } catch (e) {
    if (e instanceof FollowupsBroken) {
      console.log(followupNext(`FOLLOWUP-BROKEN ${e.message.replace(/\s+/g, " ")}`))
      return 1
    }
    process.stderr.write(`orch-followup: ${(e as Error).message.replace(/\s+/g, " ")}\n`)
    return 2
  }
  process.stderr.write(`${usageProblem(verb, "orch-followup: 인자를 확인한다")}\n`)
  return 2
}

// 테스트는 main 을 함수로 부른다. 직접 실행할 때만 스스로 부른다
if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (e) => {
      process.stderr.write(`${(e as Error)?.stack ?? String(e)}\n`)
      process.exitCode = 1
    },
  )
}
