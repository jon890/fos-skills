# 질문 전달 인수 검증 계획

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ18 | 사람 없는 인스턴스만 후보인 분배 설정, 스펙 확인 전 기능, 읽지 못하는 지시서, `unattended` 키가 있는 머신 설정 | `node --test --test-name-pattern "사람 없는" skills/orch/tests/core-distribute.spec.ts skills/orch/tests/distribute-tick-receive.spec.ts` | `DISTRIBUTED` 로 넘기고 `needs-decision` 줄이 없다. 설정 문제 알림이 없다. 되돌아온 기능은 `received` | 로컬 node 테스트 | worker | 없음 | PR 전 |
| REQ12 | 넘긴 맥과 받은 원격의 두 상태 폴더, 가짜 orca CLI | `node --test skills/orch/tests/relay-flow.spec.ts` | `RELAY-SENT` → 맥 `RELAY-QUESTION` 과 카드 → `RELAY-ANSWERED` → 원격 적용과 가짜 `worker send` 한 번. 되물음은 같은 번호 rev 2. 결정 블록 5개, 주소 없는 confirm, 받은 기록 없는 항목은 거절, 빠진 답 줄은 `MISSING` | 로컬 node 테스트, 가짜 orca CLI | worker | 없음 | PR 전 |
| REQ13 | 문서 | `skills/orch/references/unattended.md` 를 읽어 머지 보류 절차를 대조 | 머지 보류가 `orch relay ask` 로 가고 `--return` 안내가 없다 | 문서 대조 | worker | 없음 | PR 전 |
| REQ19 | 메시지 꼴, 등록하지 않은 장치와 다른 인계의 상대 | `node --test skills/orch/tests/core-relay.spec.ts skills/orch/tests/multi-mac-policy.spec.ts` 와 `relay-flow.spec.ts` 의 "건너뛴다" 사례 | 꼴 왕복, 틀린 꼴 null, 모르는 장치와 다른 인계 상대의 메시지에 `HANDOFF-SKIP`, 경계 테스트는 그대로 통과 | 로컬 node 테스트 | worker | 없음 | PR 전 |
| REQ20 | 시계를 바꾼 루프 틱 | `node --test skills/orch/tests/relay-tick.spec.ts` | 30분 다시 보냄, 60분 무응답 단계 표시와 늦은 받음 뒤 되돌림, 맥 답, 닫힘 알림, 가져오기 다시 보냄, 주소 변경 뒤 새 주소, 중복은 카드 하나, 낮은 버전은 `stale`, 정리 뒤 순번 재사용 없음, `RELAY-SAME`, `no-wake` 와 `ENDED` 의 `RELAY-ANSWER` 와 다시 뜬 루프의 재알림, 분배 꺼진 저장소와 GitHub 없는 틱에서도 받음 | 로컬 node 테스트, 가짜 orca CLI | worker | 없음 | PR 전 |
| REQ21 | 비공개 낱말 목록 고정본 | `relay-flow.spec.ts` 의 "비공개 낱말" 사례 | `RELAY-PRIVATE` 와 1, 메시지 없음. `--fallback` 은 고정 문장 notice. 맥의 두 번째 걸림은 `RELAY-ANSWER-BLOCKED` 와 열린 카드 | 로컬 node 테스트 | worker | 없음 | PR 전 |
| REQ22 | 가짜 승인 파일 | `relay-flow.spec.ts` 와 `relay-race.spec.ts` 의 카드와 단계 사례 | 카드 id `relay-<번호>`, 제목 `[원격 mac-b]`, 새 버전은 같은 카드, notice 답 거절, `--via` 에 따른 닫는 이유, 주 Run 변경 뒤 카드 run 이동, 답, 닫힘, 가져오기 뒤 카드 닫힘, 전한 질문은 닫은 질문 기록, 질문 둘이 엇갈려 닫혀도 단계 복원, `시안:` 거절 | 로컬 node 테스트 | worker | 없음 | PR 전 |
| REQ23 | 원격 close 와 맥 답의 엇갈림 | `node --test skills/orch/tests/relay-race.spec.ts` | 먼저 바꾼 쪽만 적용, 가짜 `worker send` 호출 한 번, `already-closed` 와 `RELAY-LATE`, 같은 답 다시 오면 `applied`, `close --by worker` 의 `RELAY-ALREADY-CLOSED`, `by` 별 `RELAY-CLOSED` | 로컬 node 테스트 | worker | 없음 | PR 전 |
| REQ24 | 회신이 끝난 보낸 기록과 열린 장부 줄, 임시 git 저장소 | `node --test skills/orch/tests/handoff-pull.spec.ts` | `--pull` 송신, 장부 줄이 끝났으면 거절, 원격의 질문 닫힘과 되돌림, 비공개 낱말 실패는 한 번만 알리고 이어 가지 않음, push 실패는 다음 `--sync` 가 이어 감, 요청 없는 `--return` 거절, 되돌아온 기능은 `received` | 로컬 node 테스트, 임시 git 저장소 | worker | 없음 | PR 전 |
| REQ12, REQ22 | 준비를 마친 원격 인스턴스 | 넘겨받은 기능의 worker 결정 질문을 맥에서 답한다. 맥 코디네이터 세션을 끈 채 질문을 보내고 30분 뒤 다시 띄운다 | 맥 보드에 카드가 오르고 원격 worker 가 이어 간다. 다시 띄운 뒤 질문이 도착한다 | 실제 원격 인스턴스와 맥의 Orca | 코디네이터 | 배포 뒤 맥과 원격 인스턴스 모두 이 버전이고 준비 목록을 마쳤다 | PR 뒤 |

인수 행은 사례 이름과 기대 출력 줄로 특정한다. 개발 테스트는 각 phase 의 검증 절이 돌린다.
