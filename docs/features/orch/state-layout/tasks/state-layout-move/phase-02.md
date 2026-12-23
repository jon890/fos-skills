# Phase 02. 옮기기, 이어 하기, 되돌리기, 앞뒤 비교

**Execution profile**: deep

## 목표

orch 루트 하나를 새 배치로 옮기고 되돌리는 모듈을 만든다. 어느 지점에서 죽어도 다음 명령이 같은 결과로 끝낸다.

**범위 외**: 옮길 조건과 잠금(phase 3), 루프와 명령(phase 4).

## 컨텍스트

**요구사항**: REQ1, REQ2, REQ4, REQ5, REQ6

**근거 문서**: `docs/features/orch/state-layout/design.md` 의 "실패와 일관성". 단계와 중단 지점 표를 그대로 따른다.

## 의도 메모

- 이어 하기는 `state-layout.ts` 의 `enter` 가 죽은 옮기기를 만났을 때 부른다. 명령마다 따로 부르지 않는다.
- 비교는 이름마다 파일 수, 크기, `records/` 의 줄 수를 진행 기록에 적어 한다. 합계만 적으면 어느 파일이 다른지 알릴 수 없다.
- 옮기다 오류가 나면(권한, 디스크) 방향을 바꿔 되돌린다. 수가 다를 때와 같은 길이다.
- 죽은 프로세스의 사용 표시는 pid 와 시작 시각을 `ps` 로 확인한 뒤에만 지운다. 확인하지 못하면 살아 있는 것으로 본다.

## 작업 항목

### 1. `skills/orch/scripts/lib/state-move.ts`

- 옮기기, 되돌리기, 이어 하기 함수와 `last.json`, `hold.json` 의 읽기와 쓰기.
- 단계마다 테스트가 끼어들 자리를 둔다.

### 2. `skills/orch/scripts/lib/state-layout.ts`, `skills/orch/scripts/lib/process.ts`

- 죽은 옮기기를 만나면 이어 한 뒤 구간을 연다. 옮기는 프로세스가 자기 구간을 여는 길을 둔다.
- pid 의 시작 시각을 UTC 로 읽는 함수.

### 3. `skills/orch/scripts/lib/state-move.spec.ts`, `skills/orch/tests/fixtures/state-move-child.ts`

- 바뀌는 지점마다 그때의 폴더를 복사해 두고, 복사본마다 이어 해서 끊지 않은 결과와 파일 목록과 내용을 비교한다. 단계마다 실제 프로세스를 SIGKILL 로 끝내는 테스트를 함께 둔다.
- 수가 다른 경우, 숨은 `state` 폴더, 로그 경로, 모르는 이름, 없앨 파일, 죽은 표시와 산 표시, 둘이 함께 이어 하기.
- 옛 버전의 쓰기와 잠금 함수(`skills/orch/tests/fixtures/old-state-writers.ts`, 0.673.0 의 함수 그대로)가 옮긴 폴더에서 실패하는지.

## 검증

```bash
node --test skills/orch/scripts/lib/state-move.spec.ts skills/orch/scripts/lib/state-layout.spec.ts skills/orch/tests/cli/state-layouts.spec.ts
npx tsc --noEmit
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/state-move.ts` | 신규 |
| `skills/orch/scripts/lib/state-move.spec.ts` | 신규 |
| `skills/orch/scripts/lib/state-layout.ts` | 수정 |
| `skills/orch/scripts/lib/state-layout.spec.ts` | 수정 |
| `skills/orch/scripts/lib/process.ts` | 수정 |
| `skills/orch/tests/cli/state-layouts.spec.ts` | 수정 |
| `skills/orch/tests/fixtures/old-state-writers.ts` | 신규 |
| `skills/orch/tests/fixtures/state-move-child.ts` | 신규 |
