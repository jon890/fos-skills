# 문서마다 담을 것과 가독성 검사

4단계(가독성)에서 읽는다.
원본과의 대조는 [`sources.md`](sources.md) 가 갖고, 한국어 표현은 [`korean-core.md`](../../../../export-only-skills/korean-check/references/korean-core.md) 를 따른다.

## 문서마다 담을 것

| 문서 | 독자 | 담는 것 | 담지 않는 것과 옮길 곳 |
| --- | --- | --- | --- |
| 루트 `README.md` | 이 저장소를 처음 보는 사람 | 한 줄 소개와 작업 현황 그림, 할 수 있는 일, 설치 명령, 써 보기 전에 볼 조건, 흐름 그림과 단계 한 줄씩, 스킬 표, 갱신 명령, 기여 | 단계별 기준과 문서 배치는 `docs/features/repo/feature-development/flow.md`, 테스트 옵션·저장소 구조·버전 규칙은 `docs/contributing.md`, 스킬 사용법은 스킬 README |
| `docs/code-architecture.md` | 새 파일을 둘 자리를 찾는 사람 | 폴더마다 넣는 것, 새 파일을 둘 자리, import 방향, 이름과 옮기면 안 되는 자리, 기능 문서의 영역 | 파일 하나의 역할은 그 파일의 머리 주석, 실행과 검사 방법은 `docs/contributing.md`, 저장 형식은 `docs/data-schema.md` |
| `docs/contributing.md` | 이 저장소를 고치는 사람 | 테스트 명령과 옵션, 스크립트를 쓰는 법, 공용 도구, 스킬을 더할 때 고칠 곳, 스킬 README 규칙, 버전과 변경 이력 | 스킬을 쓰는 법 |
| `docs/flow.md` | 흐름 문서를 찾는 사람 | 흐름 이름, 언제 읽는지 한 줄, 링크 | 흐름의 내용은 `docs/features/<영역>/<기능>/flow.md` |
| `docs/features/<영역>/<기능>/flow.md` | 그 흐름을 자세히 보려는 사람 | 흐름 하나의 그림, 순서, 상황별 동작 | 파일 배치는 `docs/code-architecture.md`, 요구사항과 설계는 같은 폴더의 스펙과 설계 |
| 스킬 README, 보드 README | 그 스킬을 처음 쓰는 사람 | `docs/contributing.md` 「스킬 README」 의 절 | 판정 규칙, 조회 한도, 저장 형식은 그 스킬의 `references/` |

README 의 절 뼈대는 사용자 결정 2026-12-27 이다. 이 구성이 2026-11-20 결정의 뼈대를 대신한다.
`check-drift.ts` 의 `checkReadmeOutline` 이 절 이름, 순서, `###` 하위 절을 자동으로 본다.
뼈대를 바꿔야 할 것 같으면 고치지 않고 PR 본문 「따로 볼 것」 에 적는다.

## 고치는 규칙

- **새 사실은 README 에 절을 더하지 않고 위 표의 「옮길 곳」 에 둔다.** README 에는 링크 한 줄만 둔다. README 가 다시 길어지면 처음 보는 사람이 핵심을 찾지 못한다.
- **한 문단에 한 가지만 담는다.** 명령 옵션, 도구 버전, 동시 수처럼 세부가 셋 이상 한 문단에 모이면 표나 목록으로 나눈다.
- **옮길 때 지우지 않는다.** 옮긴 뒤 그 절을 가리키던 곳을 고친다. 아래 명령이 찾는다.

```bash
# cwd: 저장소 루트. TITLE 은 옮긴 절 제목이다
TITLE="버전과 변경 이력"
git grep -nE "README( 의)? [「\"]$TITLE" -- ':!docs/features'
```

`docs/features/` 의 스펙과 설계는 그때의 기록이라 고치지 않는다. `flow.md` 는 지금 동작을 적은 문서라 `'docs/features/*/*/flow.md'` 로 한 번 더 찾아 고친다. 팀으로 내보내는 스킬의 문서는 팀 저장소에서도 뜻이 통하게 `fos-skills 저장소 docs/contributing.md` 처럼 저장소 이름을 붙인다.

## 검사

고친 Markdown 파일마다 돈다.

```bash
# cwd: 저장소 루트. DOC 은 고친 파일이다
DOC="README.md"
node export-only-skills/korean-check/scripts/check-readability.ts "$DOC"
node export-only-skills/korean-check/scripts/check.ts "$DOC"
```

- 둘 다 0 이어야 한다. 종료 코드를 바꾸지 않는 경고(NEST, SECT)도 고친다.
- 스크립트가 못 보는 분량과 나누는 방식은 아래 "나누는 기준" 으로 판정한다. 이 저장소의 설명 문서는 훑어 찾는 긴 문서다.

## 나누는 기준

- 한 단락이나 목록에 항목이 셋 이상이면 하위 목록으로 나눈다.
- 한 단락이 여러 주제를 담으면 제목, 목록, 표 중 가장 작은 구조로 나눈다.
- 항목이 셋 이상이고 모두 같은 속성을 가지면 표로 바꾼다. 속성이 항목마다 다르면 들여쓰기로 둔다.
- 표와 본문, 요약에서 같은 사실을 되풀이하지 않는다.
- 독자가 판단하거나 행동하는 데 필요하지 않은 내부 세부는 뺀다.
- 링크 없는 관련 목록을 두지 않는다. 정보보다 제목과 강조가 많으면 구조를 줄인다.
