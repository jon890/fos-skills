---
name: spec
description: |
  사용자를 인터뷰해 제품 결정을 닫고, 목표·범위·요구사항과 인수 조건을 사용자가 확인한 스펙으로 만든다.
  새 동작을 만들거나 기존 동작을 바꾸자는 요청이면 스킬 이름을 말하지 않아도 구현 전에 이 스킬을 먼저 쓴다.
  "스펙을 정하자", "기능 설계해 보자", "이 기능 어떻게 만들지 정하자", "~을 만들자", "~ 기능을 추가하자", "~하게 바꾸자",
  "기능 스펙", "요구사항 정리", "스펙 만들어줘", "인터뷰해 줘", "spec" 요청이 여기 해당한다. 확인받은 스펙 없이 구현을 시작하면 사용자가 정할 것을 에이전트가 대신 정하게 된다.
  사용자에게 보이는 새 동작을 정해야 하는지로 정한다. 기능 없이 도메인 판단 기준의 의미만 바뀌어도 결정 표 하나짜리 작은 스펙으로 쓴다.
  버그 수정, 오타 고침, 정리·삭제(사용자가 정할 결정이 여럿인 구조 개편은 예외), 허용 범위 안의 설정 값 조정, 측정, 문서만 바꾸는 일, 조회와 질문 답변에는 쓰지 않는다. PR 순서와 단위는 이 스킬의 인터뷰가 묻고, 정해진 PR 하나의 작업 분해는 plan 이 맡는다.
metadata:
  version: "0.7.8"
---

# spec

**목표: 기능 하나의 제품 결정이 닫히고 사용자가 확인한 스펙이 남아, technical-design 이 구조와 책임을 설계할 수 있다.**

먼저 [기능 문서와 단계 인계](references/feature-docs.md)를 읽는다.
대상 저장소 지침과 `.claude/spec-overlay.md` 를 읽고, docs 경로는 [plan 의 탐색 규칙](../plan/references/monorepo.md)을 따른다.

- **묻기 전에 읽는다.** 코드와 문서로 답할 수 있는 것은 묻지 않는다. 이미 정한 것을 다시 묻지 않는다.
- **정했다고 넘기지 않는다.** 사용자 동작, 권한, 데이터 보존, 호환, 운영에 관련되는 결정은 작성자가 답을 알아도 사용자에게 확인받는다.
- **사용자가 확인하기 전에는 기술 설계·계획·구현을 시작하지 않는다.**
- **스펙에는 무엇을 왜 하는지만 쓴다.** 지금 동작, 코드 경로, 고칠 문서 목록은 코드가 바뀌면 낡고 technical-design 의 몫이다. 기준은 [「스펙에 담지 않는 것」](references/feature-docs.md#스펙에-담지-않는-것)이다.

## 워크플로우 개요

| 단계 | 이름 | 통과 조건 | reference |
| --- | --- | --- | --- |
| 1 | 탐색 | 관련 코드, 기존 스펙, 공유 계약, 도메인 문서, ADR 을 읽었다. 읽은 근거는 질문과 결정에 쓰고 스펙 본문에 경로로 옮기지 않았다 | |
| 2 | 결정 목록 | 점검 축마다 결정 또는 「해당 없음과 이유」 가 결정 표 초안에 있다. 도메인 규칙을 바꾸면 변경할 규칙과 확정 상태가, 바꾸지 않으면 그 사실이 스펙에 있다 | [`interview.md`](references/interview.md) |
| 3 | 질문 라운드 | 결정 표에서 「누가」 가 `사용자` 인 행이 모두 답을 받았다 | [`interview.md`](references/interview.md) |
| 4 | 모호함 0 판정 | `check_feature.ts --draft`, `run_doc_checks.ts`, `adr-docs.ts check`, korean-check 의 `check.ts --diff` 종료 코드가 0 이고, 독립 검토자의 발견이 모두 결정 표에 반영됐다. 실행하지 못했으면 미완료를 인계에 적었다 | [`interview.md`](references/interview.md) |
| 5 | 사용자 확인 | 사용자가 스펙을 확인했고 스펙 머리에 `확인: YYYY-MM-DD` 줄이 있다. `check_feature.ts`, `run_doc_checks.ts`, `adr-docs.ts check`, korean-check 의 `check.ts --diff` 종료 코드가 0 이다 | |

3~4 에서 새 결정이 나오면 결정 표에 더하고 3으로 돌아간다.
확인 뒤 plan·verify 가 새 사용자 결정을 찾아 되돌려 보내면, 그 결정만 3부터 다시 돌고 확인을 다시 받는다.

작성 전에 [스펙 양식](templates/spec.md)을 읽는다. 양식의 예시는 실제 사용자 결정·확인 날짜가 아니다.
PRD 가 필요하고 기존 양식이 없을 때만 [제품 요구사항 양식](templates/product-requirements.md)을 쓴다.
문서별 책임은 [문서 소유권](references/document-ownership.md)을 따른다.

## 1. 탐색

이번 기능이 관련되는 코드와 문서를 읽는다. 기능의 목표를 사용자 말로 한 문장 적는다.
읽은 코드 경로는 질문의 배경과 결정 근거를 세우는 데 쓰고, 스펙에는 사용자가 보는 동작으로 옮긴다.
여러 기능이 섞여 있으면 나누고 지금 구현할 기능만 상세화한다.

## 2. 결정 목록

[인터뷰 절차](references/interview.md)의 점검 축으로 결정 표를 만든다.
결정마다 `사용자` 가 정할지 `작성자` 가 근거를 남기고 정할지 나눈다. 나누는 기준은 같은 문서가 정한다.
여러 기능이 참조하는 도메인 규칙은 기존 규칙을 RULE ID 로 참조하고, 바꿀 규칙은 스펙의 「도메인 규칙 변경」 표에 적는다. 원본은 [문서 소유권의 「단계별 책임」](references/document-ownership.md#단계별-책임)이다.
결정 상태나 외부 검토가 확인 대기이고 진행 보드 항목이 있으면 [문서 소유권의 「규칙의 결정 상태」](references/document-ownership.md#규칙의-결정-상태) 대로 대기 단계를 더한다. 보드 명령이 없으면 건너뛴다.

정책 결정은 선택 이유와 함께 결정 표에 확정하고, 여러 기능에 걸리면 도메인 문서를 원본으로 정한다. ADR 로 넘기지 않는다. [결정 기록의 단계별 책임](references/document-ownership.md#결정-기록의-단계별-책임)을 따른다.

## 3. 질문 라운드

첫 라운드는 요청을 되짚고 목표와 범위의 빈칸을 열린 질문으로 묻는다.
다음 라운드부터는 결정을 한 번에 최대 4개씩, 선택지와 영향, 권장과 이유를 붙여 묻는다.
사용자에게 보이는 화면이 달라지는 결정은 [화면 시안](references/interview.md#화면-시안을-먼저-보인다)을 먼저 준비한다.
질문 형식, 라운드 상한, 「그만 묻고 진행」 출구는 [인터뷰 절차](references/interview.md)가 정한다.

**사용자에게 직접 묻지 못하는 세션(코디네이터가 띄운 worker)이면** 같은 문서의 「직접 묻지 못할 때」 를 따른다.

## 4. 모호함 0 판정

요구사항과 인수 조건을 쓰고 결정 표를 스펙의 `## 결정` 절에 둔다. 템플릿은 [기능 문서](references/feature-docs.md#스펙-템플릿)에 있다.
그다음 아래 검사를 돌리고, 대화를 모르는 독립 검토자에게 스펙을 읽힌다. 에이전트 타입은 이 스킬을 제공한 플러그인 이름에 `:critic` 을 붙인 값이다. 그 에이전트가 없으면 [팀원 위임 계약](../implementation/references/team-spawn.md)의 대체 경로를 쓴다. 검토자에게 줄 지시는 [인터뷰 절차](references/interview.md)의 독립 검토자 검사 절에 있다.

`$PLAN_SKILL_DIR` 은 이 번들의 형제 `plan` 디렉터리다. cwd 는 대상 저장소 루트이고 `$SPEC` 은 그 루트 기준 상대경로다.

```bash
PLAN_SKILL_DIR="$SKILL_DIR/../plan"
KOREAN_CHECK="${KOREAN_CHECK:-$SKILL_DIR/../korean-check}"   # 형제 폴더에 없으면 플러그인 배치를 본다
[ -d "$KOREAN_CHECK" ] || KOREAN_CHECK="$SKILL_DIR/../../export-only-skills/korean-check"
node "$PLAN_SKILL_DIR/scripts/check_feature.ts" "$SPEC" --draft
node "$PLAN_SKILL_DIR/scripts/run_doc_checks.ts" --skill spec "$SPEC"
node "$PLAN_SKILL_DIR/scripts/adr-docs.ts" check --changed-since "$BASE"
node "$KOREAN_CHECK/scripts/check.ts" --diff "$BASE"
```

`--draft` 는 확인 줄을 요구하지 않는다. 이 검사는 형식만 보고 의미 검토와 사용자 합의를 대신하지 않는다.
`run_doc_checks.ts` 는 레포 설정의 「문서 검사 명령」(예: ADR 링크 규칙을 보는 저장소 문서 검사)을 돌린다. 값이 없으면 건너뛰고 0 으로 끝난다.
저장소 문서 검사를 이 단계에서 돌리지 않으면 구현 phase 커밋에서야 걸려 문서 수정이 구현 커밋에 섞인다.
`adr-docs.ts` 는 깨진 링크·앵커와 링크 없는 ADR 번호를 본다. ADR 폴더 같은 값은 루트 plan 오버레이에서 스스로 읽는다. `$BASE` 를 정하는 법은 [plan 의 monorepo.md 「ADR 문서 검사」](../plan/references/monorepo.md#adr-문서-검사)가 소유한다.
spec 은 ADR 을 쓰지 않으므로 색인은 만들지 않는다. 링크 없는 번호는 후보 경로를 보고 링크를 건다. `PR 밖 위반:` 아래 줄은 고치지 않는다.
`check.ts --diff` 는 이 브랜치에서 더한 Markdown 줄의 금지어와 낫표, 가운뎃점을 본다. 커밋 훅도 같은 규칙으로 막으므로, 사용자에게 보이기 전에 고쳐야 확인받은 문서와 커밋한 문서가 같다.
종료 코드 2 로 korean-check 를 찾지 못했으면 `KOREAN_CHECK` 에 그 스킬 폴더를 주고 다시 돈다. 그래도 없으면 미완료를 인계에 적는다.

## 5. 사용자 확인

스펙 경로와 함께 목표, 범위 밖, 요구사항 표, 결정 표를 메시지 본문에 그대로 보이고 확인을 받는다.
도구 출력은 화면에서 접혀 사용자가 못 볼 수 있어 본문에 넣는다.
dispatch 로 일을 받은 worker 는 [코디네이터를 통해 확인받는다](references/interview.md#직접-묻지-못할-때).
그 밖에 `AI_SDT_APPROVAL_CMD` 가 설정돼 있으면 `content-preview` 의 `references/external-approval.md` 에 따라 `--kind spec` 으로 승인 대기를 올린다.
환경변수가 없으면 지금처럼 채팅으로 확인받는다.
고칠 점이 나오면 고치고 다시 보인다. 확인을 받으면 스펙 제목 아래 `확인: YYYY-MM-DD` 줄을 적고 `--draft` 없이 검사한다.

```bash
PLAN_SKILL_DIR="$SKILL_DIR/../plan"
KOREAN_CHECK="${KOREAN_CHECK:-$SKILL_DIR/../korean-check}"   # 형제 폴더에 없으면 플러그인 배치를 본다
[ -d "$KOREAN_CHECK" ] || KOREAN_CHECK="$SKILL_DIR/../../export-only-skills/korean-check"
node "$PLAN_SKILL_DIR/scripts/check_feature.ts" "$SPEC"
node "$PLAN_SKILL_DIR/scripts/run_doc_checks.ts" --skill spec "$SPEC"
node "$PLAN_SKILL_DIR/scripts/adr-docs.ts" check --changed-since "$BASE"
node "$KOREAN_CHECK/scripts/check.ts" --diff "$BASE"
```

스펙 경로와 결정 요약을 technical-design 이나 이 스킬을 부른 쪽에 넘긴다. 구현은 시작하지 않는다.
결정을 다 닫은 스펙의 PR 은 사용자가 다시 읽고 승인하기를 기다리지 않고 머지한다. draft 로 붙잡지 않는다(사용자 결정 2026-11-26).

## 완료 기준

남은 결정이 있으면 그 결정과 이유를 보고한다. 모든 예외를 미리 설계하려고 범위를 넓히지 않는다.
