# ADR-052: korean-check 는 스킬로 등록하지 않고 검사기 폴더로 둔다

- **status**: `accepted`
- **영역**: `repo`
- **decision-type**: `architecture`
- **areas**: `plugin`
- **결정**: `export-only-skills/korean-check` 에는 `SKILL.md` 를 두지 않고 `.claude-plugin/plugin.json` 과 `.codex-plugin/plugin.json` 의 `skills` 배열에 등록하지 않는다.
  폴더는 옮기지 않고 검사기 `scripts/`, 편집 훅 `hooks/`, 금지어 표와 핵심 규칙 `references/` 를 둔다. 편집 훅 등록과 팀 저장소 내보내기는 그대로다.
  `export-only-skills/content-preview` 는 계속 두 매니페스트의 `skills` 배열에 등록하고 `../korean-check` 를 상대 경로로 읽는다.
- **맥락**: [ADR-034](superseded/034-export-only-skills-registered.md) 는 내보내기 원본 폴더의 두 스킬을 모두 등록했다. 2026-12-23 에 사용자가 글쓰기 규칙은 모든 세션이 읽는 `korean-core.md` 한 장으로 두고, 글을 쓸 때마다 스킬을 따로 여는 단계는 없애기로 정했다.
  같은 날 최근 7일 세션 684개를 보면 스킬 호출이 104번이었고, 부르면 본문 2,352자와 기준 문서를 읽었다. 금지어 실수는 계속 나왔지만 편집 훅이 잡았다.
  개인 Claude, Codex 설정과 worker 커밋 훅이 이 폴더의 경로를 직접 가리킨다. 팀 저장소의 `content-preview` 와 등록 전 훅도 같은 배치의 검사기를 부른다.
- **대안 기각**:
  - 본문을 줄인 `SKILL.md` 를 남긴다. 스킬 목록에 남아 글을 쓸 때마다 다시 호출된다.
  - 검사기를 `scripts/` 나 `modules/` 로 옮긴다. 개인 설정, 커밋 훅, 내보내기 경로와 형제 참조를 함께 고쳐야 한다.
  - 금지어 표를 코드 상수로 옮긴다. `references/korean-style.md` 를 읽는 worker 커밋 훅, 덱 검사기와 `KOREAN_STYLE_RULES` 를 함께 고쳐야 한다.
- **결과**:
  - 얻는 것: 세션이 스킬과 기준 문서를 읽지 않아도 편집 훅과 커밋 훅이 금지어를 잡는다.
  - 감당할 것: [ADR-005](005-plugin-hooks-under-skill.md) 는 훅 정의를 스킬 아래에 두는데, 이 폴더는 스킬이 아니면서 훅을 갖는 예외다. 파일 경로는 그대로다.
  - 감당할 것: HTML 처럼 `.md` 가 아니어서 편집 훅이 보지 못하는 글은 그 글을 만드는 스킬의 검사 명령이 검사해야 한다.
  - 감당할 것: Codex 와 팀 플러그인에는 `.md` 편집 훅이 없다. 그 환경의 메인 세션에서 만든 `.md` 는 커밋 훅이 걸린 worker 워크트리가 아니면 자동으로 검사되지 않는다.
  - 감당할 것: 팀 저장소에서 `korean-check` 를 스킬 이름이나 `SKILL.md` 로 가리키는 곳은 내보낼 때 함께 고쳐야 한다.
- **확인 방법**: `scripts/repo-checks/plugin-manifest.spec.ts` 와 `scripts/team-export/export-to-team.spec.ts`.
