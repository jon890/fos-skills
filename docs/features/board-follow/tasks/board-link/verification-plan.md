# 다른 세션 PR 연결 인수 검증 계획

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ5, REQ6 | 첫 미완료가 `기능 technical-design` 인 기능 항목, 원격에 머지된 설계 PR 과 계획을 만들었다 지운 구현 PR | `skills/orch/tests/board-follow.spec.ts` 의 연결 사례를 돌린다 | 다음 틱에 설계 PR 이 붙어 그 줄이 끝나고 `[ask] 기능 implementation 1/1` 이 더해지며, 이어 구현 PR 이 한 차수를 끝낸다. 같은 PR 은 두 번 붙지 않는다 | 임시 git 원격, 가짜 gh | worker | 없음 | PR 전 |
| REQ5, REQ6, REQ8 | 파일 목록과 본문만 든 입력 | `skills/orch/tests/feature-link.spec.ts` 를 돌린다 | 커밋을 합친 구현 PR 은 본문 줄이 있을 때만 implementation, 기술 설계 절만 바꾼 PR 은 technical-design, 계획만 더한 PR 은 skip 이다 | 순수 함수 | worker | 없음 | PR 전 |
| REQ7 | 스펙과 설계를 함께 바꾼 PR | `skills/orch/tests/board-follow.spec.ts` 의 held 사례를 돌린다 | 항목을 고치지 않고 알림 한 번, 같은 PR 로 다시 알리지 않고, ignore 뒤에는 다시 판정하지 않는다 | 임시 git 원격, 가짜 gh, 가짜 전송 | worker | 없음 | PR 전 |
| REQ7, REQ8 | 연결 기록에 held, skipped 하나씩 | `skills/orch/tests/lib-board-events.spec.ts` 를 돌린다 | held 는 ignore 명령과 함께 사건으로 보이고 skipped 는 보이지 않는다 | 임시 보드 | worker | 없음 | PR 전 |
| REQ5, REQ6 | fos-assistant 주 checkout 과 그 보드의 사본 | `node skills/orch/scripts/board/board-follow.ts --dry-run --since <#1268 직전 커밋> --repo <fos-assistant> --board <사본>` 을 돌린다. 사본은 그 기능 항목을 #1268 머지 전 단계(첫 미완료 `기능 technical-design`)로 되돌려 둔다 | `BOARD-FOLLOW <항목> PR #1268 link technical-design -> implementation 1/1` 과 `BOARD-FOLLOW <항목> PR #1277 link implementation ...` 두 줄이 나온다 | 로컬 사본, 읽기 전용 gh | worker | 없음 | PR 전 |
