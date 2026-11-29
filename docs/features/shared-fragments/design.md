# 저장소 공통 지침 조각 기술 설계

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | orch 번들이 이름별 Markdown 원본을 제공한다. `orch fragments sync` 는 루트 `AGENTS.md` 에 등록한 표지 사이를 비교하고 적용한다. |
| REQ2 | doctor 와 반영 명령이 같은 검사 함수를 사용한다. doctor 는 결과를 읽고 낡은 위치와 확인 명령을 출력한다. |
| REQ3 | `code-review` 원본으로 fos-skills 의 리뷰 절을 채운다. 등급은 [봇 리뷰 검사](../../../skills/orch/scripts/lib/review-bot.ts)와 대조한다. |
| REQ4 | 저장소별 내용은 표지 밖에 둔다. 메인 세션은 작업할 워크트리에서 변경을 확인하고 평소 절차대로 PR 을 연다. |

## 책임과 경계

원본은 [orch 의 조각 폴더](../../../skills/orch/fragments/)에 이름별 Markdown 파일로 둔다. 저장소가 사본에 이름을 등록하면 현재 실행 중인 orch 번들의 같은 이름 원본을 사용한다. 원본 갱신을 전파하려면 새 번들을 설치한다.

조각은 여러 이름을 지원하며 첫 버전의 대상 문서는 현재 Git 워크트리 루트의 `AGENTS.md` 다. `orch spec sync-common` 은 공통 worker 지시서의 목록 항목을 찾고 자리표시자와 `keep` 을 해석한다. 문서 조각은 시작과 끝을 명시해 여러 문단이나 표까지 복사한다. 줄 바깥에 저장소 지침을 보관할 수 있어 조각에는 `keep` 예외가 필요 없다. 두 명령의 비교 정책은 따로 두고 파일을 원자적으로 바꾸는 함수는 함께 쓴다.

## 인터페이스와 데이터

표지는 들여쓰기 없이 한 줄씩 적는다. 이름은 영문 소문자로 시작하며 소문자, 숫자, 하이픈을 쓴다.

```markdown
## Code Review Rules

<!-- orch-fragment: code-review begin -->
<!-- orch-fragment: code-review end -->

### 특히 볼 것

저장소가 확인할 내용을 적는다.
```

`orch fragments sync` 는 낡은 조각별 차이를 보여 준다. `orch fragments sync --apply` 는 그 교체 내용만 대상 워크트리에 저장한다. 기본 대상은 현재 워크트리이고 `--repo DIR` 로 명시할 수 있다. 출력은 `FRAGMENT-PREVIEW`, `FRAGMENT-APPLIED`, `FRAGMENT-OK`, `FRAGMENT-SKIP` 중 상태를 표시한다. 적용 후 일치 상태에서 다시 실행하면 파일을 쓰지 않는다.

doctor 는 조각별로 `FRAGMENT-OK` 또는 `FRAGMENT-STALE` 과 `AGENTS.md` 의 줄 번호를 출력한다. 낡은 조각이 있으면 `orch fragments sync` 로 차이를 확인하라고 알린다. 표지를 도입하지 않은 저장소에는 조각 판정 줄이 나오지 않는다.

## 실패와 일관성

표지 짝과 이름을 모두 검사한 뒤 적용한다. 짝 누락, 중첩, 중복, 원본을 읽을 수 없는 조각은 `FRAGMENT-INVALID` 로 알린다. 동기화 명령은 오류에서 종료 코드 2 를 반환하고 파일을 그대로 둔다. doctor 의 조각 판정은 알림이며 기존 종료 코드에 영향을 주지 않는다.

일반 파일의 표지 사이만 바꾸고 기존 줄바꿈과 파일 권한을 보존한다. 코드 블록의 표지 예시는 건너뛴다. 완료한 문서를 같은 폴더에서 원자적으로 교체하며, 적용 명령이 겹치면 파일을 잠그고 다시 읽는다.

## 검증 전략

`node scripts/run-tests.ts skills/orch/tests/shared-fragments.spec.ts` 로 여러 조각, 미리보기, 손상된 표지, 줄바꿈과 표지 밖 보존, 워크트리 격리, doctor 를 확인한다. 실제 fos-skills 워크트리에서도 적용과 doctor 의 일치 출력을 확인한다.

## 결정

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 명령과 표지 | `orch fragments sync` 와 시작·끝 표지를 사용한다 | 작성자 | 기존 목록 항목의 예외 처리와 문서 범위 교체의 책임이 다르다 |
| DECISION2 | 반영 대상 | 현재 Git 워크트리의 루트 `AGENTS.md` 를 사용한다 | 작성자 | Codex 가 읽는 문서이며 PR 브랜치에서 주 checkout 을 건드리는 실수를 막는다 |
| DECISION3 | 원본 조회 | 현재 orch 번들의 `fragments/` 를 읽는다 | 작성자 | 원본과 읽는 코드가 함께 배포되고 GitHub 접속 없이 비교할 수 있다 |

## 저장소 도입 순서

fos-skills 에서 반영과 doctor 를 먼저 확인한다. 머지 뒤 새 orch 번들을 설치하고 코디네이터가 요청이 시작된 fos-home-infra 메인 세션에 도입을 맡긴다. 그 PR 에서 공통 문구와 운영 확인 항목을 대조한 뒤 나머지 저장소 메인 세션에 같은 방식으로 맡긴다.

요청에는 「Code Review Rules」 절의 기존 공통 문구를 표지로 교체하고, 저장소별 항목은 표지 아래에 옮기거나 보존하라고 적는다. 각 세션은 작업 브랜치에서 `orch fragments sync` 와 `orch fragments sync --apply` 를 차례대로 실행한다. diff 와 `orch doctor` 의 일치 결과를 자기 저장소 PR 에 남긴다.

| 저장소 | 「특히 볼 것」에 둘 내용 |
| --- | --- |
| fos-home-infra | 현재 절의 비밀값, 운영 쓰기, 되돌리기 항목을 유지한다. |
| fos-assistant | 홈서버 운영 정보는 위치와 정보 종류만 보고한다. 리뷰 프롬프트에 있는 저장소 확인 항목과 등급 텍스트를 대조한다. |
| fos-accountbook | 현재 절의 가족 권한, 토큰, 금액 계산, Server Action 경계, 테스트, 의존성 항목을 유지한다. 비밀값은 위치와 종류만 보고한다. |
| gersang-lab | 원작 게임 파일과 계정 보호, 원작 일치 검증 근거, 저장소 코드 규칙을 유지한다. |
| fos-agents | 개인 값, 환경 식별자, 환경 변수 파일의 공개 여부와 리뷰 프롬프트의 저장소별 확인 항목을 살핀다. |
| fos-blog | GitHub 문서 동기화, DB 캐시 갱신, Markdown 렌더링의 회귀를 살핀다. |
