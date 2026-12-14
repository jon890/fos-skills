// script-server.ts 로 진입점 main 을 같은 프로세스에서 다시 부를 때, 실제 실행이면 프로세스마다 새로 정해질 값을 호출마다 다시 정한다.
// 진입 신호(ORCH_CONTEXT, ORCH_OUTPUT)는 모듈 로드 때 읽고, orch 앞 낱말은 PATH 별로 프로세스 안에 기억한다.
// 머지 전 판정이 한 실행에서만 기억하는 회신 확인과 한도 판정도 비운다
import { takeEntrySignals } from '../../scripts/lib/bundle.ts'
import { forgetOrchWords } from '../../scripts/lib/commands.ts'
import { forgetRunMemo } from '../../scripts/lib/pr/merge-readiness.ts'

export function resetEntry(): void {
  takeEntrySignals()
  forgetOrchWords()
  forgetRunMemo()
}
