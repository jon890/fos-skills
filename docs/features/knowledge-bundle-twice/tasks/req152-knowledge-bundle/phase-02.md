# Phase 02. 아침과 명시 준비의 묶음 선택

**Execution profile**: deep

## 목표

첫 카드와 추가 묶음의 준비 대상을 나누고 같은 날 키를 이어 배정한다.

**범위 외**: 승인 연결, 추가 묶음의 CLI 활성화, 세션 마무리.

## 컨텍스트

Phase 01의 묶음 키를 사용한다. `knowledge.ts`의 `underLock`은 후보와 지식 진행 표시를 보호한다. `night-log.ts`는 밤사이 기록을 처리한 뒤 `bundleStep`을 부른다.

**요구사항**: REQ1, REQ2

**근거 문서**: `docs/features/knowledge-bundle-twice/spec.md`, `docs/features/knowledge-bundle-twice/design.md`, `docs/adr/049-knowledge-bundle-identity.md`

## 의도 메모

- 겹침 검색은 잠금 밖에서 한다. 검색 이후 읽은 후보 상태와 승인 상태로 키와 범위를 결정한다.

## 작업 항목

### 1. 모드와 후보 선택

- `bundleStep`에 아침과 명시 준비 모드를 둔다. `night-log.ts`의 morning에서 아침을 명시하고, 명시 준비는 이 단계의 테스트에서 호출한다. CLI 활성화는 Phase 04에서 한다. 아침은 첫 카드만 준비하고 등록 전 끊김을 복구한다. 공개 문서의 오래된 쪽 점검과 회신 확인은 아침 경로에서 이어 간다. 명시 호출은 묶을 후보가 없으면 본문과 카드를 준비하지 않는다.
- 겹침 검색 뒤 잠금에서 후보, 묶음, 카드의 현재 상태를 다시 읽는다. `approved` 또는 `delivery`가 있는 당일 묶음의 ID를 후보에서 제외한다. 날짜가 바뀌어도 재시도 중이거나 요청 번호 저장 뒤 후보 상태 반영이 끝나지 않은 후보는 새 묶음에서 제외한다. `addCandidate`는 이 후보에 새 사실을 합치지 않고 새 파일로 남긴다. 보내기 전에는 준비 중인 키를 재사용하고, 승인된 카드가 보내기를 기다리면 그 버전을 보존한다. 새 키는 날짜 부분이 같은 기록의 최대 순번 다음을 쓴다.
- `--rebuild`는 아직 보내기를 시작하지 않은 묶음을 갱신한다. 보낼 묶음만 있을 때는 `KNOWLEDGE-REBUILD-REFUSED`와 종료 코드 1로 끝낸다. 일반 명시 호출은 새 후보가 있을 때 다음 키를 만든다. `KNOWLEDGE-BUNDLE`의 첫 값은 묶음 키이며 첫 카드 출력은 기존과 같다.
- `bundleDue`는 파일만 읽어 아침 복구, 회신 조건을 판정한다. `closePastCards`는 날짜 부분을 비교해 지난 날짜의 열린 카드를 닫는다. 기록 정리는 날짜 부분으로 비교하며 요청 번호가 없는 재시도와 회신 대기를 보존한다.

### 2. 묶음과 아침 회귀 테스트

- `knowledge-bundle.spec.ts`에서 경쟁할 호출이 잠금에 도달하는 순서를 제어한다. 등록 전 재실행, 대기 중 A에 B 추가, 승인된 카드 보존, A 전송 재시도 중 B 준비, 06시 경계와 지난 카드 정리를 확인한다.
- `night-log.spec.ts`와 `night-log-hook.spec.ts`에서 아침 전용 호출, 등록 전 복구, 아침 재호출이 추가 카드를 만들지 않는 경우를 확인한다.

## 검증

명령이 0으로 끝나고, 첫 키는 기존 날짜와 같아야 한다. 다시 준비해도 같은 후보로 새 키가 생기지 않아야 한다.

```bash
node scripts/run-tests.ts skills/orch/scripts/lib/records/knowledge-bundle.spec.ts skills/orch/scripts/night/night-log.spec.ts skills/orch/scripts/loop/steps/night-log-hook.spec.ts
```

## 변경 파일

| 파일 | 변경 |
| --- | --- |
| `skills/orch/scripts/lib/records/knowledge.ts` | 수정 |
| `skills/orch/scripts/lib/records/knowledge-due.ts` | 수정 |
| `skills/orch/scripts/night/night-log.ts` | 수정 |
| `skills/orch/scripts/lib/records/knowledge-bundle.spec.ts` | 수정 |
| `skills/orch/scripts/night/night-log.spec.ts` | 수정 |
| `skills/orch/scripts/loop/steps/night-log-hook.spec.ts` | 수정 |
