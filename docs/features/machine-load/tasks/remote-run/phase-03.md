# Phase 03. doctor 의 별칭 점검과 준비 목록, 문서

**Execution profile**: standard

## 목표

`orch doctor --repo` 가 remote 별칭이 ssh 설정에 없으면 알리고, 원격 인스턴스 준비 목록을 낸다. heavy-checks 문서와 변경 조각을 쓴다.

**범위 외**: 저장소 설정에 remote 절을 실제로 넣는 일과 홈서버 확인(머지 뒤 코디네이터).

## 컨텍스트

**요구사항**: REQ14, REQ17

**근거 문서**: `docs/features/machine-load/design.md` REQ14, REQ17 행. doctor 의 저장소 판정은 `doctor/orch-doctor.ts` 의 `checkRepo`.

## 의도 메모

- 별칭 확인은 `ssh -G` 로만 한다. 접속하지 않는다. hostname 이 별칭 그대로면 ssh 설정에 없는 것으로 본다.

## 작업 항목

### 1. `doctor/orch-doctor.ts` 에 `remoteLines`

### 2. 테스트 `skills/orch/tests/remote-run-doctor.spec.ts`

### 3. `skills/orch/references/heavy-checks.md`, `skills/orch/changes/machine-load-remote.minor.md`, 설계 문서

## 검증

```bash
node --test skills/orch/tests/remote-run-doctor.spec.ts skills/orch/tests/orch-doctor.spec.ts
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/doctor/orch-doctor.ts` | 수정 |
| `skills/orch/tests/remote-run-doctor.spec.ts` | 신규 |
| `skills/orch/references/heavy-checks.md` | 수정 |
| `skills/orch/changes/machine-load-remote.minor.md` | 신규 |
| `docs/features/machine-load/design.md` | 수정 |
