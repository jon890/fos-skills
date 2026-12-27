# 작업 폴더 이름 모듈 인수 검증 계획

스펙 REQ1 의 끝 상태는 새 기록이 `.foreman` 에 생기는 것이다. 설계의 PR 나눔 1번은 그 앞단계다. 이번 PR 은 폴더 이름 글자를 한 모듈로 모으고 동작은 그대로 둔다. `.foreman` 으로 시작하는 동작은 뒤 PR 의 인수다.

목록 테스트와 설계 확인은 저장소 루트에서 아래다.

```bash
node scripts/run-tests.ts skills/orch/tests/structure/foreman-folder-inventory.spec.ts
node skills/plan/scripts/check_feature.ts docs/features/orch/foreman-folder/spec.md --design docs/features/orch/foreman-folder/design.md --base origin/main
```

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ1 | 임시 git 저장소. 연결된 워크트리. `ORCH_DIR` 상대경로와 절대경로. git 밖 폴더. 홈 경로를 넘긴 보드 경로 | `node scripts/run-tests.ts skills/orch/scripts/lib/paths.spec.ts modules/kit/tests/real-home-guard.spec.ts modules/kit/tests/git-exec.spec.ts` | 워크트리, `ORCH_DIR`, git 밖, 홈에서 만든 경로가 모두 `.orch` 로 끝난다. `info/exclude` 줄은 `/.orch/` 다 | 저장소 루트의 node 테스트 | worker | 없음 | PR 전 |
| REQ1 | 생산 `.ts`, `.js`, `.mjs`. 테스트와 `docs/` 는 빼 둔다 | `node scripts/run-tests.ts skills/orch/tests/structure/work-folder.spec.ts skills/orch/scripts/lib/work-folder.spec.ts` | 폴더 이름 글자는 `skills/orch/scripts/lib/work-folder.ts` 와 예외 목록에만 있다. `join(root, ".orch")` 를 넣은 가짜 소스는 실패다. 이름 함수는 `.orch` 를 돌려준다 | 저장소 루트의 node 테스트 | worker | 없음 | PR 전 |
| REQ1 | 설계의 이동 앞뒤의 경로 절 | 위의 목록 테스트를 실행한다 | `finish.board`, `cleanup.board`, 대기 목록 `spec`, 클라우드 `spec`, `CloudActive.root`, `Preview.path`, `boardKey` 가 표에 있다. 링크는 옮기지 않는다는 문장이 남는다 | 저장소 루트 | worker | 없음 | PR 전 |
