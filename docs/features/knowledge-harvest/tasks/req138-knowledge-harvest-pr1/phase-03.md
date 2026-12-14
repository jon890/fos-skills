# Phase 03. 머지 뒤 마무리의 직접 닫기 안내

**Execution profile**: standard

## 목표

머지 뒤 마무리가 자동으로 닫지 못해 사람에게 직접 닫으라고 안내하는 두 줄에 지식 옵션을 더한다. phase 02 뒤에는 이 안내대로 치면 종료 코드 4 로 막히기 때문이다.

**범위 외**: 자동 닫기 경로의 동작과 그 테스트(phase 02), 세션 마무리(phase 04).

## 컨텍스트

**요구사항**: REQ3

**근거 문서**: `docs/features/knowledge-harvest/spec.md` 의 REQ1, REQ3, `docs/features/knowledge-harvest/design.md` 의 "책임과 경계" 표의 머지 뒤 마무리 행

`skills/orch/scripts/queue/finish-pr.ts` 의 `completeRequest` 가 내는 안내 줄은 둘이다.

- 1207줄: `REQUEST-OPEN <id> 마지막 PR 인지 판정하지 못했다. 결과를 적어 orch request done <id> --reason <결과> 로 닫는다`
- 1230줄: `요청 완료를 보내지 못했다. 루프가 다음 틱에 다시 보낸다. 바로 보내려면: orch request done <id> --repo <저장소>`

## 의도 메모

- 안내 줄에 `--no-knowledge` 만 적지 않는다. 코디네이터가 점검하지 않고 복사해 닫게 되므로 `--knowledge <후보 id> 나 --no-knowledge "<이유>"` 를 둘 다 보인다.

## 작업 항목

### 1. `skills/orch/scripts/queue/finish-pr.ts` 의 안내 줄

1207줄과 1230줄 두 안내의 `request done` 명령 뒤에 `--knowledge <후보 id> 나 --no-knowledge "<이유>"` 를 더한다. 다른 동작은 바꾸지 않는다. 머리 주석의 "요청 완료" 설명에 자동 경로는 지식 점검으로 막지 않고, 직접 닫을 때는 지식 옵션이 필요하다고 한 줄 더한다.

### 2. 이 phase 를 검증하는 `skills/orch/scripts/queue/finish-pr.spec.ts`

한국어 시나리오 이름으로 더한다. 기존 `REQUEST-OPEN` 과 완료 보내기 실패 테스트의 준비 방식을 따른다.

- 마지막 PR 인지 판정하지 못한 마무리의 `REQUEST-OPEN` 줄에 `--knowledge` 와 `--no-knowledge` 가 보인다.
- 완료 보내기가 실패한 마무리의 안내 줄에 같은 두 옵션이 보인다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/queue/finish-pr.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/queue/finish-pr.ts` | 수정 (안내 줄, 머리 주석) |
| `skills/orch/scripts/queue/finish-pr.spec.ts` | 수정 |
