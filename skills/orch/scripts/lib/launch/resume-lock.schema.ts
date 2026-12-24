// store/workers/resume/<dispatch>/lock 의 형식. 읽고 쓰는 곳은 lib/launch/resume-lock.ts 다.
// 낡은 잠금을 회수하는 실행이 같은 폴더에 잡는 `reclaim` 파일도 형식이 같고, terminal 은 늘 null 이다.
// 정리(cleanup/steps/finished-state.ts)와 상태 옮기기(lib/layout/move-check.ts)는 아래 함수를 쓰지 않고 따로 읽는다.
// 정리는 형식이 깨진 잠금의 폴더를 남기고, 상태 옮기기는 JSON 이 깨진 잠금을 쥔 프로세스가 있는 것으로 본다.
import { objectOr } from "../../core/json.ts"

export const STORED = {
  path: "store/workers/resume/<dispatch>/lock",
  summary: "끝난 dispatch 의 세션을 다시 여는 일을 한 번에 하나만 하게 하는 잠금이며 이어 띄우기와 후속 지시가 함께 쓴다.",
  cleanup: "이어 띄우기나 후속 지시가 끝나면 지운다. 실패하거나 죽은 실행이 남긴 잠금은 다음 실행이 회수하거나 폴더째 휴지통으로 옮긴다. 폴더째 옮기는 때는 `request.json` 과 같다.",
}

export type ResumeLock = {
  // 쥔 프로세스의 pid
  pid: number
  // 쥔 프로세스의 시작 시각(epoch ms). pid 를 다시 받은 다른 프로세스를 주인으로 보지 않는 데 쓴다.
  // 옛 버전의 잠금에는 없다. 그때는 startedAt 보다 늦게 시작한 프로세스를 다른 프로세스로 본다(lib/owner-lock.ts 의 holderAlive)
  origin?: number
  // 잠금을 만든 시각(ISO 8601 UTC)
  startedAt: string
  // 이 실행이 연 새 터미널. 열기 전에는 null 이고, 같은 세션을 이미 돌던 터미널에 이으면 그 터미널로 바꾼다. 실행이 끝나도 이 터미널이 열려 있는 동안 잠금이 듣는다
  terminal: string | null
}

// 객체가 아니면 빈 객체라 주인과 터미널이 없는 잠금이다. 칸의 종류는 확인하지 않으므로 읽는 쪽이 본다
export function parseResumeLock(value: unknown): Partial<ResumeLock> {
  return objectOr(value)
}
