# ADR 목록

결정이 필요하면 이 목록을 먼저 읽고 필요한 파일만 연다. 이 파일은 plan 스킬의 `adr-docs.ts write-index` 가 만든다. 직접 고치지 않는다.

## 현행

| 번호 | 영역 | 결정 | 상태 | 대체 관계 |
| --- | --- | --- | --- | --- |
| [ADR-004](004-no-plugin-bin.md) | repo | 루트 bin/ 에는 orch 실행기 하나만 둔다 | accepted | - |
| [ADR-005](005-plugin-hooks-under-skill.md) | repo | 플러그인 훅 정의는 그 훅을 소유한 스킬 아래에 두고 매니페스트로 가리킨다 | accepted | - |
| [ADR-006](006-work-board-in-plugin.md) | board | 작업 현황 창(work-board)을 이 플러그인의 구성 요소로 넣는다 | accepted | - |
| [ADR-007](007-codex-manifest-without-hooks.md) | repo | Codex 매니페스트에 worker 진행 검사 훅만 등록한다 | accepted | - |
| [ADR-008](008-orch-own-dir.md) | orch | orch 는 자기 작업 폴더 `.orch/` 를 갖고 `.omc` 에 기대지 않는다 | accepted | - |
| [ADR-009](009-orch-event-handlers.md) | orch | orch 는 저장소 고유 일을 단계 이벤트의 저장소 핸들러에 맡긴다 | accepted | - |
| [ADR-011](011-node-24-minimum.md) | repo | orch 와 work-board 의 최소 Node 를 24 로 올린다 | accepted | - |
| [ADR-013](013-orch-worker-stalled.md) | orch | 상주 루프는 멈춘 worker 를 `worker-stalled` 이벤트로 알린다 | accepted | [ADR-027](027-orca-message-wake.md) |
| [ADR-014](014-orch-auto-last-pr.md) | merge | 업무의 마지막 PR 은 마무리가 머지와 배포 뒤에 판정한다 | accepted | - |
| [ADR-015](015-board-decide-clear.md) | board | 보드의 결정 필요는 남은 줄과 남은 질문만 센다 | accepted | - |
| [ADR-016](016-orch-auto-merge.md) | merge | 상주 루프가 머지할 수 있는 PR 을 스스로 머지 큐에 건다 | accepted | - |
| [ADR-017](017-orch-migration-reserve.md) | merge | 마이그레이션 번호는 worker 가 만들기 전에 잠금을 걸고 예약한다 | accepted | - |
| [ADR-018](018-board-milestone-steps.md) | board | 보드 단계는 끝낼 사건을 꼬리표로 단 사용자 마일스톤이다 | accepted | - |
| [ADR-019](019-plugin-version-auto-bump.md) | repo | 플러그인 version 을 두고 main 에 머지될 때마다 GitHub Actions 가 올린다 | accepted | [ADR-038](038-pre-release-versions.md) |
| [ADR-020](020-orch-loop-refresh.md) | merge | 상주 루프가 뒤처진 PR 의 최신화를 머지 차례 전에 PR 마다 미리 건다 | accepted | - |
| [ADR-021](021-skill-directory-layout.md) | repo | 스킬 원본과 저장소 관리 영역을 나눈다 | accepted | - |
| [ADR-022](022-extension-directory-layout.md) | repo | 보드를 확장 기능 디렉터리에 둔다 | accepted | - |
| [ADR-023](023-version-at-merge.md) | repo | 스킬 버전과 CHANGELOG 절은 PR 이 아니라 머지 때 정한다 | accepted | [ADR-038](038-pre-release-versions.md) |
| [ADR-024](024-decision-record-classification.md) | repo | 결정 기록은 종류를 나누고 현재 규칙의 원본을 연결한다 | accepted | [ADR-043](043-adr-technical-decisions-only.md) |
| [ADR-025](025-script-runtime-typescript.md) | repo | 저장소의 스크립트와 테스트를 TypeScript(Node 24) 하나로 둔다 | accepted | [ADR-030](030-plugin-npm-dependencies.md) |
| [ADR-026](026-docs-checks-at-authoring-time.md) | repo | 문서 링크와 ADR 검사는 plan 번들 검사기 하나가 작성 단계에서 맡는다 | accepted | - |
| [ADR-027](027-orca-message-wake.md) | orch | 코디네이터 깨우기는 Orca 메시지를 쓴다 | accepted | - |
| [ADR-028](028-orch-core-layer.md) | orch | 값 판정과 외부 실행을 폴더로 나눈다 | accepted | - |
| [ADR-029](029-board-write-lock.md) | board | 동시에 도는 보드 쓰기가 서로의 변경을 지우지 않게 `board.ts` 한 곳에서 막는다 | accepted | - |
| [ADR-030](030-plugin-npm-dependencies.md) | repo | 플러그인 루트의 package.json 으로 npm 의존을 두고 설치는 Claude Code 에 맡긴다 | accepted | - |
| [ADR-031](031-board-task-adapter.md) | board | 업무 도구 어댑터는 보드가 아니라 orch 가 갖는다 | accepted | - |
| [ADR-032](032-loop-bundle-handover.md) | orch | 옛 번들의 상주 루프는 끝나기 전에 잠금을 새 번들의 루프에 넘긴다 | accepted | - |
| [ADR-033](033-board-item-worker-rows.md) | board | 보드 항목 하나가 여러 worker 와 PR 을 worker 줄 목록으로 담는다 | accepted | - |
| [ADR-035](035-orch-main-coordinator.md) | orch | 저장소의 루프는 메인 코디네이터 Run 하나만 맡는다 | accepted | - |
| [ADR-036](036-worker-commit-korean-check.md) | orch | worker 의 한국어 표기 검사는 워크트리에 건 git 커밋 훅으로 한다 | accepted | - |
| [ADR-037](037-orch-merge-readiness.md) | merge | 머지 전 조건은 조건 표 하나가 소유하고 호출부는 범위만 고른다 | accepted | - |
| [ADR-038](038-pre-release-versions.md) | repo | 외부 공개 전 플러그인과 스킬의 버전을 0.x로 관리한다 | accepted | - |
| [ADR-039](039-board-item-per-feature.md) | board | 기능 일의 보드 항목은 마지막 단계 PR 이 머지될 때까지 이어진다 | accepted | - |
| [ADR-040](040-orch-typescript-runtime.md) | orch | orch 와 work-board 의 스크립트는 빌드 없이 타입 제거로 실행하는 TypeScript 로 둔다 | accepted | - |
| [ADR-041](041-merge-queue-conflict-skip.md) | merge | 충돌한 PR 은 머지 큐에서 빼고 뒤 PR 을 이어 머지한다 | accepted | - |
| [ADR-042](042-board-intermediate-workers.md) | board | 같은 일을 이어 가는 worker 는 새 보드 항목을 만들지 않고 기존 항목에 붙는다 | accepted | - |
| [ADR-043](043-adr-technical-decisions-only.md) | repo | 새 ADR 은 기술 결정만 담는다 | accepted | - |
| [ADR-044](044-board-store-transaction.md) | board | 보드 쓰기는 잠금 안에서 계획 함수를 부르는 트랜잭션으로 하고 지문은 CLI 에만 둔다 | accepted | - |
| [ADR-045](045-config-key-table.md) | orch | 설정 키는 zod 없는 키 정의 표 하나를 원본으로 두고 명령은 타입 구역으로 읽는다 | accepted | - |
| [ADR-046](046-github-port-boundary.md) | orch | orch 의 PR 과 이슈 읽기와 쓰기는 gh 호출 한 벌 위에 얹은 GitHub 포트로 한다 | accepted | - |
| [ADR-047](047-fair-routing-cohort-ranking.md) | routing | 배정 시점 크기를 기준으로 모델 순위를 계산한다 | accepted | - |
| [ADR-048](048-board-approval-decline-consumption.md) | board | 게시 거절의 마무리는 코디네이터가 현재 승인 기록을 확인한 뒤 반영한다 | accepted | - |
| [ADR-049](049-knowledge-bundle-identity.md) | knowledge | 지식 전송 상태를 묶음별로 저장한다 | accepted | - |
| [ADR-050](050-adaptive-routing-snapshot.md) | routing | 배정 결과는 머신 스냅샷에 둔다 | accepted | - |
| [ADR-051](051-verification-record-source.md) | merge | 독립 검증 기록의 원본은 orch 상태 파일의 사건 목록이다 | accepted | - |
| [ADR-052](052-korean-check-folder-without-skill.md) | repo | korean-check 는 스킬로 등록하지 않고 검사기 폴더로 둔다 | accepted | - |

## 대체됨

| 번호 | 영역 | 결정 | 상태 | 대체 관계 |
| --- | --- | --- | --- | --- |
| [ADR-001](superseded/001-plugin-from-repo-root.md) | repo | 저장소 루트를 플러그인으로 삼고 스킬 디렉터리는 옮기지 않는다 | superseded | [ADR-021](021-skill-directory-layout.md) |
| [ADR-002](superseded/002-plugin-version-is-commit-sha.md) | repo | 플러그인 버전을 쓰지 않고 커밋 SHA 를 버전으로 삼는다 | superseded | [ADR-019](019-plugin-version-auto-bump.md) |
| [ADR-003](superseded/003-export-only-skills.md) | repo | 내보내기 전용 원본을 플러그인 스킬 목록에서 제외한다 | superseded | [ADR-034](superseded/034-export-only-skills-registered.md) |
| [ADR-010](superseded/010-orch-typescript.md) | orch | orch 와 work-board 의 Python 스크립트를 빌드 없는 TypeScript 로 한 번에 옮긴다 | superseded | [ADR-040](040-orch-typescript-runtime.md), [ADR-011](011-node-24-minimum.md), [ADR-030](030-plugin-npm-dependencies.md) |
| [ADR-012](superseded/012-orch-loop-multi-run.md) | orch | 상주 루프는 저장소마다 하나로 두고 여러 Run 을 맡는다 | superseded | [ADR-035](035-orch-main-coordinator.md), [ADR-027](027-orca-message-wake.md) |
| [ADR-034](superseded/034-export-only-skills-registered.md) | repo | 내보내기 원본 폴더의 두 스킬도 플러그인 스킬 목록에 등록한다 | superseded | [ADR-052](052-korean-check-folder-without-skill.md) |
