# 문서마다 맞춰야 할 원본

「대조」 칸의 뜻은 이렇다.

- **자동**: `scripts/check-drift.ts` 가 대조하고 `DOCS-DRIFT` 줄을 낸다. 괄호 안은 그 파일의 검사 함수다.
- **의미**: 스크립트가 못 본다. 2단계 docs-audit 의 의미 검사에서 원본을 읽고 대조한다.

"원본" 칸에 `orch <묶음> <동작>` 으로 적은 스크립트의 파일은 `skills/orch/scripts/lib/commands.ts` 의 명령 표에서 찾는다.

## 루트 README

| 자리 | 원본 | 대조 |
| --- | --- | --- |
| 절 이름과 순서 | 사용자가 정한 뼈대([`readability.md`](readability.md)). 사용자 결정 2026-12-27 이 2026-11-20 뼈대를 대신한다 | 자동(`checkReadmeOutline`) |
| 「흐름」 그림의 노드와 화살표 글 | `docs/images/development-loop.svg` 의 보이는 글자 | 자동(`checkLoopFigure`) |
| 「스킬 목록」 표의 행 | `.claude-plugin/plugin.json` 의 `skills`. `extensions/orch-compat` 는 예전 이름 호출을 연결하는 호환 스킬이라 표에 없어도 된다 | 자동(`checkSkillList`) |
| 「스킬 목록」 표의 「언제 쓰나」 | 각 스킬 `SKILL.md` 의 목표 줄과 `description` | 의미 |
| 「설치와 갱신」 의 명령 | `.claude-plugin/marketplace.json`, `docs/features/repo/plugin-install/flow.md` 「설치」 | 의미 |
| 「기여」 의 명령 | `docs/contributing.md` 「준비」, 「테스트」, 「PR」 | 의미 |
| 문서 안의 `orch <묶음> <동작>` | `skills/orch/scripts/lib/commands.ts` 의 명령 표 | 자동(`checkOrchCommands`) |

## docs/contributing.md

| 자리 | 원본 | 대조 |
| --- | --- | --- |
| 「저장소 구조」 표의 경로 | 저장소의 실제 폴더 | 자동(`checkPaths`) |
| 「공용 도구」 의 `scripts/` 표 | 각 `scripts/*.ts` 의 머리 주석 | 경로는 자동(`checkPaths`), 설명은 의미 |
| 「테스트」 의 명령과 옵션 | `scripts/run-tests.ts` 머리 주석, `.github/workflows/` 의 CI 정의(Claude Code CLI 버전, Node 버전) | 의미 |
| 「버전과 변경 이력」 | `scripts/release/skill_changes.ts`, `scripts/release/bump-plugin-version.ts`, `.github/workflows/plugin-version.yml` | 의미 |

## docs/

| 문서와 자리 | 원본 | 대조 |
| --- | --- | --- |
| `docs/features/orch/orch-events/flow.md` 「이벤트 목록」 의 이벤트와 「거부」 칸 | `skills/orch/scripts/lib/coordinator/events.ts` 의 `EVENTS` | 자동(`checkEvents`) |
| `docs/features/orch/orch-events/flow.md` 「이벤트 목록」 의 `내는 명령` 칸 | 각 명령의 `fire(` 호출 | 의미 |
| `docs/flow.md` 의 표 | `docs/features/*/*/flow.md` 파일 목록과 각 문서의 첫 문단 | 의미 |
| `docs/features/merge/merge-readiness/flow.md` | `skills/orch/scripts/core/merge-readiness.ts` 의 조건 표, `skills/orch/scripts/loop/steps/auto-merge.ts` 머리 주석 | 의미 |
| `docs/features/merge/last-pr/flow.md` | `skills/orch/scripts/lib/pr/last-pr.ts`, `orch queue finish` 를 실행하는 스크립트의 머리 주석 | 의미 |
| `docs/features/merge/migration-reserve/flow.md` | `orch queue reserve` 를 실행하는 스크립트의 머리 주석 | 의미 |
| `docs/features/repo/plugin-install/flow.md` 「설치」, 「갱신」 | `scripts/repo-checks/test-plugin-install.ts`, `.claude-plugin/marketplace.json` | 의미 |
| `docs/code-architecture.md` 의 경로 | 저장소의 실제 폴더와 파일 | 자동(`checkPaths`) |
| `docs/code-architecture.md` 의 표에 파일의 역할을 적지 않는 것 | `scripts/repo-checks/package-rules-doc.spec.ts` | 저장소 검사가 본다. 이 스킬에서 다시 보지 않는다 |
| `docs/code-architecture.md` 「orch 코어와 핸들러」 의 `scripts/lib/` 폴더 표 | `skills/orch/scripts/lib/` 의 폴더 목록 | 의미 |
| `docs/code-architecture.md` 「import 범위」, 「orch 의 import 방향」 | `scripts/team-export/exported-imports.spec.ts`, `skills/orch/tests/structure/core-boundary.spec.ts` | 의미 |
| `docs/data-schema.md` 「공통 필드와 이벤트별 필드」 | `skills/orch/scripts/lib/coordinator/events.ts` 머리 주석 | 의미 |
| `docs/data-schema.md` 「저장 파일 목차」 | 코드 옆 `*.schema.ts` 의 `STORED`. 목차는 `node scripts/docs/render-schema-index.ts` 가 만들고 직접 고치지 않는다 | 자동(`scripts/repo-checks/stored-schemas.spec.ts`) |
| `docs/data-schema.md` 「orch 루트에 더하는 파일」 | `skills/orch/scripts/lib/paths.ts` 의 `NAMES` 와 파일을 쓰는 코드. 아직 옮기지 않은 형식의 옛 표다. 내용이 틀리면 표를 고치지 않고 schema 파일로 옮긴다 | 경로는 자동(`checkPaths`), 내용은 의미 |

## 스킬과 보드 README

| 문서와 자리 | 원본 | 대조 |
| --- | --- | --- |
| `skills/<이름>/README.md` 의 사용 예시와 「받는 것」 | 그 스킬의 `SKILL.md` 단계와 출력 | 의미 |
| `skills/<이름>/README.md` 전체 | README 를 마지막으로 고친 뒤 그 스킬 폴더에 들어온 커밋(git 이력). 고침은 `CHANGELOG.md` 에 없다 | 의미. 범위는 `.claude/docs-audit-overlay.md` 의 「코드 대조 grep」 명령으로 고른다 |
| `skills/<이름>/README.md` 의 형식 | `docs/contributing.md` 「스킬 README」 | `scripts/release/check-skill-docs.ts` 가 본다. 이 스킬에서 다시 보지 않는다 |
| `skills/<이름>/README.md` 의 경로 | 그 스킬 폴더의 실제 파일 | 자동(`checkPaths`) |
| `extensions/work-board/README.md` 「단축키」 표와 본문의 한 글자 키 | `extensions/work-board/hooks/register.js` 의 `Button` `hotkey` | 자동(`checkBoardHotkeys`) |
| `extensions/work-board/README.md` 「화면 읽기」 표 | `register.js` 의 상자 렌더링 | 의미 |
| `extensions/work-board/README.md` 의 스크린샷 | 지금 보드 화면 | 의미. 화면이 바뀌었으면 다시 찍고 날짜를 고친다 |

## 자동 검사의 예외

`checkSkillList` 는 `extensions/orch-compat` 를 「스킬 목록」의 필수 행에서 뺀다. 예전 `/fos-skills:orch` 호출을 foreman 으로 연결하는 호환 스킬이라 사용자에게 보일 목록에 넣지 않는다. 표에 있어도 남는 행으로 보지 않는다.

`checkPaths` 는 아래를 경로 대조에서 뺀다. 이유는 `check-drift.ts` 의 주석에 있다.

- 플레이스홀더가 든 경로(`<이름>`, `*`, `$VAR`)
- `.claude/`, `.orch/` 로 시작하는 경로. 다른 저장소나 각자의 PC 에 있는 자리를 가리킨다
- 팀 저장소 배치를 가리키는 `tools/browser-driver`
- 코드 펜스 안의 경로
