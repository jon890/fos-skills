# Phase 03. orch config show --all 과 문서

**Execution profile**: standard

## 목표

`orch config show --all [<절>]` 이 `설정 키`, `현재 값`, `기본값`, `재정의 여부`, `설명` 열을 보여 주고, 설정 문서가 전체 목록과 기본값을 CLI 와 참고 파일로 가리키게 한다.

**범위 외**: 정리 후보 적용(다음 PR 의 `orch init`).

## 컨텍스트

**요구사항**: REQ3

**근거 문서**: `docs/features/orch-onboarding/design.md`, `docs/features/orch-config-cli/spec.md`

- 기존 `show`, `get` 은 저장된 값만 보여 주는 계약을 지킨다.
- 재정의 여부는 JSON 키가 있는지로 정한다. 기본값과 같은 값도 재정의로 표시한다. 생략, 명시 `null`, 잘못된 값이 각각 드러난다.
- 옛 설정과 모르는 키는 값이 있을 때만 행으로 보이고 조치를 적는다.
- `show --all` 은 orch 루트가 있으면 참고 파일도 맞춘다.

## 작업 항목

### 1. scripts/config/orch-config.ts, lib/commands.ts

`--all` 을 받아 표를 낸다. 사용법 문구를 고친다.

### 2. docs/data-schema.md

"config.json 에 더하는 절" 표의 기본값 열을 지우고 기본값은 `orch config show --all` 과 참고 파일이 소유한다고 적는다. 어긋난 `board.steps` 기본값 서술도 함께 사라진다.

### 3. 변경 조각과 `skills/orch/tests/config-show-all.spec.ts`

변경 조각과 테스트.

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ1 | 설정에 `queue.method` 를 두지 않은 임시 저장소 | 검사표의 `queue.method` 기본값을 바꾼 지문으로 참고 파일을 다시 만든다 | 저장소 설정은 그대로이고 참고 파일과 `show --all` 의 기본값만 바뀐다 | 임시 git 저장소, `node --test` | worker | 없음 | PR 전 |
| REQ2 | `.orch/` 가 있는 임시 저장소와 워크트리 | `skills/orch/tests/config-reference.spec.ts` 를 돈다 | 최초 생성, 같은 지문의 재호출에서 쓰지 않음, 지문이 바뀌면 갱신, 쓰기 실패 시 이전 파일 보존과 다음 호출 재시도, `git status` 에 나타나지 않음 | 임시 git 저장소, `node --test` | worker | 없음 | PR 전 |
| REQ3 | 기본값과 같은 값, `null`, 잘못된 값, 옛 키를 둔 설정 | `skills/orch/tests/config-show-all.spec.ts` 가 진입점으로 `orch config show --all` 을 부른다 | 다섯 열이 나오고 재정의 여부, 없음, 계산되는 기본값이 구분되며 기존 `show` 출력은 그대로다 | 임시 git 저장소, `node --test` | worker | 없음 | PR 전 |

## 검증

```bash
node --test skills/orch/tests/config-show-all.spec.ts skills/orch/tests/config-docs.spec.ts
node scripts/run-tests.ts --changed
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/config/orch-config.ts` | 수정 |
| `skills/orch/scripts/lib/commands.ts` | 수정 |
| `docs/data-schema.md` | 수정 |
| `skills/orch/changes/orch-config-reference.minor.md` | 신규 |
| `skills/orch/tests/config-show-all.spec.ts` | 신규 |
