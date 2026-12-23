# 저장소 공통 지침 조각 기술 설계

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | [동기화 명령](../../../../skills/orch/scripts/fragments/sync.ts)이 등록한 표지 사이를 비교하고 적용한다. |
| REQ2 | doctor 와 반영 명령이 [같은 검사기](../../../../skills/orch/scripts/lib/setup/shared-fragments.ts)를 사용한다. |
| REQ3 | `code-review` 원본으로 fos-skills 의 리뷰 절을 채운다. 등급은 [봇 리뷰 검사](../../../../skills/orch/scripts/lib/review/review-bot.ts)와 대조한다. |
| REQ4 | 저장소별 내용은 표지 밖에 둔다. 메인 세션은 작업할 워크트리에서 변경을 확인하고 평소 절차대로 PR 을 연다. |

## 책임과 경계

원본은 읽는 코드와 함께 배포한다. 같은 orch 번들을 쓰면 네트워크 조회 없이 같은 사본을 만들 수 있다. 원본 배치와 기존 공통 지시서 명령의 관계는 `orch fragments --help`가 설명한다.

## 인터페이스와 데이터

표지 형식, 반영 명령과 doctor 출력은 `orch fragments --help`를 따른다.

## 실패와 일관성

반영 명령은 워크트리별 잠금을 잡고 파일을 다시 읽는다. 검증과 반영 순서는 [동기화 명령의 머리 주석](../../../../skills/orch/scripts/fragments/sync.ts)을 참고한다.

## 검증 전략

여러 조각의 반영, 표지 손상, 워크트리 격리와 doctor 는 [조각 테스트](../../../../skills/orch/scripts/lib/setup/shared-fragments.spec.ts)로 확인한다. 실제 워크트리의 doctor 확인과 독립 검토 결과는 [구현 PR](https://github.com/jon890/fos-skills/pull/694)에 남겼다.

## 결정

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 명령과 표지 | `orch fragments sync` 와 시작, 끝 표지를 사용한다 | 작성자 | 기존 목록 항목의 예외 처리와 문서 범위 교체의 책임이 다르다 |
| DECISION2 | 반영 대상 | 현재 Git 워크트리의 루트 `AGENTS.md` 와 표지가 든 추적 Markdown 을 사용한다 | 작성자 | 지침을 `AGENTS.md` 에서 다른 문서로 옮겨도 조각이 검사되어야 한다. 전체를 읽어도 0.1초 안팎이다. 워크트리 안만 봐 주 checkout 을 건드리지 않는다 |
| DECISION3 | 원본 조회 | 현재 orch 번들의 `fragments/` 를 읽는다 | 작성자 | 원본과 읽는 코드가 함께 배포되고 GitHub 접속 없이 비교할 수 있다 |
| DECISION4 | 리뷰 기준의 조각 수와 제목 단계 | `code-review` 조각 하나에 모으고, 조각 안의 제목은 `###` 부터 쓴다 | 작성자 | 이미 표지를 붙인 저장소는 표지를 더하지 않고 받는다. `AGENTS.md` 의 `## Code Review Rules` 안에 넣은 저장소에서 조각이 그 절을 끊지 않는다 |
