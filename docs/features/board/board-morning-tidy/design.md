# 아침 보드 정리 기술 설계 (초안, 미완성)

[스펙](spec.md)의 설계 초안이다. 양식 검사, 독립 검토, 스펙의 "설계로 넘길 것" 이동은 아직 하지 않았다.

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | 하루 표시 파일을 `<orch>/state/` 에 두고 진행 표시 잠금 안에서 검사한다. 날짜는 `lib/records/night-log.ts` 의 `nightDate`(06시)를 쓴다 |
| REQ2 | `orch board sync`, `follow`, `events` 의 판정을 먼저 다시 쓴다. 조회 실패 항목은 그대로 둔다 |
| REQ3 | 코디네이터가 중복 쌍을 고르고, 합치기 명령이 조건(같은 PR 하나나 같은 요청)을 코드로 확인한다 |
| REQ4 | 코디네이터가 묶음을 제안하고 고른 것만 합치기 명령에 넘긴다 |
| REQ5 | `workers` 에 `working` 줄이 있는 항목은 합치기 동작이 거절한다 |
| REQ6 | 거절한 묶음의 항목 id 집합을 상태 파일에 남기고, 후보가 그 부분집합이면 제안 목록에서 뺀다 |
| REQ7 | 정리 전 항목 사본을 기록해 두고, 정리 뒤 값이 그대로인 항목만 되돌린다 |

## 책임과 경계

- `modules/work-board/ops.ts`: 합치기와 되돌리기 동작. 저장은 ADR-044 의 `transact` 하나로 끝내 중간 실패 때 파일이 바뀌지 않게 한다.
- 새 orch 명령: 후보 자료 모으기, 묶음 반영, 되돌리기, 하루 표시. 같은 일인지는 코디네이터가 판단한다.
- 안내: 새 훅을 만들지 않고 `hooks/night-log-morning.ts` 와 창의 `START_PROMPT` 에 단계를 더한다. `orch night morning` 은 밤사이 기록이 없어도 정리 할 일을 알려야 한다.

## 합칠 때 옮길 값 (확인 필요)

- `details`, `next`: 흡수할 항목의 단계를 남길 항목 뒤에 번호를 다시 매겨 붙인다. `checks` 의 `step` 도 함께 바꾼다.
- `pr`, `merged-pr`: 합집합. `auto-undone` 도 합집합.
- `stages`: 항목당 사건마다 번호가 하나라 둘을 담을 수 없다(ADR-033). 옮긴 PR 단계는 줄 끝 `(#N merge)` 꼬리표로 바꾸는 안을 검토해야 한다. 꼬리표가 있으면 마일스톤 갈래를 타지 않는 영향이 있다.
- `workers`: 끝난 줄을 옮기고 줄의 `stages`, `feature-steps`, `todo-steps` 번호를 바꾼다.
- 상태: 정할 것이 있으면 `decide`, 지금 할 일이 있으면 `doing`, 모두 대기면 `wait`.
- 합치기에서 뺄 항목: `working` 줄, `feature`, `request-from`/`request-to`, `handoff`. 중복이면 요청 항목을 남긴다.
- 항목 id 를 참조하는 곳: 승인 카드의 `item`, `state/issues.json`(삭제 전 `noteDeleting`), 배포 뒤 할 일의 `board_item`, 다른 세션 PR 연결 기록. 옮길지 합치기에서 뺄지 정해야 한다.

## 남은 일

- `task`, `task-ref`, `issue`, `claim`, `branch`, `worktree`, `priority`, `progress` 의 처리를 정한다.
- 사람 없는 원격 인스턴스, 제안 상한과 순서, 확인할 예외, 결정 표, PR 나눔을 쓴다.
