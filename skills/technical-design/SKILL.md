---
name: technical-design
description: |
  확인한 기능 스펙을 실제 코드와 대조해 모듈 책임, 데이터 소유권, 상호작용과 검증 전략을 설계한다.
  "기술 설계", "아키텍처 설계", "모듈 경계", "스펙을 어떻게 구현할지 설계" 요청이나 spec 다음 단계에 쓴다.
  사용자 동작은 spec, PR 작업 분해는 plan, 구현은 implementation 이 맡는다.
metadata:
  version: "0.5.0"
---

# technical-design

**목표: 요구사항을 구현할 구조와 책임을 정해, plan 이 중요한 기술 결정을 추측하지 않게 한다.**

입력은 사용자가 확인한 스펙, 관련 코드와 기존 공유 계약·ADR 이다. 저장소 지침과 `.claude/technical-design-overlay.md` 를 찾는 순서는 [설정 탐색](../plan/references/monorepo.md)이 정한다.
같은 기능의 후속 PR 은 기존 설계를 재사용한다. 영향받는 결정만 고치고 그 부분의 검토를 다시 받는다.

## 워크플로우 개요

| 단계 | 이름 | 통과 조건 | reference |
| --- | --- | --- | --- |
| 1 | 경로 읽기 | 요구사항 ID 마다 호출·데이터 변경 경로를 읽었고, 기존 경계를 재사용할지 바꿀지 적었다 | [`ownership-boundaries.md`](references/ownership-boundaries.md) |
| 2 | 설계 | 아래 항목마다 설계나 「해당 없음과 이유」 가 있다 | [`document-ownership.md`](../spec/references/document-ownership.md) |
| 3 | 원칙 대조 | 기존 원칙·공유 계약·ADR 과 대조한 결과와 선택 이유가 설계에 있다 | [`adr-rules.md`](references/adr-rules.md) |
| 4 | 결정 분류 | 사용자가 정할 결정은 spec 으로 반환했거나 확인받았고, 나머지는 근거가 적혀 있다 | |
| 5 | 설계 문서 | `design.md` 또는 스펙의 `## 기술 설계` 절이 양식의 필수 절을 채웠다 | [`templates/design.md`](templates/design.md) |
| 6 | 독립 검토와 검사 | 검토자의 발견이 모두 해결됐거나 작은 설계라 검토를 생략했고, 설계 PR 을 열기 전에 검사 명령의 종료 코드가 모두 0 이다 | [`team-spawn.md`](../implementation/references/team-spawn.md) |

## 1. 경로 읽기

새 업무 영역이면 [소유 경계 검토](references/ownership-boundaries.md)의 분리 신호를 대조한다. 신호가 있으면 ADR 초안과 독립 검토를 거쳐 사용자에게 선택을 확인받는다.

## 2. 설계

이번 기능에 필요한 깊이로만 쓴다. 전체 시스템을 다시 설계하지 않는다.
**코드만 읽어서는 알 수 없는 것만 쓴다.** 본문은 4,000자 안팎이다([분량](../spec/references/feature-docs.md#분량)). 타입, 필드, 함수, 파일 목록은 옮기지 않고 원본 파일을 가리킨다. 스펙의 요구와 결정도 다시 쓰지 않고 번호로 참조한다.
스펙에 "설계로 넘길 것" 이 있으면 줄마다 검증 전략의 `확인할 예외` 나 결정으로 옮기고 스펙에서 그 절을 지운다.

- 책임과 경계: 소유 모듈, 데이터 변경 주체, 의존 방향. 새 서비스를 만드는 것이 기본값은 아니다.
- 인터페이스와 데이터: 새로 생기거나 바뀌는 계약과 상태 전이, 원본 스키마 링크. 외부 동작의 의미는 스펙을 참조한다.
- 실패와 일관성: 필요한 트랜잭션·경쟁·재시도·부분 실패·호환과 배포 순서.
- 검증 전략: 요구사항을 어느 경계와 환경에서 검증할지와, 테스트로 확인할 예외 한 줄씩. 테스트 명령과 작업 순서는 plan 이 정한다.
- 도메인 규칙: 스펙이 바꾼 규칙마다 적용 자리(코드, 프롬프트, 설정, 출력 계약)와 값의 원본. 변경이 없으면 쓰지 않는다([단계별 책임](../spec/references/document-ownership.md#단계별-책임)).
- 다른 기능의 규칙 변경: 스펙이 결정 표나 범위로 넘긴 변경마다 고칠 파일(그 기능의 스펙이나 기능 파일, ADR 의 대체·개정 줄, 스키마 문서)을 정한다. 스펙은 이 목록을 갖지 않는다.

## 3. 원칙 대조

다른 기능과 합의해야 할 경계는 여기서 해결한다. 문서 공통화까지 미루지 않는다.
ADR 을 남기거나 대체할 때는 [ADR 규칙](references/adr-rules.md)과 [ADR 양식](templates/adr.md)을 따른다. 작성 예시는 [결정 기록 샘플](references/adr-examples.md)에 있다.
불확실한 핵심은 범위를 정한 작은 실험으로 확인하고, 실험 코드를 제품 코드에 넣지 않는다.

## 4. 결정 분류

- 사용자 동작·권한·보존·호환·운영 비용을 바꿀 결정과 열린 정책 결정은 spec 으로 반환한다.
- 되돌리기 어려운 구조 변경은 대안과 영향을 보이고 사용자에게 확인받는다.
- 기존 관례를 따르는 내부 선택은 작성자가 근거를 남긴다. 승인을 요구하지 않는다.

## 5. 설계 문서

기본은 기능 폴더의 `design.md` 다. 작은 변경은 [설계 템플릿 규칙](../spec/references/feature-docs.md#기술-설계-템플릿)대로 스펙의 `## 기술 설계` 절에 짧게 쓴다.
시스템 공통 흐름 문서가 실제로 필요하면 [flow 기본 양식](templates/system-flow.md), 결과를 쓰는 쪽과의 계약은 [출력 계약 양식](templates/output-contract.md)을 쓴다. 저장소에 양식이 있으면 그것이 우선이다.

## 6. 독립 검토와 검사

**모듈 경계, 데이터 소유, 외부 계약과 저장 형식을 바꾸지 않고 새 ADR 도 없는 설계는 독립 검토를 생략한다(사용자 결정 2026-12-22).** 설계 문서에 `독립 검토: 생략(<이유>)` 한 줄을 적어 다음 단계가 누락과 구분하게 한다. plan 의 critic 이 새 코드의 배치를 다시 본다. 아래 검사 명령은 생략하지 않는다.

그 밖의 설계는 대화를 모르는 검토자에게 스펙·설계·관련 코드만 준다. 에이전트 타입은 이 스킬을 제공한 플러그인 이름에 `:critic` 을 붙인 값이고, 없으면 [팀원 위임 계약](../implementation/references/team-spawn.md)의 대체 경로를 쓴다.
검토 범위는 요구사항의 해결 경로, 소유권, 경계 간 모순, 기존 원칙 위반이다. 계획 판정 형식은 쓰지 않는다.
검토자를 실행할 수 없으면 「독립 검토 미완료」 를 인계에 적는다. 자기 점검으로 통과 처리하지 않는다.

```bash
# cwd: 대상 저장소 루트. PLAN_SKILL_DIR 은 형제 plan 번들이다.
PLAN_SKILL_DIR="$SKILL_DIR/../plan"
node "$PLAN_SKILL_DIR/scripts/check_feature.ts" "$SPEC" --design "$DESIGN" --base "$BASE"
node "$PLAN_SKILL_DIR/scripts/run_doc_checks.ts" --skill technical-design "$SPEC" "$DESIGN"
node "$PLAN_SKILL_DIR/scripts/adr-docs.ts" write-index     # ADR 을 만들거나 대체했고 색인 생성을 켠 저장소만
node "$PLAN_SKILL_DIR/scripts/adr-docs.ts" check --changed-since "$BASE"
```

- `$BASE` 는 [ADR 문서 검사](../plan/references/monorepo.md#adr-문서-검사)가 정한다.
- 하나라도 0 이 아니면 설계 PR 을 열거나 plan 으로 넘기지 않는다. 결정 표의 `누가` 칸처럼 형식이 틀린 설계를 머지하면 다음 plan 단계가 막힌다.
- `run_doc_checks.ts` 는 레포 설정의 「문서 검사 명령」 을 돌린다. 값이 없으면 0 으로 끝난다.
- `adr-docs.ts` 의 `PR 밖 위반:` 아래 줄은 고치지 않는다.
- 이 검사는 형식과 요구사항 연결만 본다. 설계가 적절한지는 독립 검토가 본다.

## 인계와 완료 기준

기존 계약과 충돌하거나 주요 기술 결정이 열려 있으면 plan 으로 넘기지 않는다.
이 스킬을 부른 쪽에 `완료: 기술 설계 | 미완료: 이유`, 스펙/설계 경로, 결정과 근거, 검사·독립 검토 결과(생략했으면 이유), 남은 항목을 회신한다.
결정을 다 닫은 설계의 PR 은 사용자가 다시 읽고 승인하기를 기다리지 않고 머지한다. draft 로 붙잡지 않는다(사용자 결정 2026-11-26).
