// store/notices/merged-notified.json 의 형식. 읽고 쓰는 곳은 loop/steps/merged.ts 의 "머지 알림" 과 "머지 뒤 커밋" 이다.
import { objectOr } from "../../core/json.ts"

export const STORED = {
  path: "store/notices/merged-notified.json",
  summary: "열린 PR 목록에서 사라진 내 PR 마다 worker 에게 머지를 알린 결과와, 머지한 뒤 같은 브랜치에 올라온 커밋을 알린 결과를 적어 다시 알리지 않게 한다.",
  cleanup: "명령이 지우지 않는다. 지우면 `WAITING` 으로 기다리던 PR 의 머지 알림을 잃고, 이미 알린 머지 뒤 커밋을 다시 알릴 수 있다.",
}

export type MergedNotified = {
  // PR 번호마다 `<결과> <적은 시각(ISO 8601 UTC)>`. 마무리(finish-pr)가 돈 PR 은 마무리가 알리므로 적지 않는다. 결과는 아래와 같다.
  //   MERGED <dispatch> 종료 코드 <n>    worker 에게 보냈다. 처음 보내다 실패한 것도 적어 틱마다 다시 보내지 않는다
  //   MERGED 살아 있는 dispatch 없음     알릴 worker 가 없다
  //   <GitHub 의 PR 상태>                머지되지 않고 닫혔다(CLOSED)
  //   OPEN                               목록에서 빠졌는데 한 시간 넘게 열린 PR 로 읽혀 그만 봤다. 목록에 다시 나오면 지운다
  //   WAITING ...                        아직 끝내지 못했다. 이 머리로 시작하는 PR 만 다음 틱에 다시 본다. 뒤의 글은 아래 가운데 하나다
  //     마무리                           큐가 머지를 확인하거나 대기를 끝낼 때까지 기다린다
  //     PR 조회, 워크트리 목록, worker 목록   그것을 읽지 못했다
  //     OPEN                             목록에서 빠졌는데 열린 PR 로 읽혔다. 뒤의 시각은 처음 본 때이고, 기다리는 동안 고치지 않는다
  //     <dispatch>                       worker 가 한도 화면이나 선택 창에 있어 보내지 않았다
  //     <dispatch> 종료 코드 <n>         그렇게 기다리다 다시 보냈지만 전송 오류(5)가 났거나, 보내기를 시작하기 전에 시한이 끝났다(124)
  //
  // unsure:<PR>   `<Run> <dispatch> <까닭> <적은 시각>`. 머지 알림이 worker 에게 갔는지 모른다는 말을 그 Run 에 아직 보내지 못했다. 보내면 지운다.
  //               까닭은 `종료 코드 4` 나 `시간 초과` 같은 글이고(lib/pr/conflicts.ts 의 lostReason), 없는 옛 기록은 `종료 코드 4` 다
  //
  // 아래 두 머리가 붙은 열쇠는 머지 뒤 커밋을 찾는 기록이다. 적고 72시간(merged.ts 의 LATE_MS)이 지나면 루프가 지운다.
  //   head:<PR>   `<머지한 HEAD> <브랜치> <적은 시각>`. 머지 알림이 PR 을 조회할 때 적는다. 머지 큐가 머지했으면 검증 기록의 merge 사건도 함께 본다
  //   late:<PR>   `<확인한 끝 커밋> <적은 시각>`. 머지한 뒤 그 브랜치에서 이 커밋까지 확인했다. 새 커밋이 있었으면 알린 뒤에 적는다. 끝 커밋이 다르면 다시 본다
  [key: string]: string
}

// 객체가 아니면 빈 기록이다. 값은 확인하지 않으므로 읽는 쪽이 String 으로 바꿔 본다
export function parseMergedNotified(value: unknown): MergedNotified {
  return objectOr(value)
}
