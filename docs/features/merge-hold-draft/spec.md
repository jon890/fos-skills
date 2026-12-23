# Draft PR로 머지 보류

확인: 2026-12-23

## 목표

사람이 거는 머지 보류를 GitHub의 Draft 상태로 표시해, PR에서 보류 상태를 바로 확인할 수 있게 한다. 독립 인수 검증이 끝나기 전의 보류는 [검증 보류 스펙](../verify-before-merge/spec.md)이 정한다.

## 범위

PR 본문, 작업 지시서, 보드 항목에 쓰던 머지 보류 줄을 Draft로 전환한다. 보류 중 검사, 리뷰, 알림과 기존 PR의 전환도 다룬다. GitHub 브랜치 보호와 기존 필수 검사 및 리뷰의 통과 기준 변경은 범위 밖이다.

## 요구사항과 인수 조건

| ID | 요구사항 | 관측할 인수 조건 |
| --- | --- | --- |
| REQ1 | Draft PR의 머지를 막는다 | 준비 조건이 통과한 Draft PR은 머지 전 검사에서 `GATE-OK`와 `HOLD`가 나온다. 머지 큐는 `GATE-HOLD`로 멈추고, 루프는 자동 머지를 시도하지 않는다 |
| REQ2 | 사람이 거는 머지 보류의 기준을 Draft로 통일한다 | 전환을 마친 뒤 Ready PR의 본문, 지시서, 보드에 옛 줄만 있어도 그 줄 때문에 머지 판단이 멈추지 않는다 |
| REQ3 | Draft에서도 CI와 Codex 리뷰를 진행할 수 있다 | fos-skills와 fos-assistant의 Draft PR을 열거나 커밋을 올리면 기존 PR CI가 실행된다. 루프는 Codex 리뷰 요청을 설정한 저장소의 Draft PR에도 요청한다. 리뷰가 끝나지 않으면 Ready 전환 뒤 기존 절차로 받고, 이미 받은 유효한 리뷰는 기존 기준으로 인정한다 |
| REQ4 | 필요한 검증을 마치고 권한이 있는 사람이 Ready로 전환한다 | 지시서에 전환 권한과 보류를 풀 조건이 모두 적힌 worker는 그 조건의 충족 근거를 확인한 뒤 바꾼다. 그 밖에는 코디네이터가 근거를 확인한 뒤 바꾼다. 권한이나 근거가 부족하면 Draft로 남는다 |
| REQ5 | Draft PR은 기준 브랜치를 자동으로 합치지 않는다 | 기준 브랜치에 새 커밋이 생겨도 루프가 Draft PR을 자동으로 최신화하지 않는다. Ready 이후에는 기존 최신화 조건을 적용한다 |
| REQ6 | 기존 PR에서 보류가 풀리는 공백 없이 전환한다 | fos-assistant 담당자에게 영향받는 PR 번호와 새 흐름을 전달한다. 계속 보류할 열린 PR을 Draft로 바꾸고, 나머지는 보류 해제가 확인된 뒤 새 버전을 적용한다 |
| REQ7 | 보류 전용 검사 실패 알림 예외를 없앤다 | Draft 여부와 관계없이 옛 설정에서 지정한 검사 실패도 기존 실패 알림 절차를 따른다. 옛 설정이 남아 있으면 폐기 안내가 나오고 orch는 계속 동작한다 |

## 결정

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 머지 보류 수단 | PR 본문, 작업 지시서, 보드의 머지 보류 줄을 없애고, 사람이 거는 보류는 GitHub의 Draft 상태로 통일한다. 독립 인수 검증이 필요한 PR은 [검증 보류](../verify-before-merge/spec.md)가 Draft와 별개로 막는다 | 사용자 2026-12-23 | 2026-12-16 조사에서 실제 사용은 fos-assistant의 PR 본문에만 있었다. 2026-12-16에는 보류 수단을 Draft 하나로 정했다. Draft로는 검증한 커밋과 결과를 알 수 없어 검증 보류를 추가했다 |
| DECISION2 | 기존 PR 전환 | fos-assistant에 대상과 새 흐름을 알리고, 계속 보류할 PR의 Draft 전환을 확인한 뒤 본문 보류를 읽지 않는 버전을 적용한다 | 사용자 2026-12-16 | 옛 줄에만 기대는 Ready PR이 먼저 머지 후보가 되는 일을 막는다 |
| DECISION3 | Ready 전환 권한 | 지시서가 권한과 조건을 명시한 worker 또는 코디네이터가 보류를 풀 근거를 확인하고 전환한다 | 사용자 2026-12-16 | 독립 검증이나 사용자 확인이 조건이면 그 결과를 받아야 한다 |
| DECISION4 | Draft에서 Codex 리뷰 | 루프가 Draft에서도 요청하고, 완료되지 않으면 Ready 뒤 기존 절차로 받는다 | 사용자 2026-12-16 | 공개 Draft PR에서 [리뷰 요청](https://github.com/LeoBorcherding/llama.cpp/pull/34#issuecomment-7743669173) 뒤 Ready 전환 없이 [Codex 리뷰](https://github.com/LeoBorcherding/llama.cpp/pull/34#pullrequestreview-6356612055)가 달렸다. 두 대상 저장소에서 Draft 요청이 완료된 기록은 확인되지 않았다 |
| DECISION5 | Draft의 CI와 기준 브랜치 최신화 | PR을 열거나 커밋을 올릴 때 CI를 돌리고 Draft의 자동 최신화는 건너뛴다 | 작성자 | [fos-skills Draft CI 기록](https://github.com/jon890/fos-skills/pull/572/checks)과 [fos-assistant Draft CI 기록](https://github.com/jon890/fos-assistant/pull/951/checks)이 있다. 두 저장소의 CI는 Ready 전환만으로 다시 시작하지 않으며, 기존 자동 최신화도 Draft를 건너뛴다 |
| DECISION6 | Draft 중 보류 전용 검사 실패 알림 | 예외 설정을 폐기한다. 옛 값이 남으면 폐기 안내를 하고 계속 실행한다 | 사용자 2026-12-16 | Draft가 머지를 막으므로 별도 검사 실패를 숨길 이유가 없다 |

## 도메인 규칙 변경

도메인 규칙 변경 없음: GitHub PR을 다루는 orch 운영 규칙 변경이다. [머지 판단 스펙](../merge-readiness/spec.md)의 보류 조건은 Draft 기준으로 갱신한다.
