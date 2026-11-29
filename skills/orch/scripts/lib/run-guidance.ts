// Run 이 없는 세션에 알리는 다음 명령. 진입점의 「--run 이 필요하다」(lib/context.ts), request send 의 같은 오류(request/orch-request.ts),
// Run 없이 뜬 루프의 LOOP-NO-RUN(loop/lifecycle.ts)이 함께 쓴다. 순서는 references/requests.md 의 「Run 없는 세션」 이다.
// Run 은 스스로 만들지 않는다. 묻지 않고 만들면 사용자가 의도하지 않은 Run 이 생긴다.
//
//     createSteps   Run 을 만들고 이 저장소 루프에 묶는 명령 한 줄. retry 를 주면 그 명령을 --run 으로 다시 부르는 끝을 붙인다
//     missingRun    --run 이 빠졌을 때의 안내 줄들. 이 저장소 루프에 등록된 Run 이 있으면 그 Run 으로 다시 부르는 줄을 앞에 둔다
//     ownerNotice   다른 Run 의 루프를 멈추지 않을 때(loop stop 의 LOOP-STOP-NOTIFY, doctor 의 LOOP-STALE) 그 Run 의 코디네이터에게 알리는 명령 한 줄.
//                   등록된 Run 이 있고 부른 세션이 Run 에 묶였으면 메인에게 가는 request send 다. 아니면 owner 에 orca orchestration send 로 바로 보낸다.
//                   등록이 없는 옛 루프는 request send 가 메인을 찾지 못하고(REQUEST-NO-MAIN), Run 없는 세션은 request send 를 부르지 못한다(보낸 Run 필수)

import { orchWord } from './commands.ts'
import { registeredRuns } from './loop.ts'
import { shQuote } from './py.ts'

const NEW_RUN = '<만든 Run>'

export function createSteps(repo: string | null, retry?: string): string {
  const at = repo ? ` --repo ${shQuote(repo)}` : ''
  const again = retry ? ` 뒤 ${retry} --run ${NEW_RUN}` : ''
  return `orca orchestration run-create --objective "<목표 한 문장>" 로 Run 을 만들고 ${orchWord()} loop start --run ${NEW_RUN}${at}${again}`
}

export function missingRun(repo: string | null, retry: string): string[] {
  const known = repo ? registeredRuns(repo).map((entry) => entry.run) : []
  const lines: string[] = []
  if (known.length > 0) lines.push(`이 저장소 루프에 등록된 Run(${known.join(', ')}) 가운데 이 세션의 Run 이 있으면 그 Run 으로 다시 부른다: ${retry} --run ${known[0]}`)
  lines.push(`답을 받을 Run 이 없으면 만들고 루프에 묶는다: ${createSteps(repo, retry)}`)
  return lines
}

export function ownerNotice(repo: string, owner: string, title: string, body: string, callerHasRun: boolean): string {
  if (callerHasRun && registeredRuns(repo).length > 0) return `${orchWord()} request send --to ${shQuote(repo)} --title ${shQuote(title)} --body ${shQuote(body)}`
  return `orca orchestration send --to ${shQuote(`run:${owner}`)} --type status --subject ${shQuote(title)} --body ${shQuote(body)}`
}
