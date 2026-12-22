# 흐름

기능 하나를 끝내는 개발 흐름, 플러그인 `fos-skills` 를 설치하고 갱신하고 고치는 동안 확인하는 흐름, orch 의 이벤트 흐름이다.
배치와 경로 참조는 [code-architecture.md](code-architecture.md) 가 소유한다.

## 기능 하나를 끝내는 흐름

![기능의 스펙·설계를 공유하며 PR 별 계획·구현·검증을 반복하는 개발 흐름](images/development-loop.svg)

그림의 원본은 루트 README "흐름" 의 Mermaid 이고, 다시 그리는 방법은 [contributing.md](contributing.md#흐름-그림-다시-그리기) 에 있다.
색의 뜻은 이렇다.

| 색 | 단계 |
| --- | --- |
| 파랑 | 요구사항, 설계, 계획 |
| 초록 | 구현 |
| 주황 | 검증 |
| 청록 | 문서 정리 |
| 보라 | orch 의 전이 |
| 빨강 | 미완료 |

`orch` 가 전체 전이를 조율한다. **인수 검증 계획은 구현 전에 plan 에서 만들고, verify 가 누락을 대조한 뒤 실제로 실행한다.**

| 단계 | 해결하는 것 |
| --- | --- |
| `spec` | 목표, 범위, 사용자 동작, 권한, REQ1 같은 요구사항과 인수 조건 |
| `technical-design` | 모듈 책임, 데이터 소유권, 호출, 상태 변경, 검증 전략 |
| `plan` | PR 하나의 작업, 순서, 변경 파일, 검증 명령 |
| `implementation` | 계획한 구현과 개발 테스트 |
| `verify` | 독립 코드, 문서 리뷰와 실제 경계의 인수 검증 |
| `docs-consolidate` | 기능 문서 정합성과 공통화 후보 |

다음 단계로 넘어갈 조건은 [기능 문서 계약의 「인계」](../skills/spec/references/feature-docs.md#인계)를 따른다.

### 단계를 도는 방식

- 팀 실행은 implementation 의 수행 방식이다. Claude Teams 를 필수로 요구하지 않는다.
- 현재 하네스에 하위 에이전트가 있으면 위임하고, 없으면 구현을 순차 실행한다. 독립 검토를 자기 점검으로 통과 처리하지 않는다.
- 스펙과 설계는 기능 전체가 공유하고, 여러 PR 이면 plan, implementation, verify 를 PR 마다 반복한다.
- 작은 변경의 기술 설계는 기존 구조를 유지하는 근거 몇 줄이면 된다. 기능마다 전체 아키텍처를 다시 짜지 않는다.
- 기능 스펙 하나가 PR 여러 개로 나뉠 수 있다. `plan 하나 = PR 하나` 는 유지하고, 마지막에 기능 전체의 인수 조건을 확인한다.
- 공통 후보는 기능마다 추출하고, 실제 공통화는 관련 기능 묶음이 끝났거나 정리를 요청했을 때 별도 작업으로 한다.
- `orch` 는 이 흐름과 기존 worker, 머지 큐를 연결한다. 별도 스케줄러나 상태 머신을 추가하지 않는다.

의미와 계약을 유지하는 버그 수정, 정리, 허용 범위 안의 설정 값 조정은 짧은 경로를 쓴다.
작은 PR 이나 문서 변경이라도 도메인 판단 의미가 바뀌면 spec 부터 시작한다. 짧은 경로도 수정 확인과 필요한 독립 검토를 거친다.
기준은 [orch 의 기능 루프](../skills/orch/references/feature-loop.md#루프를-쓸지-정한다)에 있다.

spec 은 묻기 전에 코드를 읽는다. 첫 라운드는 열린 질문으로, 이후 결정은 4개씩 선택지와 권장안으로 묻는다.
결정이 닫히면 대화를 모르는 검토자가 빠진 결정을 찾는다. 절차는 [인터뷰 절차](../skills/spec/references/interview.md)에 있다.

### 문서는 기능별로 나눈다

- 새 기능은 `docs/features/<기능>/spec.md` 에 요구사항을, `design.md` 에 기술 설계를 둔다. 작은 변경은 스펙의 기술 설계 절로 충분하다.
- 계획은 같은 기능의 `tasks/<계획>/index.json`, `phase-*.md` 에 나눠 두고 전역 번호나 기능 전체 진행표를 만들지 않는다.
- 기능에 속하지 않는 정리, 이전 작업과 기존 계획은 설정의 최상위 `tasks/` 도 사용할 수 있다.
- 현재 도메인 규칙은 `docs/domain/`, 출력 계약은 `docs/contracts/` 또는 기존 원본이 소유하고 기능 문서는 참조한다.
- ADR 은 선택 이유를 남긴다. 규칙은 spec 에서 확정하고 구현 PR 에서 코드, 문서, 검증 사례에 함께 반영한다.
- 전역 PRD, 흐름, 스키마를 기능마다 함께 고치거나 중앙 진행표에 기록하지 않는다.
- 정확한 API 와 DB 스키마는 저장소의 원본을 참조하고, 문서에는 동작과 설계 이유를 남긴다.
- 기존 문서는 일괄 이동하지 않고 관련 기능을 고칠 때 필요한 부분만 정리한다.

### 결정 기록은 종류와 현재 원본을 구분한다

- ADR 에는 장기 선택의 이유와 기각한 대안, 감당할 비용을 남긴다.
- 새 ADR 은 기술 결정만 담아 `decision-type` 을 architecture, engineering-process 중 하나로 쓰고 보안, 운영 같은 관심사는 선택 태그로 적는다. 제품, 화면, 운영 정책은 spec 결정 표와 도메인 문서가 갖는다.
- 현재 규칙과 정확한 값은 spec, 도메인 문서, 계약, 설정, 절차 문서가 소유하고 ADR 에서 연결한다.
- 정책은 spec, 구조는 technical-design 이 정한다. 장기 절차 결정은 사용자 또는 저장소 지침이 명시한 위임 결정자가 정한다.
- 구현 PR 이 문서와 코드를 함께 고치고 verify 가 대조한다.
- 기존 ADR 의 경로와 식별자는 유지하고 건드리는 영역부터 적용한다. 다른 저장소의 분류 도입은 그 저장소 관례를 확인한 별도 작업으로 진행한다.

[작성 기준](../skills/technical-design/references/adr-rules.md), [종류별 작성 예시](../skills/technical-design/references/adr-examples.md), [단계별 책임](../skills/spec/references/document-ownership.md#결정-기록의-단계별-책임)을 참고한다.

### 문서 양식과 인수 검증 계획

작성 스킬의 `templates/` 에 샘플 양식을 한 벌씩 둔다. [문서별 양식과 소유권](../skills/spec/references/document-ownership.md)을 보고 필요한 양식만 읽는다.
기존 PRD, flow, ADR 양식이 있으면 우선하고, 기존 문서를 일괄 재작성하지 않는다.

인수 검증 계획은 이렇게 다룬다.

- plan 은 개발 테스트와 별도로 인수 검증의 준비 조건, 실행 절차, 기대 결과, 환경, 실행 담당, 시점을 정한다.
- 기본 자리는 계획 폴더의 `verification-plan.md` 이고, 작은 계획은 phase 의 인수 검증 계획 절이다.
- verify 는 스펙, 설계와 대조해 누락을 보완한 뒤 실행하고, 실제 결과와 커밋, 증거를 PR 에 남긴다.
- 계획을 지울 때도 검증 절차와 증거는 남긴다. 기준은 [계획 수명 규칙](../skills/plan/references/plan-lifecycle.md)이 소유한다.

문서마다 소유하는 범위는 이렇다.

- PRD 는 제품 범위, flow 는 공통 상호작용, 기능 spec 과 design 은 상세 요구사항과 설계를 소유한다.
- 이번 기능이 바꾼 공통 사실은 해당 PR 에 맞추고, 반복 표현 공통화는 별도 후보로 남긴다.
- 같은 공유 문서를 바꾸는 worker 는 orch 가 담당을 나누거나 순차 실행한다. 중앙 진행표를 모두 갱신하지 않는다.

### 단계별로 부르는 예

```text
/fos-skills:orch 작업 취소 기능을 스펙부터 구현·검증까지 진행해 줘
/fos-skills:spec 작업 취소 기능을 설계해 보자
/fos-skills:technical-design docs/features/run-cancel/spec.md 의 모듈 책임과 데이터 소유권을 설계해 줘
/fos-skills:plan docs/features/run-cancel/design.md 를 PR 하나의 실행 계획으로 만들어 줘
```

BMAD 의 요구사항 연결, Superpowers 의 스펙, 실행 계획 분리와 설계 승인 머지 전 검사, gstack 의 실제 동작 QA 원칙을 참고했다.
외부 프레임워크 전체를 설치하거나 중첩하지 않는다. [문서와 단계 인계](../skills/spec/references/feature-docs.md)에 상세 규칙이 있다.

### PR 전 검증과 머지, 완료

- 기능 루프는 PR 하나라도 짧은 기술 설계와 계획을 남긴다. 인수 검증 계획은 phase 에 포함할 수 있다.
- PR 전에는 실행 인수 검증과 문서 대조를 마친다.
- 코드 리뷰를 PR 자동 리뷰에 맡겼으면 그 항목은 대기로 PR 을 열고, 실제 리뷰 결과를 받은 뒤 머지한다. 사전에 독립 리뷰를 받았으면 중복하지 않는다.
- 리뷰 봇이 없거나 `review.independent` 를 켠 저장소에서는 orch worker 가 준비됨 전에 작업 맥락을 모르는 하위 에이전트로 [독립 리뷰](../skills/orch/references/independent-review.md)를 한 번 더 받는다. verify 의 리뷰와는 별개다.

PR 본문에 현재 HEAD, 인수 검증, 문서 대조, 독립 리뷰와 해당하는 검증 예외을 자유 형식으로 기록한다.
머지 큐는 이 글로 판정하지 않는다. CI 체크, 설정한 리뷰 조건, 미해결 리뷰 스레드, 충돌, 통합 테스트 기록처럼 이미 있는 사실만 보고, 코디네이터가 실제 증거를 읽는다.

검증 환경과 예외, 기능 완료 시점은 [기능 검증과 완료](../skills/orch/references/feature-loop.md#기능-검증과-완료) 기준을 따른다.

### 작업 취소 기능을 개발한다면

| 단계 | 이 단계가 남기는 것 |
| --- | --- |
| spec | REQ1 소유자만 취소, REQ2 반복 취소 안전, REQ3 취소한 작업은 실행하지 않음 |
| technical-design | 작업 모듈이 상태를 소유하고 취소, 실행 시작은 조건부 갱신. 상태와 이력은 같은 트랜잭션 |
| plan | `tasks/cancel-api/` 의 상태 전이, API, 스케줄러 연결 작업과 검증 명령 |
| implementation | 실제 코드, 개발 테스트, 검증 커밋 |
| verify | 권한 거부, 반복 취소, 취소와 실행의 경쟁을 실제 API/DB/스케줄러 경계에서 확인한 증거 |
| docs-consolidate | 설계 문서 대조와 관련 기능을 비교한 공통 후보 또는 없음 |

## 설치

사람이 터미널에서 시작한다. 이 머신과 사외 머신이 같은 명령을 쓴다.

```bash
claude plugin marketplace add jon890/fos-skills
claude plugin install fos-skills@fos-skills
claude plugin details fos-skills@fos-skills
```

이 설치로 매니페스트의 skills 배열에 등록한 스킬을 받는다.
`content-preview` 와 `korean-check` 는 원본을 `export-only-skills/` 에 두고 이 플러그인의 스킬로도 등록한다([ADR-034](adr/034-export-only-skills-registered.md)).
팀 플러그인도 설치했으면 `content-preview`, `korean-check`, `browser` 는 접두사만 다르게 두 번 보인다.
파일은 이 플러그인의 설치 캐시에도 남으므로 경로로 직접 읽고 실행할 수 있다.

```mermaid
flowchart TD
    A[marketplace add jon890/fos-skills] --> B{등록됐는가}
    B -- 아니오 --> B1[네트워크와 저장소 주소를 확인하고 다시 실행한다]
    B -- 이미 등록됨 --> C
    B -- 예 --> C[plugin install fos-skills@fos-skills]
    C --> D[plugin details fos-skills@fos-skills]
    D --> E{등록한 Skills 가 모두 보이는가}
    E -- 예 --> F[세션을 새로 열어 쓴다]
    E -- 아니오 --> G[plugin.json 의 skills 배열에서 빠진 스킬을 찾는다]
    G --> H[저장소에서 배열을 고쳐 main 에 push 한 뒤 갱신한다]
```

| 상황 | 동작 |
| --- | --- |
| 마켓플레이스가 이미 등록돼 있다 | 등록을 건너뛰고 설치로 간다 |
| 플러그인이 이미 설치돼 있다 | 설치 대신 "갱신" 의 명령을 쓴다 |
| 등록한 스킬이 보이지 않는다 | `skills` 배열과 내보내기 전용 원본 목록을 확인한다. 매니페스트 테스트가 미등록 스킬을 저장소에서 잡는다 |

## 갱신

설치한 쪽은 main 의 최신 버전을 받는다. workflow 가 머지마다 플러그인 버전을 올리고, 변경 이력 조각으로 스킬 버전도 올린다. [버전과 변경 이력](contributing.md#버전과-변경-이력)

```bash
claude plugin marketplace update fos-skills
claude plugin update fos-skills@fos-skills
```

예전 버전 체계의 설치본에서 `0.21.0` 이후 버전으로 처음 옮길 때는 위 명령을 실행하고, 실행 중인 Claude 세션에서 `/reload-plugins` 를 실행한다. 옛 설치본에서 실행 중인 루프는 기존 숫자 순서로 버전을 비교한다. 새 설치 기록을 읽은 루프는 새 번들로 이어간다.

이전 캐시는 실행 중인 세션이 계속 사용할 수 있다. 버전 `1.0.0` 을 다시 쓰기 전에 옛 배포판 캐시와 버전 비교의 전환 규칙을 정리한다.

```mermaid
sequenceDiagram
    participant W as 작업 트리
    participant G as GitHub main
    participant C as 설치 캐시
    participant S as 세션
    W->>G: 커밋하고 PR 을 머지한다
    G->>G: plugin-version workflow 가 스킬 조각과 플러그인 version 을 올린다
    Note over W,G: 머지 전에는 설치한 쪽에 가지 않는다
    C->>G: plugin update fos-skills@fos-skills
    G-->>C: 새 version 의 복사본
    Note over C: 캐시 디렉터리 이름이 새 version 으로 바뀐다
    S->>C: 세션을 새로 열면 새 복사본을 읽는다
```

| 상황 | 동작 |
| --- | --- |
| `already at the latest version` 이 나온다 | main 의 version 이 그대로다. 머지가 끝났는지, `Plugin version` workflow 가 성공했는지 확인한다 |
| 커밋하지 않은 변경이 있다 | 설치본에 가지 않는다. "고치는 동안의 확인" 으로 본다 |
| 갱신한 뒤에도 옛 내용이 보인다 | 열려 있던 세션은 옛 복사본을 읽는다. 세션을 새로 연다 |

## 고치는 동안의 확인

설치본은 main 에 push 한 뒤에만 바뀐다.
고치는 동안에는 작업 트리를 그 세션에만 직접 로드한다.

```bash
claude --plugin-dir "$(git rev-parse --show-toplevel)"
```

```mermaid
flowchart TD
    A[작업 트리에서 스킬을 고친다] --> B[claude --plugin-dir 작업 트리]
    B --> C[스킬을 불러 Base directory 줄을 읽는다]
    C --> D{작업 트리 경로인가}
    D -- 예 --> E[고친 내용으로 동작을 확인한다]
    D -- 캐시 경로 --> F[설치본이 불린 것이다. plugin disable 로 설치본을 끄고 다시 연다]
    E --> G[커밋하고 PR 을 올린다]
    G --> H[머지 뒤 plugin update]
```

`--plugin-dir` 로 연 세션에서는 작업 트리가 `fos-skills@inline` 으로 로드되고 커밋하지 않은 변경도 읽는다.
설치본 `fos-skills@fos-skills` 도 함께 켜져 있다.
같은 이름의 두 플러그인 가운데 어느 쪽 스킬이 불리는지는 세션을 띄워야 확인되고 격리 환경에서 실측하지 못했다.
그래서 스킬을 부른 뒤 본문 앞의 `Base directory for this skill` 줄로 어느 복사본인지 판정한다.

스크립트만 고쳤으면 세션 없이 작업 트리의 스크립트와 테스트를 직접 실행한다.
`~/.claude/scripts/` 의 훅 링크와 `~/.claude/rules/korean-style.md` 는 체크아웃을 가리키므로, 체크아웃에서 고친 내용은 push 하지 않아도 바로 반영된다.

## 링크 설치에서 옮기기

`~/.claude/skills/<이름>` 링크로 쓰던 머신을 플러그인으로 옮기는 순서다.
매니페스트가 main 에 머지된 뒤에 한 번에 진행한다.

```mermaid
flowchart TD
    A[매니페스트가 main 에 있다] --> B[marketplace add 와 plugin install]
    B --> C{details 의 등록한 Skills 가 모두 보이는가}
    C -- 아니오 --> C1[링크를 지우지 않고 멈춘다]
    C -- 예 --> D[저장소 밖의 참조를 찾는다]
    D --> E[전역 지침의 경로를 체크아웃 경로로 고친다]
    E --> F{다른 저장소가 링크 경로를 직접 쓰는가}
    F -- 예 --> G[그 스킬의 링크만 남기고 나머지를 지운다]
    F -- 아니오 --> H[전환 대상 링크를 지운다]
    G --> I[세션을 새로 열어 목록을 확인한다]
    H --> I
```

1. 설치하고 `claude plugin details fos-skills@fos-skills` 가 `.claude-plugin/plugin.json` 의 `skills` 에 등록한 스킬을 모두 보여 주는지 확인한다. 빠진 스킬이 있으면 링크를 지우지 않는다.
2. 저장소 밖에서 링크 경로를 적은 곳을 찾는다.

   ```bash
   grep -rnE '\.claude/skills/' \
     ~/.claude/CLAUDE.md ~/.claude/references ~/.claude/rules
   ```

3. 찾은 경로의 `~/.claude/skills/<스킬>/` 을 `~/personal/fos-skills/skills/<스킬>/` 또는 `~/personal/fos-skills/export-only-skills/<스킬>/` 중 원본이 있는 경로로 고친다. 캐시 경로는 갱신할 때마다 바뀌므로 적지 않는다.
4. 다른 저장소의 스킬이나 오버레이가 `~/.claude/skills/<스킬>/` 아래 파일을 실행하면 그 스킬의 링크는 그 저장소를 고칠 때까지 남긴다. 설명으로만 적은 경로는 링크를 남길 이유가 아니다.
5. 나머지 링크를 지운다. `~/.claude/scripts/` 와 `~/.claude/rules/` 의 링크는 지우지 않는다. 스킬 링크가 아니라 체크아웃 안의 파일을 가리킨다.
6. 세션을 새로 열어 `fos-skills:` 접두사가 붙은 `plugin.json` 에 등록한 스킬이 모두 뜨는지 확인한다.

| 상황 | 동작 |
| --- | --- |
| 설치한 뒤 링크를 지우기 전 | 같은 스킬이 접두사 있는 것과 없는 것으로 둘씩 뜬다. 1번에서 5번까지를 이어서 진행해 이 기간을 짧게 둔다 |
| 링크를 지우기 전에 열어 둔 세션 | 옛 목록을 그대로 쓴다. 세션을 새로 연다 |
| 링크를 먼저 지우고 설치한다 | 설치가 실패하면 스킬이 하나도 없는 상태가 된다. 그래서 설치를 먼저 한다 |
| 4번 때문에 링크가 하나 남는다 | 그 스킬만 둘로 뜬다. 내용은 체크아웃과 설치본이 같은 저장소에서 온 것이다 |

## orch 이벤트

이 절은 orch 개편 뒤의 흐름이다([ADR-009](adr/009-orch-event-handlers.md)).
상주 루프의 자동 머지(`queue.auto_merge`)와 뒤처진 PR 최신화(`pipeline.refresh_slots`)는 구현했다. 문서 PR 바로 머지, `after-queue` 묶기, `ci-missing` 은 아직 내는 코드가 없다. [data-schema.md](data-schema.md) 의 "config.json 에 더하는 절" 이 그 키를 "읽는 코드가 없다" 로 적는다.
이 문서의 그 부분은 설계이고, 지금 동작은 `skills/orch/SKILL.md` 와 `skills/orch/references/` 가 소유한다.
핸들러의 입력과 종료 코드는 [data-schema.md](data-schema.md) 의 "orch 이벤트 핸들러 입력", 코어와 핸들러의 경계는 [code-architecture.md](code-architecture.md) 의 "orch 코어와 핸들러" 가 소유한다.

orch 의 공용 코어는 단계마다 이벤트를 낸다. 저장소에 `.orch/hooks/<이벤트>.ts` 가 있으면 그 시점에 실행하고, 없으면 코어 동작만 한다.

```mermaid
---
config:
  look: handDrawn
---
%%{init: {"theme":"base","themeVariables":{"fontFamily":"'Noto Sans KR', sans-serif","fontSize":"14px","lineColor":"#7A8594","primaryTextColor":"#1D1F23","edgeLabelBackground":"#FFFFFF","clusterBkg":"#FAFAFA"},"flowchart":{"curve":"basis","nodeSpacing":40,"rankSpacing":60,"padding":14}}}%%
flowchart TD
    subgraph W[worker]
        L[before-launch] --> LA[worker-launched]
        LA --> Q[worker-question]
        LA --> D[worker-done]
        LA --> LO[worker-lost]
        LA --> ST[worker-stalled]
    end
    subgraph P[PR 과 CI]
        OPEN[PR 열기] --> CP[ci-passed]
        OPEN --> CF[ci-failed]
        OPEN --> CO[pr-conflict]
    end
    LA --> OPEN
    subgraph M[머지 큐]
        CP --> BM[before-merge] --> VM[verify-merged] --> AM[after-merge]
        AM --> AQ[after-queue]
        AM --> AD[after-deploy]
    end
    subgraph C[정리]
        AD --> BC[before-cleanup] --> AC[after-cleanup]
    end
    subgraph T[상주 루프]
        TK[tick]
        SR[session-resume]
        DP[decision-pending]
    end
    class L,LA,Q,D,LO,ST c1
    class OPEN,CP,CF,CO c2
    class BM,VM,AM,AQ,AD c3
    class BC,AC c4
    class TK,SR,DP c5
    classDef c1 fill:#E8F1FB,stroke:#3B7DD8,stroke-width:1.5px,color:#0B2545
    classDef c2 fill:#E9F7EF,stroke:#2E9E5B,stroke-width:1.5px,color:#0E3B22
    classDef c3 fill:#FFF4E0,stroke:#E09A1A,stroke-width:1.5px,color:#4A3000
    classDef c4 fill:#F3EAFB,stroke:#8E4EC6,stroke-width:1.5px,color:#2E1145
    classDef c5 fill:#FDECEC,stroke:#D64545,stroke-width:1.5px,color:#4A0F0F
    style W fill:#F6FAFE,stroke:#3B7DD8,stroke-dasharray:4 3
    style P fill:#F5FBF7,stroke:#2E9E5B,stroke-dasharray:4 3
    style M fill:#FFFAF0,stroke:#E09A1A,stroke-dasharray:4 3
    style C fill:#FAF5FD,stroke:#8E4EC6,stroke-dasharray:4 3
    style T fill:#FEF6F6,stroke:#D64545,stroke-dasharray:4 3
```

### 이벤트 목록

`거부` 가 예인 이벤트는 핸들러가 다음 동작을 막을 수 있다. `worker-stalled` 의 거부는 넘김이다. 핸들러가 처리하지 않고 코디네이터에게 넘긴다. 코어 동작과 핸들러의 순서는 거부할 수 있는 이벤트면 핸들러가 먼저, 나머지는 코어 동작 뒤다. `after-deploy` 만 예외로 보드 done 앞에 낸다. 옛 업무 완료 명령이 보드 done 앞에 돌던 순서를 지키기 위해서다.

| 이벤트 | 내는 명령 | 시점 | 거부 | 코어 동작 | 핸들러가 맡을 일의 예 |
| --- | --- | --- | --- | --- | --- |
| `before-launch` | `launch-worker` | 워크트리를 만든 뒤, `worker-start` 전 | 예 | 지시서 검사, 허락 줄, deny 규칙 | 저장소의 동시 worker 상한, 준비되지 않은 개발 환경 거부 |
| `worker-launched` | `launch-worker`, `send-to-worker` | 첫 worker 를 띄워 `LAUNCHED` 를 낸 뒤, 또는 후속 dispatch 의 이력과 보드를 갱신한 뒤 | 아니오 | worker 실행 설정과 배정 기록 | 개발 서버 접속 설정을 워크트리에 복사 |
| `worker-question` | `orch-loop` | 기술 question 이나 일반 escalation 을 처음 알릴 때와 다시 알릴 때 | 아니오 | `QUESTION`, `REMINDER` 줄 | 메신저 알림 |
| `decision-pending` | `orch-loop` | 새 사용자 결정 질문이나 보드의 미완료 결정 줄을 찾을 때 | 아니오 | `DECISION-PENDING`, 현재 코디네이터에게 묻기 요청 | 저장소의 결정 요청 전달 |
| `worker-done` | `orch-loop` | `worker_done` 을 받고 완료 근거를 판정한 뒤 | 아니오 | 의심스러운 완료 분리 | 저장소 고유 완료 조건 확인 결과를 출력에 붙인다 |
| `worker-lost` | `orch-loop` | 끊긴 dispatch 를 처음 알릴 때 | 아니오 | `WORKER-LOST` 메시지와 상태 기록 | runner 호스트 상태 확인 |
| `worker-stalled` | `orch-loop` | 등록된 Run 의 살아 있는 dispatch 화면에서 같은 멈춤(`error`, 켜면 `idle`)을 `pipeline.stall_ticks` 의 틱 수만큼 본 때. 핸들러가 0 으로 끝나면 같은 화면이 그 틱 수만큼 더 이어질 때 다시 낸다. 사람이 끊은 화면(`interrupted`)에는 내지 않는다 | 예 | 핸들러가 없으면 `error` 멈춤마다 `pipeline.stall_error_retries` 번까지 `orch worker send` 로 "계속 진행해" 를 보낸다. 상한에 이르렀거나 `error` 가 아니거나 핸들러가 0 이 아니면(거부는 넘김) 그 Run 에 `WORKER-STALLED` 메시지 | 핸들러가 있으면 핸들러가 먼저 돌고 코어 기본은 돌지 않는다. 핸들러는 다시 시도시킬지와 횟수를 달리 정한다 |
| `ci-passed` | `orch-loop` | CI 가 통과한 것을 처음 본 때. `queue.allow_no_checks` 를 켠 저장소에서는 필수 체크 이름이 없고 지금 HEAD 에 체크가 하나도 없을 때도 난다 | 아니오 | 현재 HEAD 의 CI 통과 기록 | 없음 |
| `ci-failed` | `orch-loop` | 체크 하나가 실패한 것을 처음 본 때 | 아니오 | 살아 있는 dispatch 의 worker 에게 알림. Run 에 `CI-FAILED` 메시지 | runner 장애면 다시 실행 |
| `ci-missing` | 발행하는 명령 없음 | 이벤트 이름만 등록돼 있다 | 아니오 | 없음 | 없음 |
| `pr-conflict` | `notify-conflicts`, `orch-loop` | base 와 충돌하는 내 PR 을 (PR, PR HEAD, 충돌 파일) 마다 처음 본 때 | 아니오 | 그 PR 을 만든 worker 에게 base 를 합치라고 보낸다. dispatch 가 끝났으면 남은 터미널에 후속 지시서로 이어 쓴다. 이어 쓰지 못하면 `CONFLICT-ORPHAN` 줄. 새 worker 는 띄우지 않는다 | 없음 |
| `before-merge` | `merge_queue` | PR 마다 머지 직전, HEAD 를 고정한 뒤 | 예 | 머지 조건 확인 | DB 마이그레이션 PR 앞의 백업 |
| `verify-merged` | `merge_queue` | `queue.verify_merged_when` 이 맞는 PR 의 합친 사본을 만든 뒤 | 예 | 사본 생성, HEAD 대조, 사본 삭제 | 사본에서 로컬 CI 실행 |
| `after-merge` | `merge_queue` | PR 하나가 MERGED 인 것을 확인한 뒤 | 아니오 | 원격 브랜치 삭제, 그 브랜치를 base 로 둔 내 PR 의 base 옮기기 | 없음 |
| `after-queue` | `merge_queue` | 큐가 끝나거나 보류나 큐 도중의 설정 오류로 멈춘 뒤, 하나라도 머지했고 핸들러가 있을 때 | 아니오 | 이번 큐에서 머지한 PR 목록을 핸들러에 넘기기 | 로컬 배포. `code_prs` 가 비면 건너뛴다 |
| `after-deploy` | `finish-pr` | 배포 판정과 마지막 PR 판정 뒤, 보드 done 앞. 배포 워크플로가 없으면 정리 직후. `last_of_task` 는 마지막 PR 판정(`!`, `~`, 없으면 `lib/pr/last-pr.ts`)이다. `deploy` 가 `failure` 나 `timeout` 이어도 내고, 그때는 보드 done 을 하지 않는다 | 아니오 | 보드 done | 업무의 마지막 PR 이면 업무 완료 처리 |
| `before-cleanup` | `cleanup-sweep` | 워크트리 하나를 지우기 직전. `--apply` 일 때만 | 예 | 소유와 머지 확인 | 저장소가 남길 워크트리 거부 |
| `after-cleanup` | `cleanup-sweep` | 저장소 하나의 정리(`--apply`)가 끝난 뒤 | 아니오 | 지운 것과 남긴 것 출력 | 저장소 캐시 폴더 정리 |
| `tick` | `orch-loop` | `pipeline.tick_sec` 마다 루프에 등록된 Run 하나에 한 번. 입력의 `run` 이 그 Run 이고, 주 Run 에서만 `primary` 가 true 다 | 아니오 | Run 마다 질문 확인과 정리. 원격 브랜치 정리, 보드 동기화, CI 감시는 틱마다 한 번. 충돌 처리는 `tick` 핸들러 뒤에 한다. 순서는 `orch-loop.ts` 머리 주석의 "틱" 이 소유한다 | 그 Run 의 산출물 정리. 저장소 공유 점검은 `primary` 일 때만 |
| `session-resume` | `orch-doctor --run` | 압축이나 재시작 뒤 코디네이터가 doctor 를 부를 때 | 아니오 | 루프와 대기 생존 확인, 미답변 질문 | 저장소 상태 요약 |

### 운영 공백을 막는 곳

| 공백 | 막는 곳 | 방법 |
| --- | --- | --- |
| 질문, 보고를 놓친다 | Orca 메시지, 상주 루프, doctor | worker 메시지는 Orca 가 직접 깨운다. 루프는 알림을 Run 에 보내고 조회 실패도 WATCH-ERROR 로 알린다. doctor 와 status 가 LOOP-DEAD 를 보이며, 다시 시작한 루프가 멈췄던 시간을 LOOP-RESTARTED 로 보낸다 |
| 미답변 질문이 쌓인다 | `tick`, `worker-question`, `decision-pending` | 600초 넘은 기술 질문 id 묶음이 바뀔 때 UNANSWERED 를 Run 에 보낸다. 사용자 결정은 decision-pending 이 맡는다. 대화 중에도 미루지 않고 실패하면 재시도한다. 닫힌 질문은 재알림에서 뺀다 |
| 원격 브랜치가 쌓인다. 직접 머지한 PR 과 다른 PR 에 합쳐 닫힌 PR 의 브랜치가 남는다 | `after-merge`, `tick` | 머지를 확인한 자리에서 원격 브랜치를 지운다. 틱마다 내 PR 가운데 MERGED 이거나, CLOSED 이고 head 커밋이 base 에 들어간 PR 의 원격 브랜치를 지운다 |
| 저장소의 메인 코디네이터가 루프를 맡는다 | `orch loop start` | 루프는 저장소마다 하나이고 메인 Run 하나가 맡는다. 메인이 있으면 다른 Run 은 등록하지 않고 `orch request send` 로 요청을 보낸다. 메인이 없으면 부른 세션이 넘겨받는다([ADR-035](adr/035-orch-main-coordinator.md), [ADR-027](adr/027-orca-message-wake.md)) |
| 연동 요청을 저장한 뒤 메인 알림이나 보드 반영이 실패한다 | 상주 루프의 요청 단계 | 받는 저장소의 루프가 같은 요청 번호로 다시 처리한다. 송신자는 그 번호나 전송 ID로 상태를 조회한다. [연동 요청 명령](../skills/orch/references/requests.md#연동에서-보내고-조회하기) |
| 마지막 PR 인지 판정하기 전에 보드가 닫힌다 | `finish-pr` | 받은 요청은 열린 상태로 두고 `REQUEST-OPEN` 으로 알려 준다. 결과를 확인한 코디네이터가 요청을 닫는다. [마지막 PR 판정](../skills/orch/references/cleanup.md#마지막-pr-판정) |
| 앞 PR 의 정리 중에 같은 항목의 다음 단계 worker 를 띄운다 | `launch-worker` | 보드 단계가 아직 맞지 않으면 로컬 띄우기를 대기 목록에 넣는다. 자리를 차지하지 않으며, 정리가 끝나면 루프가 다시 확인한다. [띄우기 대기 목록](../skills/orch/references/launch.md) |
| 정리가 다른 세션의 산출물을 옮긴다 | `cleanup-sweep --run`, `handoff-cleanup --run` | `--run` 을 주면 그 Run 의 worker 와 Task 가 쓴 것만 정리한다. Run 에 묶을 수 없는 산출물(큐 로그, 폴더, csv)은 `--run` 없이 사용자가 직접 돌릴 때만 옮긴다 |
| worker 가 모델 오류 화면에서 멈춰 사람이 터미널을 봐야 안다 | `tick`, `worker-stalled` | 틱마다 등록된 Run 이 띄운 살아 있는 worker 의 화면을 판정해 같은 멈춤이 이어지면 이벤트를 낸다. `error` 멈춤은 핸들러가 없으면 코어가 정한 횟수까지 다시 진행시키고, 핸들러가 있으면 핸들러가 맡는다. 상한에 이르렀거나 맡지 못하면 그 Run 의 코디네이터가 `WORKER-STALLED` 로 깨어난다([ADR-013](adr/013-orch-worker-stalled.md)) |
| 머지된 줄 모르는 worker 의 dispatch 가 살아 있어 정리가 그 워크트리를 "살아 있는 worker" 로 계속 건너뛴다 | `finish-pr`, `send-to-worker` | 마무리가 정리 전에 그 PR 워크트리의 살아 있는 worker 에게 머지와 머지 커밋을 알리고, `finish.worker_done_timeout` 동안 dispatch 가 끝나기를 기다린다. 답할 메시지가 없으면 `send-to-worker` 가 새 메시지로 보낸다 |
| 코디네이터가 `!` 를 빠뜨려 배포가 끝나도 업무가 완료되지 않고 보드 항목이 진행 중으로 남는다 | `finish-pr`, `board-sync` | 표시가 없는 PR 은 마무리가 배포 확인 뒤, 보드 동기화가 머지를 본 틱에 업무의 마지막 PR 인지 판정한다([ADR-014](adr/014-orch-auto-last-pr.md)). 판정하지 못하면 중간 PR 이다 |
| 보드 항목의 `pr` 필드가 비어 머지 뒤에도 항목이 진행 중으로 남는다 | `launch-worker`, `orch-loop`, `board-sync`, `finish-pr` | 띄울 때 같은 워크트리의 항목을 이어 쓰고, 준비됨 `worker_done` 과 틱이 브랜치로 `pr` 필드를 채우고, 마무리가 `pr` 필드가 빈 항목을 브랜치나 워크트리 이름으로 찾는다 |
| 다른 세션이나 사람이 머지한 기능 PR 이 그 기능의 보드 단계에 붙지 않는다 | `orch-loop` 의 보드 단계 | 보드 맞추기 다음에 기준 브랜치의 새 머지를 기능 폴더로 찾아, 첫 미완료 기능 단계와 같으면 그 단계에 붙인다. 판정과 되돌리기는 [보드의 기능 항목](../skills/orch/references/board.md#기능-항목)이 소유한다 |
| 기능 이슈와 보드 상태가 어긋난다 | 상주 루프의 이슈 단계 | 이슈를 만들거나 띄우기에서 준비한 이슈를 연결한다. 보드 항목의 완료와 삭제를 보고 이슈를 닫는다. 만들기와 닫기 조건은 [기능 이슈 추적 설계](features/issue-tracking/design.md#이슈를-만드는-때)를 따른다 |
| 답한 결정과 worker 질문이 보드의 결정 필요에 계속 남는다 | `board.ts mark`, 창의 질문 조회 | 답한 줄을 끝내면 줄이 모두 끝난 decide 항목은 done 이 된다. 질문은 그 thread 에 worker 쪽으로 간 메시지가 있으면 답한 것으로 보고, 같은 worker 의 미답변은 가장 최근 것 하나로 센다. 코디네이터 Run 이 보낸 Orca 자동 안내 세 본문은 답으로 세지 않는다([ADR-015](adr/015-board-decide-clear.md)) |
| 충돌 해결, CI 고침, 리뷰 반영 worker 가 보드에 새 항목을 만들고 충돌 지시서가 base 마다 쌓인다 | `launch-worker`, 충돌 처리, `finish-pr` | 지시서의 `중간 과정: PR #N` 줄을 보면 그 PR 의 기존 항목에 한 줄만 남긴다. 충돌 지시서는 PR 마다 `spec-conflict-<PR>.md` 하나이고, 마무리가 머지 뒤 지운다([ADR-042](adr/042-board-intermediate-workers.md)) |
| 충돌한 PR 하나 때문에 머지 큐가 멈춰 머지할 수 있는 뒤 PR 도 머지되지 않는다 | `merge_queue` | 충돌한 PR 은 `CONFLICT` 로 빼고 뒤 PR 을 이어 머지한다. Run 에 `QUEUE-CONFLICT` 메시지를 보낸다. 순서가 있는 PR 은 `--chain` 으로 묶어 앞 PR 이 빠지면 뒤 PR 도 뺀다 |
| 준비된 PR 이 코디네이터가 다른 일을 하는 동안 몇 시간씩 머지되지 않는다. 같은 모듈의 마이그레이션 번호를 PR 끼리 겹쳐 써 두 번째 PR 이 개발 서버 기동을 깨뜨린다 | `orch-loop` 의 `tick` | `queue.auto_merge` 를 켠 저장소에서 틱이 머지할 수 있는 PR 을 골라 `merge-with-finish` 를 건다. 마이그레이션 번호가 base 이하거나 다른 열린 PR 과 같으면 걸지 않고 `MIGRATION-CLASH` 로 알린다([ADR-016](adr/016-orch-auto-merge.md)). 아래 "상주 루프의 자동 머지" |
| ready PR 의 CI 가 머지마다 처음부터 다시 돈다 | 코어 gh 모듈과 가드 shim | base 를 합치는 일(`update-branch`)은 머지 큐가 차례가 온 PR 에, 상주 루프의 최신화가 머지 큐와 같은 판정으로 갱신이 필요한 ready PR 에만 한다. 핸들러의 `gh` 는 `update-branch` 를 거부한다 |
| 머지 큐의 맨 앞 PR 이 막히면 뒤의 머지할 수 있는 PR 이 모두 기다린다 | `merge_queue` | 보류한 PR 은 큐에서 빼고 다음 PR 로 간다(기본. 옛 동작은 `--stop-on-hold`). 차례 PR 이 base 를 합쳐 CI 를 기다리는 동안 겹치지 않고 준비된 뒤 PR 을 먼저 머지한다. worker 가 고쳐야 하는 보류는 그 worker 에게 이유를 보낸다 |
| 공용 경로를 건드린 PR 이 머지마다 차례가 와야 base 를 합치고 CI 를 다시 기다려, PR 마다 CI 한 번씩 줄을 선다 | `orch-loop` 의 `tick`, `merge_queue` | `pipeline.refresh_slots` 를 켠 저장소에서 틱이 뒤처진 PR 에 `update-branch` 를 미리 PR 마다 걸어 CI 를 함께 돌린다. 동시에 도는 수는 그 값까지다. 도는 머지 큐의 차례 PR 과 큐의 앞 PR 과 겹치는 PR 은 건드리지 않는다. 머지 큐는 지금처럼 하나씩 머지하되 차례가 온 PR 이 이미 최신이고 통과했으면 기다리지 않는다([ADR-020](adr/020-orch-loop-refresh.md)) |

### 갈래

| 상황 | 동작 |
| --- | --- |
| 핸들러 파일이 없다 | 코어 동작만 한다. 기록도 남기지 않는다 |
| 모르는 이름의 핸들러 파일이 있다 | `orch-doctor` 가 `UNKNOWN-HOOK <파일>` 로 경고한다. 실행하지 않는다 |
| 거부할 수 있는 이벤트의 핸들러가 거부한다 | `HOOK-REJECT <이벤트> <이유>` 를 내고 그 동작을 하지 않는다. 머지 큐는 그 PR 에서 `STOP` 이다 |
| before-merge 핸들러가 base 합치기를 요청한다(종료 코드 11) | `HOOK-UPDATE before-merge <이유>` 를 낸다. 머지 큐는 보류하지 않고 그 PR 에 base 를 합친 뒤 CI 를 다시 기다려 before-merge 부터 다시 판정한다. 큐를 누가 걸었는지, 큐의 최신화 설정과 관계없이 같다. 큐 실행 하나에서 PR 마다 3번까지 따르고, 넷째 요청이면 `STOP <PR> HOOK-UPDATE 한도(3번)를 넘었다: <이유>` 로 보류하고 그 HEAD 를 `state/hook-update-limit.json` 에 남긴다. 상주 루프는 그 HEAD 를 자동 머지하지도 최신화하지도 않는다. 합칠 때 충돌하면 지금의 충돌 처리와 같다. base 보다 뒤처지지 않았으면 합치지 않고 보류한다. 다른 이벤트의 11 은 실패다 |
| 거부할 수 있는 이벤트의 핸들러가 실패하거나 시간을 넘긴다 | 거부처럼 멈춘다. 줄은 `HOOK-FAIL <이벤트> <종료 코드>` 다. 시간을 넘기면 `HOOK-FAIL <이벤트> timeout`, 잠금을 기다리다 시간을 넘기면 `HOOK-FAIL <이벤트> lock` 이다. 모르는 실패로 머지하거나 지우지 않는다 |
| 알림 이벤트의 핸들러가 실패하거나 시간을 넘긴다 | HOOK-FAIL 을 기록하고 코어 동작을 이어 간다. decision-pending 은 재시도 시각을 기록하고 다시 전달한다. 완료, 끊김 감시는 이미 보낸 메시지와 처리 기록을 보존한다. 거부할 수 있는 이벤트와 종료 코드의 정확한 계약은 `skills/orch/scripts/lib/coordinator/events.ts` 가 소유한다 |
| 같은 저장소의 같은 이벤트가 동시에 난다(PR 여럿의 `after-deploy`) | 이벤트마다 잠금을 잡아 하나씩 실행한다 |
| worker 를 띄운 저장소가 둘 이상이다 | 이벤트는 그 PR 이나 워크트리의 저장소에서 나고, 그 저장소의 핸들러만 돈다 |
| `config.json` 에 삭제한 셸 명령 칸이 있다 | 일반 런타임 명령은 사용법 오류(종료 코드 2)로 멈춘다. `orch-doctor`만 `INVALID-CONFIG`과 종료 코드 1로 알린다. worker와 머지 큐가 끝난 뒤 `orch doctor migrate-hooks --apply` 로 핸들러에 옮긴다 |
| 머지한 브랜치를 base 로 둔 열린 PR 가운데 내 PR 이 아닌 것이 있거나, 그 조회 또는 base 옮기기가 실패한다 | 원격 브랜치를 남기고 `after-merge` 의 `remote_branch_deleted` 를 false 로 낸다 |
| worker 가 `worker_done` 을 보냈는데 PR 이 아직 열려 있다 | 그 worker 터미널을 남긴다. 충돌이나 리뷰 반영을 같은 worker 가 이어 받는다. PR 이 머지되거나 닫히면 정리가 바로 닫는다 |
| 상주 루프가 죽었거나 틱이 멈췄다 | doctor 와 status 가 pid, alive_at 기준으로 LOOP-DEAD 를 보인다. 코디네이터가 루프를 다시 시작하고 다음 틱이 상태를 다시 확인한다. 생존 기준은 `lib/coordinator/loop.ts` 가 소유한다 |
| `notify-conflicts` 와 상주 루프의 충돌 처리가 겹쳐 돈다 | 같은 (PR, PR HEAD, 충돌 파일) 을 두 번 보낼 수 있다. `state/notify-conflicts.json` 에 잠금이 없다. 차례로 돌면 한 번이다 |
| 같은 저장소에 루프를 둘 띄운다 | 둘째 프로세스는 `state/loop.lock` 이나 `state/loop.json` 의 살아 있는 루프 프로세스(명령줄에 `orch-loop` 가 든 pid)를 보고 띄우지 않는다. `--run` 을 줬고 그 Run 이 아직 등록되지 않았으면 등록하고 `LOOP-JOINED` 와 0 으로 끝난다. 이미 등록됐거나 `--run` 이 없으면 `LOOP-RUNNING` 과 4 다. 등록을 모르는 옛 루프면 등록하지 못하고 4 와 안내 줄을 낸다. 부른 터미널이나 도는 루프가 다른 Run 에 묶였거나 루프의 명의를 모르면(`loop.json` 에 `bound_run` 이 없다) 그 Run 의 질문을 읽지 못하므로 띄우지도 합류하지도 않고 `LOOP-START-FENCED <Run> <묶인 Run>` 과 5 다. 부른 터미널이 어떤 Run 에도 묶이지 않았으면 `LOOP-START-UNBOUND <Run>` 과 `orca orchestration run-use --id <Run>` 안내 한 줄, 5 다. 등록된 Run 이 있고 메인이 없는데 부른 터미널이 묶이지 않았으면 `--run` 이 없어도 `LOOP-RUNNING` 대신 `LOOP-START-UNBOUND <주 Run>` 과 같은 안내, 5 다. 두 세션이 거의 동시에 `--start` 해 둘 다 루프를 띄우면 잠금을 먼저 쥔 쪽이 돌고, 진 쪽은 그 루프에 합류해 `LOOP-JOINED` 와 0 으로 끝난다. 새로 뜬 루프는 앞 루프의 `alive_at` 뒤에 쓴 등록을 지우지 않으므로 두 Run 이 함께 등록된다 |
| Run 이 등록된 루프를 `--run` 없이 멈춘다 | 등록이 하나여도 다른 세션의 Run 일 수 있다. `finish.run` 도 없으면 다른 세션의 루프를 끊지 않게 신호를 보내지 않고 `LOOP-STOP-SHARED` 와 1 이다. 자기 Run 만 빼려면 `--stop --run`, 모두 멈추려면 `--stop --all` 이다. 마지막 Run 이 빠지면 루프가 끝난다 |
| 다른 Run 의 세션이 루프를 멈춘다 | `--run` 의 Run 이나 `--all` 의 등록이 부른 세션의 Run(run-current)과 다르거나 세션이 Run 에 묶이지 않았으면 멈추지도 등록을 지우지도 않고 `LOOP-STOP-FOREIGN` 과 5 다. `LOOP-STOP-NOTIFY` 줄의 `request send`(등록이 없는 옛 루프나 Run 없는 세션이면 그 Run 에 바로 보내는 `orca orchestration send`)로 그 Run 에 알린다. 사람이 일부러 멈출 때만 `--force` 다. Run 기록이 없는 루프는 대조하지 않는다 |
| Run 이 살아 있는 루프에 등록되지 않았다 | doctor 와 status 의 미등록 안내를 따라 `orch loop start` 로 등록한다 |

### 머지 뒤 마지막 PR 판정

머지 큐는 PR 마다 마무리를 함께 걸고, 마무리가 배포를 확인한 뒤 업무의 마지막 PR 인지 정한다.
판정 조건은 `skills/orch/scripts/lib/pr/last-pr.ts` 머리 주석이, 표시와 쓰는 때는 `skills/orch/references/cleanup.md` 의 "머지" 가 소유한다.

```mermaid
flowchart TD
    Q[merge-with-finish PR 목록] --> F[PR 마다 finish-pr 시작]
    Q --> MQ[merge_queue 차례대로]
    MQ -->|update-branch 충돌, CONFLICTING| CF[CONFLICT 로 빼고 QUEUE-CONFLICT 알림]
    CF --> CH{묶음 안 뒤 PR}
    CH -->|예| SK[SKIP]
    CH -->|아니오| MQ
    MQ -->|머지| F2[finish-pr: 머지 확인, 정리, 배포 확인]
    F2 --> J{표시}
    J -->|PR!| L[마지막]
    J -->|PR~| M[중간]
    J -->|없음| A{업무 번호, 남은 PR, 남은 지시서}
    A -->|남은 것 없음| L
    A -->|남은 것 있음| M
    A -->|판정 못 함| M
    L --> LD[지시서 삭제, after-deploy last_of_task=true, 보드 done]
    M --> MD[지시서 유지, after-deploy last_of_task=false, 보드 pr 칸 채움]
```

### 상주 루프의 자동 머지

`queue.auto_merge` 가 true 이면 틱이 CI 감시 뒤, 충돌 처리 앞에 한 번 돈다. 대상 조건, 순서, 알림 text 는 `loop/steps/auto-merge.ts` 머리 주석의 "자동 머지" 가,
PR 하나가 준비됐는지의 조건과 대기 문구는 `skills/orch/scripts/core/merge-readiness.ts` 의 조건 표가 소유한다([ADR-037](adr/037-orch-merge-readiness.md)). 체크는 CI 감시의 기록이 아니라 그 틱의 롤업으로 판단한다. 설정 키는 [data-schema.md](data-schema.md) 의 "config.json 에 더하는 절" 이다.

```mermaid
flowchart TD
    T[틱: CI 감시 뒤] --> E{queue.auto_merge}
    E -->|false| X[건너뜀]
    E -->|true| Q{루프가 건 큐}
    Q -->|끝남| END[AUTO-MERGE-END 알림, 기록 비움]
    Q -->|도는 중| X
    END --> P
    Q -->|없음| P{같은 저장소의 머지 큐 프로세스}
    P -->|있음| X
    P -->|없음| C[등록된 Run 의 지시서 브랜치에 든 내 열린 PR]
    C --> R{"조건 표(light) 통과"}
    R -->|아니오| W[AUTO-MERGE-WAIT 로그만. 리뷰 조건이 판정 없음으로 막히면 AUTO-MERGE-NO-REVIEW 를 HEAD 마다 한 번]
    R -->|예| M{마이그레이션}
    M -->|번호가 base 이하거나 다른 열린 PR 이나 다른 브랜치의 예약과 같음| CL[MIGRATION-CLASH 알림, 걸지 않음]
    M -->|더 낮은 번호의 열린 PR 이 큐 밖에 있거나 PR 없는 예약이 있음| B[기다림. blocked_after_sec 를 넘으면 MIGRATION-BLOCKED]
    M -->|백업 규칙 없음| WE[WATCH-ERROR auto-merge, 걸지 않음]
    M -->|없음이나 통과| O[준비 순, 같은 모듈은 번호 순으로 정렬하고 --chain 으로 묶음]
    O --> L[첫 PR 의 Run 의 PR 만 merge-with-finish --run 으로 분리 실행]
    L --> A[PR 마다 AUTO-MERGE-BASIS 로그, AUTO-MERGE 알림, tried 에 기록]
```

| 상황 | 동작 |
| --- | --- |
| 큐가 멈춰 PR 이 열린 채 남았다 | 같은 HEAD 는 다시 걸지 않는다. `AUTO-MERGE-END` 의 끝 줄(`QUEUE-HELD`, `STOP`)로 코디네이터가 이유를 보고 직접 건다. worker 가 push 해 HEAD 가 바뀌면 다시 대상이 된다 |
| 코디네이터가 큐를 따로 걸었다 | 그 큐가 도는 동안에는 걸지 않는다(같은 저장소의 머지 큐 프로세스 검사. 다른 저장소의 큐와 테스트 프로세스는 보지 않는다). 큐가 끝난 뒤에도 열린 PR 은 마무리가 기다리는 중이어도 다시 대상이다. `merge-with-finish` 가 도는 마무리를 그대로 쓴다 |
| PR 이 아직 없는 다른 브랜치가 더 낮은 번호를 예약했다 | 높은 번호 PR 은 걸지 않고 기다린다. 예약과 같은 번호를 더한 PR 은 `MIGRATION-CLASH` 다. 막힘이 길면 `MIGRATION-BLOCKED` 가 막는 브랜치와 재예약 명령을 알린다([ADR-017](adr/017-orch-migration-reserve.md)) |
| 다른 Run 의 낮은 번호 PR 이 이번 큐에서 빠진다 | 그 PR 을 기다리는 같은 모듈의 높은 번호 PR 도 이번 큐에서 뺀다. 남는 집합이 더 바뀌지 않을 때까지 다시 본다 |
| 보드 파일을 읽지 못했다 | 보류 표시를 볼 수 없어 그 틱에는 걸지 않는다 |
| 지시서 폴더나 파일을 읽지 못했다 | 지시서의 보류를 확인할 수 없어 그 틱에는 걸지 않는다 |
| 리뷰 뒤에 커밋이 더해졌거나 리뷰가 결과 없이 실패했다 | 지금 HEAD 의 리뷰 체크(`queue.auto_review.review_checks`) success 나 믿는 봇의 영수증이 없으면 걸지 않고(믿는 봇의 마지막 리뷰에 P1, P2 지적이 없으면 앞 커밋의 영수증도 인정한다. 규칙은 오버레이 문서가 소유한다) `AUTO-MERGE-NO-REVIEW` 로 알린다. 리뷰 댓글의 문구로는 걸지 않는다. 설정 예시는 [orch 오버레이](../skills/orch/references/overlay.md) 의 "자동 머지 리뷰 조건" 이 소유한다 |
| 리뷰 설정(`trusted_bots`, `review_checks`)이 없다 | 기능 PR 인지와 관계없이 어떤 PR 도 걸지 않고 `AUTO-MERGE-WAIT` 에 `자동 머지는 queue.auto_review … 가 필요하다` 를 남긴다. 코디네이터의 직접 머지는 막지 않는다 |
| 루프가 건 큐가 도는 동안 루프가 멈췄다 | 큐는 분리 실행이라 이어 돈다. 다시 뜬 루프는 기록의 pid 로 끝을 보고 `AUTO-MERGE-END` 를 쓴다 |
| 대상 PR 이 여러 Run 의 것이다 | 큐 첫 PR 의 Run 것만 건다. 나머지는 그 큐가 끝난 뒤 다음 틱에 건다 |
| PR 의 리뷰, 스레드, 파일을 읽지 못했다 | 그 PR 만 넘어가고 다른 PR 은 건다. 열린 PR 의 마이그레이션 목록이나 마이그레이션 예약 파일을 읽지 못하면 마이그레이션이 든 PR 만 뺀다. 이유는 `WATCH-ERROR auto-merge` 로 알린다 |
| gh 출력의 파일 행에 `changeType` 이 없다(옛 gh) | 그 파일을 새로 더한 파일로 본다. 이미 있는 마이그레이션을 고친 PR 이 겹침으로 막힐 수 있지만, 겹친 번호를 놓치고 거는 것보다 덜 거는 쪽을 고른다 |
| 마이그레이션 예약 파일에 형식이 틀린 항목이 있다 | 버린 항목의 번호를 놓친 채 걸지 않게, 마이그레이션이 든 PR 을 그 틱에 걸지 않고 `WATCH-ERROR auto-merge` 로 그 수를 알린다. 코디네이터가 `orch queue reserve prune` 을 부르면 그 항목을 빼고 다시 쓴다 |
| 틱의 CI 감시가 필수 체크 규칙을 읽지 못했다 | 옛 판정으로 걸지 않게 그 base 의 PR 은 그 틱에 걸지 않는다 |
| 틱의 열린 PR 조회가 실패했다 | 자동 머지 단계를 건너뛴다. 이유는 `WATCH-ERROR prs` 로 알린다 |

### 마이그레이션 번호 예약

worker 는 마이그레이션 파일을 만들기 전에 `reserve-migration.ts` 로 번호를 받는다. 번호 붙은 ADR 파일도 `--kind adr` 로 같은 흐름을 탄다. 옵션과 출력, 종료 코드는 그 파일의 머리 주석이 소유한다.

```mermaid
---
config:
  look: handDrawn
---
flowchart TD
    W[worker: reserve-migration --module --name] --> Q[잠금 밖: 정리 판정, base 최고, 열린 PR 조회]
    Q -->|base 나 열린 PR 을 읽지 못함| E[LOOKUP-FAIL, 종료 코드 1, 예약하지 않음]
    Q --> L[예약 잠금 잡기]
    L -->|못 잡음| F[LOCK-TIMEOUT, 종료 코드 4]
    L --> P[예약을 다시 읽고 정리 판정 적용]
    P --> S{같은 브랜치와 모듈의 예약}
    S -->|설명이 같고 --again 이 없고 번호가 유효| R[그 예약을 돌려줌 reused]
    S -->|설명만 다름, 예약 하나, 번호 유효| K[번호를 유지하고 설명과 경로만 바꿈]
    S -->|없거나 설명이 같아 --again 이거나 예약이 여럿| N[최대 첫 자리가 14자리 UTC 시각이면 1초 뒤, 아니면 1 을 더함]
    S -->|있지만 base 이하가 됐거나 겹침| N2[새 번호 renewed]
    K --> WR[예약 파일에 쓰고 잠금 풂]
    N --> WR
    N2 --> WR
    R --> O[RESERVED 모듈 V번호 경로]
    WR --> O
    class W,Q,L,P,S step
    class R,K,O keep
    class N,N2,WR next
    class E,F fail
    classDef step fill:#E8F1FB,stroke:#3B7DD8,stroke-width:1.5px,color:#0B2545
    classDef keep fill:#E9F7EF,stroke:#2E9E5B,stroke-width:1.5px,color:#0E3B22
    classDef next fill:#FFF4E0,stroke:#E09A1A,stroke-width:1.5px,color:#4A3000
    classDef fail fill:#FDECEC,stroke:#D64545,stroke-width:1.5px,color:#4A0F0F
```

| 상황 | 동작 |
| --- | --- |
| 두 worker 가 같은 모듈을 동시에 예약한다 | 잠금이 한 번에 하나만 들여보내 서로 다른 번호를 받는다 |
| 예약한 브랜치가 PR 을 열기 전에 버려졌다 | 브랜치가 원격과 로컬에서 사라진 뒤 다음 예약 호출이나 `--prune` 이 지운다. 예약 뒤 24시간 안에는 아직 만들지 않은 브랜치일 수 있어 남긴다. 그때까지 같은 모듈의 높은 번호 PR 은 자동 머지에서 기다린다 |
| 브랜치 이름을 다시 썼다 | 예약 시각 뒤에 머지된 PR 만 세어, 옛 PR 때문에 새 예약을 지우지 않는다 |
| 예약한 PR 이 머지됐는데 로컬 브랜치가 남아 있다 | 머지가 근거라 로컬 브랜치와 관계없이 다음 호출이 지운다. 쌓인 PR 처럼 다른 base 로 머지된 예약이 main 쪽 PR 을 막지 않게 한다 |
| 브랜치가 없다고 판정한 뒤 같은 이름의 브랜치가 다시 생겼다 | 지우기 직전에 로컬 브랜치를 다시 보고 남긴다. 그 사이 다른 worker 가 같은 예약을 재사용했을 수 있다 |
| PR 을 닫았다 다시 열거나 같은 브랜치로 새 PR 을 연다 | 닫힌 PR 은 세지 않고 브랜치가 있는지로 본다. 그 사이 다른 worker 가 불러도 예약이 남는다 |
| 열린 PR 이 조회 상한(200) 이상이다 | 목록이 잘렸을 수 있어 예약하지 않고 `LOOKUP-FAIL` 이다. 자동 머지는 마이그레이션이 든 PR 을 그 틱에 걸지 않는다 |
| 정리 조회(gh, ls-remote)가 실패했다 | 그 예약을 남긴다. 지우면 같은 번호가 다시 나간다 |
| 코디네이터가 띄울 때 번호를 잡는다 | 지시서의 `번호 예약:` 줄마다 `launch-worker` 가 지시서의 브랜치로 예약하고 지시서의 "잡아 준 번호" 블록에 적는다. 아직 브랜치가 없어도 위 24시간 유예로 남는다. worker 가 같은 모듈과 이름으로 다시 부르면 같은 번호를 받는다 |
| ADR 번호를 예약한다 | `adr.dirs` 의 폴더마다 이름을 받는다. 번호 꼴(`030-<설명>.md`, `ADR-B30-<설명>.md`)은 base 최고, 열린 PR 이 더한 ADR, 남은 ADR 예약을 넘는 다음 번호다. 날짜 꼴(`ADR-YYYYMMDD-<설명>.md`)은 결정한 날을 그대로 쓴다. `--date YYYY-MM-DD` 로 그 날을 주고, 없으면 예약한 날의 로컬 날짜다. 같은 날의 다른 설명은 허용하고, 같은 날의 같은 설명은 다음 날로 밀지 않고 거부한다. 예약은 `state/adr-reservations.json` 에 따로 두어 자동 머지가 마이그레이션 번호로 세지 않는다. 마이그레이션 예약 호출은 ADR 예약을 정리하지 않고, `--prune` 은 둘 다 정리한다 |
| 낮은 번호 PR 이 오래 막혀 높은 번호 PR 이 기다린다 | `MIGRATION-BLOCKED` 를 받은 코디네이터가 막는 쪽 worker 에게 `--again` 으로 다시 받게 한다. 루프는 파일 이름을 바꾸지 않는다 |
| 같은 브랜치와 모듈의 예약이 하나이고 설명만 바꿔 `--again` 한다 | 번호가 아직 유효하면 번호를 유지하고 설명과 경로만 바꾼다. 파일을 바꾸려면 `--rename` 을 함께 준다. 예약이 여럿이거나 번호가 무효면 새 번호를 받는다 |
