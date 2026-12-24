# 머지 직전 검사의 base 합치기 요청 검증 기록

머지 큐가 before-merge 핸들러의 종료 코드 11 을 "base 를 합치고 다시 확인하라" 로 따르는지 구현 PR 에서 확인한 기록이다. 요구사항 전부와 스펙 결정 셋을 테스트로 확인했고 모두 통과했다.

- 원본: [스펙](spec.md), [설계](design.md). 표의 REQ 와 DECISION 은 스펙의 번호다.
- 계획: PR 하나라 설계의 "검증 전략" 을 그대로 계획으로 썼다. 따로 계획 폴더를 두지 않았다.
- 환경: 임시 저장소, 가짜 gh, 임시 상태 폴더. 실제 GitHub 저장소는 쓰지 않았다.
- 테스트 파일은 `skills/orch/scripts` 아래의 지금 자리로 적었다.

## 요구사항별 인수 검증

| 요구사항 | 절차 | 기대한 결과. 모두 통과 |
| --- | --- | --- |
| REQ1 | before-merge 핸들러가 이유를 찍고 11 로 끝난다 | 결과 `update`, `HOOK-UPDATE before-merge <이유>` 줄, `hooks.jsonl` 에 `result: update` |
| REQ2 | 첫 호출 11, 둘째 0 인 핸들러로 큐를 건다 | 보류 없이 MERGED. update-branch 1번, before-merge 2번. 새 HEAD 로 머지 |
| REQ2 | 같은 핸들러에 머지 전 명령(`PR:명령`)을 붙인다 | `PR:명령` 은 합친 새 HEAD 에서 한 번만 돈다 |
| REQ2 | 필수 체크 이름 없이, 합친 HEAD 에 체크가 늦게 붙는다 | `CI 체크가 하나도 없다` 로 멈추지 않고 기다려 머지한다 |
| REQ3 | update-branch 가 충돌로 실패한다 | `CONFLICT 1 update-branch 가 충돌로 실패했다`, `QUEUE-CONFLICT`, 뒤 PR 머지 |
| REQ4 | 늘 11 인 핸들러 | update-branch 3번 뒤 한도 줄 둘이 나오고 보류한다. 기록 파일에 그 HEAD 가 있다 |
| REQ4 | 기록 파일을 쓰지 못하게 막는다 | 경고 한 줄, 보류는 그대로 |
| REQ5 | REQ2 를 큐 옵션 다섯 가지로 돌린다 | 다섯 경로 모두 같은 결과 |
| REQ6 | before-merge 의 0, 10, 12 | 0 pass, 10 reject, 12 fail. 기존 머지 큐 테스트도 모두 통과 |
| REQ6 | before-cleanup, verify-merged, after-merge 의 11 | `HOOK-FAIL <이벤트> 11` |
| REQ7 | 머리 주석과 안내 문서를 설계와 대조한다. 문서 검사와 한국어 검사도 돌린다 | 합치기 요청의 값과 큐의 동작이 있다 |
| REQ8 | 한도 보류 기록이 있는 PR 로 루프 한 틱. HEAD 가 같다 | 큐를 걸지 않고, update-branch 도 worker 지시도 없다. 대기 줄이 남는다 |
| REQ8 | 같은 기록에서 HEAD 가 다르다 | 다시 판정해 건다 |
| DECISION7 | 앞지르기 시도 중인 뒤 PR 의 핸들러가 11 | `2 앞지르지 않는다: 훅이 base 합치기를 요청했다`, 제 차례에 머지 |
| DECISION8 | 뒤처지지 않은 PR 에 11 | update-branch 없이 `STOP 1 합치기 요청을 받았지만 base(main) 보다 뒤처지지 않았다: <이유>` |
| DECISION10 | 앞지르기를 허용한 큐의 차례 PR 에 11 | 미루지 않고 그 자리에서 기다려 차례대로 머지 |
| 머지 뒤 정리 | 기록에 그 PR 과 다른 PR 항목이 있는 채로 머지 | 그 PR 항목만 지워진다 |

- **REQ1, REQ6** 은 `lib/coordinator/events.spec.ts`, **REQ2~REQ5** 와 결정 셋은 `queue/merge-queue.spec.ts` 의 "before-merge 의 base 합치기 요청" 에서 확인했다.
- **REQ2 의 체크 대기**: 이 수정을 되돌리면 테스트가 실패하는 것도 확인했다.
- **REQ4 의 한도 줄**: `HOOK-UPDATE-LIMIT 1 <HEAD>` 와 `STOP 1 HOOK-UPDATE 한도(3번)를 넘었다: <이유>` 다. 짧은 출력에도 두 줄이 남는다.
- **REQ5 의 옵션**: 없음, `--continue-on-hold`, `--stop-on-hold`, `--require-up-to-date`, `--up-to-date-when overlap`.
- **REQ7 의 대상**: `events.ts` 와 `queue/merge_queue.ts` 의 머리 주석, 핸들러 안내의 "실패 줄 읽기", `docs/data-schema.md`, 그때의 `docs/flow.md` "갈래" 표.
  - `docs/flow.md` 의 그 표는 뒤에 없어졌다. 지금은 [이벤트 문서](../../orch/orch-events/flow.md#before-merge-의-base-합치기-요청)가 안내한다.
- **REQ8** 은 `loop/orch-loop-auto-merge.spec.ts`, `loop/orch-loop-refresh.spec.ts`, `core/merge-readiness.spec.ts` 에서 확인했다.
  - 대기 줄은 `AUTO-MERGE-WAIT #1 base 합치기 요청 한도로 보류한 HEAD` 와 `REFRESH-WAIT … 한도로 보류했다` 다.

## 남은 확인

실제 GitHub 저장소에서의 확인은 개인 저장소 B 가 before-merge 핸들러를 11 을 내게 고친 뒤 그쪽 머지 로그에 `HOOK-UPDATE` 와 `MERGED` 가 이어 나오는지로 본다. 이 저장소의 PR 범위 밖이다.
