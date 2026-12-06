# 설계: 머지 전 검사의 통합 테스트 기록 확인

스펙: [spec.md](spec.md)

## 모듈과 책임

| 자리 | 맡는 일 |
| --- | --- |
| `skills/orch/scripts/core/integration-evidence.ts` | 설정 규칙 읽기(`integrationRules`), 바뀐 파일에서 모듈과 명령 찾기(`integrationNeeds`), PR 본문 판정(`integrationProblems`). 파일과 gh 를 읽지 않는 순수 함수다 |
| `skills/orch/scripts/queue/steps/gate.ts` | 규칙이 있을 때만 바뀐 파일을 REST(`pulls/<n>/files`, 끝까지)로 읽고 판정을 이유(`evidence`)와 생략 줄(notes)로 돌려준다. 머지 전 검사와 머지 큐가 함께 쓴다 |
| `skills/orch/scripts/queue/gate.ts` | 판정 줄과 이유 줄 뒤에 생략 줄을 낸다 |
| `skills/orch/scripts/queue/steps/merge.ts` | 머지 직전 판정을 통과한 PR 의 생략 줄을 `경고: <PR> 통합 테스트 생략 <모듈>: <이유>` 로 낸다(짧은 출력은 `WARN …`) |
| `skills/orch/templates/spec-common.md` | worker 가 명령을 돌리고 기록 줄을 적는 규칙(`orch-rule: integration-evidence`) |
| `skills/orch/scripts/lib/common-rules.ts` | `integration-evidence` 표지를 조건부로 둔다. 규칙이 없는 저장소의 공통 지시서에 표지가 없어도 spec-lint 가 알리지 않는다 |

## 설정

키는 `queue.integration_tests` 다. 머지 전 검사만 읽고 머지 큐 옵션으로 바꾸지 않는다(`QUEUE_GATE_KEYS`).
머지 전 검사가 `queue` 절의 기본값을 이미 읽어, 새 최상위 절을 만들지 않았다.

```json
{
  "queue": {
    "integration_tests": [
      {
        "paths": "modules/<모듈>/src/main/**",
        "command": "./gradlew :<모듈>:integrationTest",
        "modules": ["api", "batch"]
      }
    ]
  }
}
```

- `paths` 는 glob 문자열이나 목록이다. glob 마다 모듈 자리 `<모듈>` 이 꼭 하나 있고, 경로 조각 하나(`[^/]+`)에 맞는다.
- `**` 는 `/` 를 넘는 아무 글자, `*` 는 조각 안의 아무 글자, `?` 는 조각 안의 한 글자다. 경로 전체가 맞아야 한다.
- `command` 의 `<모듈>` 은 모듈 이름으로 바뀐다. 모듈 자리가 없는 명령도 받는다(모듈마다 같은 명령).
- `modules` 는 선택 항목이다. 지정하면 `paths` 에서 찾은 모듈 이름이 목록에 정확히 일치할 때만 그 규칙을 적용한다. 각 이름에 슬래시나 공백을 쓸 수 없고, 목록에는 이름이 하나 이상 있어야 한다.
- `modules` 를 생략한 규칙은 `paths` 에 맞는 모든 모듈에 적용한다. 첫 통합 테스트를 추가하거나 마지막 테스트를 없애면 저장소 설정의 목록도 고친다.
- 머지 전 검사와 `orch doctor` 를 실행하는 환경의 플러그인을 먼저 갱신한 뒤 저장소 설정에 `modules` 를 추가한다. 이전 버전은 이 키를 설정 오류로 처리한다.
- 모듈 자리 표기는 스펙 예시와 같은 `<모듈>` 하나로 정했다. 영문 표기를 함께 받으면 같은 뜻의 표기가 둘이 된다.
- 꼴이 틀리면 `ConfigError` 다. `orch doctor` 는 설정 검사표(`core/config-schema.ts`)로 같은 판정을 `INVALID-CONFIG` 로 알린다.
- `orch doctor` 는 Git 이 추적하는 파일을 읽어, 해당 규칙의 `paths` 에 맞는 파일이 없는 목록 항목을 `INTEGRATION-MODULE-NOT-FOUND` 로 알린다. 모듈 이름의 오타나 이름 변경을 확인할 수 있고, 이 경고는 종료 코드에 영향을 주지 않는다.

## 기록 줄

PR 본문의 코드 블록과 HTML 주석 밖만 읽는다. 코드 블록의 닫는 줄은 여는 줄과 같은 글자로 그 길이 이상이고 뒤에 글이 없어야 한다.

| 줄 | 자리 | 꼴 |
| --- | --- | --- |
| 통과 기록 | "검증" 절(`*`, `_` 를 뺀 제목 글이 `검증` 으로 시작하는 Markdown `#` 제목부터 같거나 높은 단계 제목 앞까지. 밑줄 제목은 받지 않는다) | `통합 테스트 통과: <모듈> \| <명령> \| <40자리 커밋>` |
| 생략 | 본문 어디든 | `통합 테스트 생략: <모듈> <이유>` |

- 두 줄 모두 앞에 목록 표시(`- `, `* `, `+ `, `1. `, `1) `, 체크박스 `[ ] `, `[x] `)를 붙여도 된다. 칸 양끝의 백틱은 벗긴다.
- 명령은 규칙의 명령에 모듈을 넣은 글자와 같아야 한다. 같은 모듈에 규칙이 둘이면 명령마다 기록이 필요하다.
- 커밋은 40자리다. 짧은 해시는 받지 않고 `통합 테스트 기록의 커밋이 40자리가 아니다: <모듈>` 로 알린다.
- 커밋 칸 뒤에 설명을 붙이지 않는다. "검증" 절에서 `통합 테스트 통과:` 로 시작하지만 꼴이 틀린 줄은 기록으로 읽지 않는다. 기록이 없는 모듈이 있으면 그 줄마다 `통합 테스트 기록 형식이 틀렸다: <줄>` 을 함께 알린다.
- 이유가 빈 생략 줄은 생략으로 보지 않는다.

## 바뀐 파일

바뀐 파일은 REST(`pulls/<n>/files`)로 페이지 끝까지 읽는다. `gh pr view` 의 `files` 는 100개까지라 쓰지 않는다.
이름을 바꾼 파일은 옛 경로(`previous_filename`)도 본다. 모듈 A 에서 B 로 옮기면 두 경로 각각에 규칙을 적용한다.
REST 가 3000개에서 잘리면 `git -c core.quotepath=off diff --name-status -M origin/<base>...<head>` 로 전체를 읽는다. 구하지 못하면 잘린 목록으로 통과시키지 않는다.

## 커밋 확인

기록의 커밋이 지금 PR head 와 같으면 통과다.
다르면 예외를 받는다: 그 커밋 뒤의 커밋이 모두 base 쪽만 들여온 merge 커밋, 이 PR 계획 폴더만 지운 커밋, 규칙의 `paths` 밖 파일만 바꾼 커밋 가운데 하나다(`baseMergesOnly` 에 규칙을 넘긴 판정, `planDeletionOnly`).
`paths` 밖인지는 바뀐 파일 하나하나를 `integrationNeeds` 에 넣어 필요한 모듈이 없는지로 본다. 이름을 바꾼 파일은 옛 경로와 새 경로를 함께 본다. `modules` 목록 밖 모듈의 경로도 `paths` 밖으로 본다.
머지 큐와 상주 루프가 `update-branch` 로 head 를 바꾸거나, 리뷰 반영이 문서만 고칠 때마다 worker 가 다시 돌리지 않게 하려는 것이다. 스펙 DECISION2 를 따른다.

## 출력

| 경우 | 머지 전 검사 | 머지 큐 |
| --- | --- | --- |
| 기록 없음 | `GATE-FAIL` 아래 `  통합 테스트 기록 없음: <모듈> (<명령>)` | 같은 이유로 worker 에게 보류(`evidence` 종류) |
| 꼴이 틀린 기록 줄 | 기록 없음 줄 뒤에 `  통합 테스트 기록 형식이 틀렸다: <줄>` | 같음 |
| 커밋이 40자리가 아님 | `  통합 테스트 기록의 커밋이 40자리가 아니다: <모듈>` | 같음 |
| 커밋이 다름 | `  통합 테스트 기록이 head 가 아니다: <모듈>` | 같음 |
| 생략 | 판정 줄과 이유 줄 뒤에 `통합 테스트 생략 <모듈>: <이유>` | `경고: <PR> 통합 테스트 생략 <모듈>: <이유>` |
| 바뀐 파일 조회 실패 | `  통합 테스트 대상 파일 조회 실패` | 일반 보류(`lookup`) |
| 규칙 없음 | 지금과 같다. 바뀐 파일을 읽지 않는다 | 지금과 같다 |

## 검증

- `skills/orch/tests/core-integration-evidence.spec.ts`: 규칙 형식, 규칙별 모듈 목록, 기록과 생략 줄 확인.
- `skills/orch/tests/queue-gate-integration.spec.ts`: 가짜 gh 로 머지 전 검사와 머지 큐가 목록에 든 모듈의 기록을 확인하는지, 생략 이유를 보이는지, 규칙이 없으면 바뀐 파일을 읽지 않는지 본다.
