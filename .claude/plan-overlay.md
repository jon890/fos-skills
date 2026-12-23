# plan 오버레이: fos-skills

plan 과 문서 검사(spec, technical-design, review-fix, docs-audit)가 읽는 이 저장소의 값이다. 값의 뜻과 받는 인자는 [plan 의 monorepo.md 「오버레이가 지정하는 경로 값」](../skills/plan/references/monorepo.md#오버레이가-지정하는-경로-값)이 소유한다.

## 저장소 배치

| 값 | 값 |
| --- | --- |
| ADR 색인 생성 | 한다 |

「ADR 폴더」(`docs/adr`)와 「ADR 대체 배치」(`superseded/` 폴더)는 기본값을 쓴다.

기능 폴더는 `docs/features/<영역>/<기능>/` 이다. 영역은 [기능 문서의 영역](../docs/code-architecture.md#기능-문서의-영역)에서 고른다. 새 ADR 도 `status` 줄 아래에 `- **영역**: `<영역>`` 을 적는다. ADR 색인이 이 값을 보인다.
