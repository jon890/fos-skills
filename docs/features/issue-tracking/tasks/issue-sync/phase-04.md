# Phase 04. 띄우기의 이슈 준비와 연결

**Execution profile**: standard

## 목표

확인한 스펙으로 설계부터 시작하는 기능 worker 를 띄울 때, worker 시작 전에 이슈를 만들거나 지시서 머리의 `이슈:` 줄로 붙이고 맡는다.
worker 지시서 줄에 이슈 안내를 더하고, worker 시작과 보드 연결 뒤 보드 `issue` 칸을 적는다.

**범위 외**: 루프가 남은 `prepared` 기록을 보드에 연결하는 일(phase 03).

## 컨텍스트

**요구사항**: REQ1(띄울 때 만들기), REQ6(지시서 줄의 이슈 안내), REQ8(지시서 `이슈:` 줄로 붙이기)

**근거 문서**: `docs/features/issue-tracking/design.md` 의 "띄우기의 순서", "이미 있는 이슈 붙이기"

- 자리: `worker/launch-worker.ts` 의 `claimStartRefusal` 호출 바로 앞에서 `prepareIssue` 를 부른다. 거절이면 `CLAIM-REFUSED <이유>` 와 종료 코드 1 이고 worker 를 시작하지 않는다.
- 지시서 줄: `workerSpecLine` 을 만드는 자리(원격 실행 안내를 더하는 줄 바로 뒤)에 `core/issue-text.ts` 의 `issueLine(url)` 을 더한다. 보드 항목에 이미 `issue` 칸이 있으면 그 주소를 쓴다. 원본 지시서는 고치지 않는다.
- 연결: `registerBoard` 뒤에 `linkPreparedIssue(repo, attached.item, key)` 를 부른다. 실패는 경고만 하고 종료 코드를 바꾸지 않는다(worker 는 이미 떴다).
- 기능 폴더는 `lib/spec.ts` 의 `featureFolderOf(text, mainCheckout(repo))`, 항목 id 는 `boardIdOf(text)?.id` 다. id 가 없으면 열쇠는 `feature:<저장소 실경로>#<기능 폴더>` 다.
- 기존 띄우기 테스트는 `tests/launch-worker*.spec.ts` 다. 대역 orca 와 대역 gh 를 쓰는 꼴을 따른다.

## 의도 메모

- 스펙이 기본 브랜치에 없으면(내용 조회 404) 띄울 때 만들지 않고 기록도 남기지 않는다. 머지 뒤 루프가 만든다.
- 이슈 만들기와 맡음 실패는 띄우기를 막지 않는다. 막는 것은 맡음 거절(다른 쪽이 맡음)뿐이다. 그 밖은 경고 줄로 알리고 지금처럼 띄운다(이슈 없는 항목은 지금처럼 진행한다는 스펙 결정 17).

## 작업 항목

### 1. `skills/orch/scripts/lib/issues.ts` 에 `prepareIssue`, `linkPreparedIssue`

### 2. `skills/orch/scripts/worker/launch-worker.ts` 세 자리

### 3. 테스트 `skills/orch/tests/launch-issue.spec.ts` 신규

시나리오 이름 예: `test('설계부터 시작하는 첫 worker 의 지시서 줄에 이슈 안내가 있고 이슈는 worker 시작 전에 만들어진다', ...)`.
- `prepareIssue` 뒤 기록이 `prepared` 이고, `linkPreparedIssue` 뒤 보드 칸이 채워지고 기록이 `linked` 다.
- 같은 열쇠로 다시 준비하면 새로 만들지 않는다.
- 지시서 `이슈: 7` 줄을 다른 쪽이 맡았으면 거절하고 보드가 그대로다.
- 설정을 켠 직후 첫 띄우기에서도 새 항목에 이슈가 생긴다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/launch-issue.spec.ts skills/orch/tests/claims-start.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/issues.ts` | 수정 (`prepareIssue`, `linkPreparedIssue`) |
| `skills/orch/scripts/worker/launch-worker.ts` | 수정 (준비, 지시서 줄, 연결) |
| `skills/orch/tests/launch-issue.spec.ts` | 신규 |
