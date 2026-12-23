# Phase 03. 보낼 본문과 세션 시작

**Execution profile**: standard

## 목표

지시서와 공통 규칙으로 본문을 만들고, Orca 터미널에서 `claude --cloud` 를 실행해 결과를 읽는다.

**범위 외**: 언제 시작할지는 뒤 phase 의 대기열 단계가 정한다.

## 컨텍스트

- 실측한 출력 세 줄은 `Created cloud session: <이름>`, `View: <주소>`, `Resume with: claude --teleport session_<id>` 다. 앞에 다른 글자가 올 수 있어 줄 전체로 비교하지 않는다.
- 폴더를 처음 열면 신뢰 확인이 나오고 기본 선택은 끝내기다. 루프는 이 확인을 대신 누르지 않는다.
- 실측(2026-12-24): `--model`, `--effort`, `--name` 이 적용되고 36,405바이트 본문을 받았다. 터미널을 닫아도 세션은 계속됐다. 만들기 실패 문구는 실측하지 못했다.
- 세션이 생길 수 있는 명령은 실제로 부르지 않고 가짜 실행 함수로 테스트한다.
- 코드 경로는 따로 적지 않으면 `skills/orch/scripts/` 기준이다.

**요구사항**: REQ1, REQ4

**근거 문서**: `docs/features/orch/cloud-session-launch/spec.md`, `docs/features/orch/cloud-session-launch/design.md`

## 의도 메모

- 세션이 없다고 보는 것은 Orca 의 거절, 신뢰 확인, 만들기 실패 문구 셋뿐이다. 그 밖은 `running` 이다. 두 번 시작하는 것보다 메인이 확인하는 편이 낫다.
- 계정 폴더 경로는 터미널 명령에 적지 않고 권한 0600 파일로 넘긴다.

## 작업 항목

### 1. 본문

`lib/cloud/prompt.ts` 에 공통 규칙 이름마다 그대로, 뺌, 바꿈을 정한 표와 고정 문장을 둔다. 이슈는 `issueLine` 의 문장으로 넣고, 실제로 쓴 모델과 effort 를 PR 본문에 적게 한다.

### 2. 시작

`lib/cloud/start.ts` 에 HTTPS 복사본 준비, 터미널 열기, 결과 읽기를 두고 `worker/cloud-run.ts` 가 터미널 안에서 `claude` 를 부른다.

### 3. 테스트 `skills/orch/scripts/lib/cloud/prompt.spec.ts`, `skills/orch/scripts/lib/cloud/start.spec.ts`, `skills/orch/scripts/worker/cloud-run.spec.ts`

표에 없는 규칙 이름이 있으면 실패하는 테스트와, 성공, 거절, 시간 초과, 신뢰 확인, 만들기 실패의 결과를 확인한다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/lib/cloud/prompt.spec.ts skills/orch/scripts/lib/cloud/start.spec.ts skills/orch/scripts/worker/cloud-run.spec.ts
node scripts/run-tests.ts --tsc-only
npx -y oxlint@1.97.0 --deny-warnings
npx -y oxfmt@0.82.0 --check
```

모두 종료 코드 0 이다.

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/cloud/prompt.ts` | 신규 |
| `skills/orch/scripts/lib/cloud/prompt.spec.ts` | 신규 |
| `skills/orch/scripts/lib/cloud/start.ts` | 신규 |
| `skills/orch/scripts/lib/cloud/start.spec.ts` | 신규 |
| `skills/orch/scripts/worker/cloud-run.ts` | 신규 |
| `skills/orch/scripts/worker/cloud-run.spec.ts` | 신규 |
