# ADR-007: Codex 매니페스트에 worker 진행 검사 훅만 등록한다

- **status**: `accepted`
- **영역**: `repo`
- **결정**: `.codex-plugin/plugin.json` 은 Claude 매니페스트와 같은 이름과 스킬 목록을 갖는다. `hooks` 는 [Codex 전용 목록](../../skills/orch/hooks/codex-hooks.json)을 가리킨다. 이 목록에는 열린 PR 의 완료 보고를 검사하는 PreToolUse 훅과, 기다리는 중 턴을 끝내려는 worker 를 한 번 되돌리는 Stop 훅(2026-12-21, `block-idle-stop.ts`)만 둔다. Codex 0.179.0 바이너리가 Stop 이벤트와 `stop_hook_active`, `decision: block` 응답을 지원한다. 버전 필드는 두지 않는다.
- **배경**: Codex 0.163.0 은 Codex 매니페스트가 없으면 Claude 매니페스트와 그 훅을 읽었다. Claude 전용 훅이 갱신되자 Codex worker 가 신뢰 확인 화면에서 멈췄다. 이후 `orch doctor trust-hooks` 와 worker 실행 전 점검이 Codex 홈마다 설치된 플러그인 훅의 신뢰를 기록하게 됐다. 열린 PR 의 완료 보고는 Claude Code 와 Codex worker 에서 모두 막아야 한다.
- **실측**: Codex CLI 0.177.3 을 임시 `CODEX_HOME` 에서 실행했다.
  - `codex app-server` 의 `hooks/list` 는 설치 캐시의 Codex 전용 목록에서 `source: plugin` 과 `matcher: Bash` 인 훅을 반환했다. 기본 설정에서 `hooks` 는 켜져 있고 `plugin_hooks` 는 제거된 기능으로 표시됐다.
  - 로컬 모의 응답으로 `exec_command` 를 호출했다. 훅은 stdin 에서 `hook_event_name: PreToolUse`, `tool_name: Bash`, `cwd`, `tool_input.command` 를 받았다. 두 에이전트에서 같은 입력 필드와 `hookSpecificOutput.permissionDecision: deny` 응답을 쓴다.
  - 모의 Orca 와 GitHub 가 열린 PR 을 반환했을 때 설치 캐시의 훅이 명령 실행을 막았다. 신뢰 점검은 임시 홈에서 순서대로 `HOOK-WOULD-TRUST`, `HOOK-TRUSTED`, `HOOK-TRUST-OK` 를 반환했다.
- **검사**: [매니페스트 테스트](../../scripts/repo-checks/plugin-manifest.spec.ts)가 두 매니페스트의 스킬 목록, Codex 가 읽는 훅 목록, 루트의 기본 훅 목록이 없는지 확인한다.

머지 뒤 Codex 설치본을 갱신하고 계정별 홈의 훅 신뢰를 점검한다.

```bash
codex plugin marketplace upgrade fos-skills
orch doctor trust-hooks --dry-run
orch doctor trust-hooks
```
