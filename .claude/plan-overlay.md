# plan 오버레이: fos-skills

plan 과 문서 검사(spec, technical-design, pr-review, docs-audit)가 읽는 이 저장소의 값이다. 값의 뜻과 받는 인자는 [plan 의 monorepo.md 「오버레이가 지정하는 경로 값」](../skills/plan/references/monorepo.md#오버레이가-지정하는-경로-값)이 소유한다.

## 저장소 배치

| 값 | 값 |
| --- | --- |
| ADR 색인 생성 | 한다 |
| 기능 폴더 배치 | `영역` |
| 기능 영역 | `docs/feature-areas.json` |

「ADR 폴더」(`docs/adr`)와 「ADR 대체 배치」(`superseded/` 폴더)는 기본값을 쓴다.

기능 폴더는 `docs/features/<영역>/<기능>/` 이다. 영역 이름은 [기능 영역 목록](../docs/feature-areas.json)이 원본이다.
