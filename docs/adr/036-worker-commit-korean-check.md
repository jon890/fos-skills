# ADR-036: worker 가 쓴 한국어 문서의 금지 표현은 에이전트의 훅이 아니라 git 커밋 훅으로 검사한다

- **status**: `accepted`
- **영역**: `orch`
- **decision-type**: `architecture`
- **areas**: `orch, korean-check`
- **현재 규칙의 원본**: 훅을 거는 일은 [`commit-check.ts`](../../skills/orch/scripts/lib/launch/commit-check.ts), 훅이 하는 일은 [`dispatch.mjs`](../../skills/orch/githooks/dispatch.mjs) 의 머리 주석. 요구사항은 [worker 모델 선택 스펙](../features/routing/worker-model-choice/spec.md)의 REQ9

worker 는 orch 가 일을 맡기려고 띄우는 AI 에이전트 세션이다. Claude Code 나 Codex 가 worker 가 되고, 저장소의 작업 폴더(git worktree)를 하나씩 받는다.

## 무엇을 골랐나

worker 를 띄울 때 그 작업 폴더에만 git 의 `pre-commit` 훅을 건다. 훅은 커밋할 `.md` 파일에서 새로 더한 줄을 검사하고, 쓰지 않기로 한 표현이 있으면 커밋을 거절한다.

검사는 git 이 부르므로 에이전트의 종류와 상관없다. Codex 가 셸 명령으로 만든 문서도 Claude 가 편집 도구로 쓴 문서와 같은 검사를 받는다.

저장소는 orch 설정 `worker.commit_check` 로 끌 수 있다.

## 왜 필요했나

한국어 문서를 쓰는 일도 Codex 에 맡기려고 했다(스펙 DECISION15). Claude Code 는 파일을 고친 직후 도는 훅으로 표현을 검사하는데, Codex 에는 그런 훅이 없었다.

2026-11-17 의 문서에 따르면 Codex 는 플러그인 훅의 스크립트가 바뀔 때마다 그 훅을 믿을지 사람에게 다시 묻는다. 이 플러그인은 머지마다 바뀌고, 확인을 건너뛰는 옵션은 worker 를 띄우는 명령으로 넘길 수 없었다.

orch 를 쓰는 다른 저장소에도 같은 검사가 걸려야 했다.

## 다른 선택지와 고르지 않은 이유

- **Codex 의 훅으로 `git commit` 명령을 막는다.** 당시에는 갱신할 때마다 확인 화면에서 worker 가 멈췄다. 훅을 믿는다고 미리 적어 두는 방법도 그때는 고르지 않았다. 뒤에 훅을 믿는다고 [자동으로 기록하는 기능](../../skills/orch/scripts/lib/accounts/codex-hook-trust.ts)이 생겨 이 문제는 풀렸다. 그래도 명령의 글자만 보므로 스크립트 안에서 하는 커밋을 놓친다.
- **환경 변수로 훅 폴더를 넘긴다.** Codex 설정이 환경 변수를 빼면 검사가 조용히 꺼진다.
- **저장소 전체의 훅 폴더에 건다.** 사용자가 직접 하는 커밋까지 바뀌고, husky 처럼 저장소가 쓰던 훅과 부딪친다.
- **커밋이 아니라 PR 을 준비할 때 검사한다.** 요구사항이 커밋을 거절하는 것이었다(스펙 REQ9). 늦게 걸리면 이미 만든 커밋을 고쳐 써야 한다.
- **worker 에게 검사기를 직접 돌리라고 지시한다.** 빠뜨려도 막을 수 없다.
- **검사기의 사본을 두지 않고 플러그인 설치 폴더의 검사기를 부른다.** 설치 경로가 갱신마다 바뀌어 검사가 조용히 꺼진다. 그래서 작업 폴더마다 검사기의 사본을 둔다.

## 감당할 점

- 작업 폴더의 훅 자리를 바꾸므로 저장소가 원래 쓰던 훅은 우리 훅이 이어서 불러야 한다. 이어 부르는 것은 `pre-commit`, `commit-msg`, `pre-push` 처럼 목록에 적은 훅뿐이고, 목록에 없는 훅은 worker 의 작업 폴더에서 돌지 않는다.
- 작업 폴더마다 다른 git 설정을 두려면 git 의 `extensions.worktreeConfig` 를 켜야 한다. 이 값은 저장소의 모든 작업 폴더가 함께 쓰는 설정에 남는다.
- 검사기 사본은 worker 를 띄운 때의 것이다. 오래 둔 작업 폴더는 새로 더한 금지 표현을 모른다.
- `git commit --no-verify` 는 막지 못한다. 다른 도구가 그 폴더에서 훅을 다시 설치하면 검사가 꺼질 수 있다.
- 검사기가 고장 나면 `.md` 가 든 커밋이 막힌다. 훅이 Node 로 돌아서 `node` 가 아예 없으면 모든 커밋이 막힌다. 조용히 넘어가는 것보다 드러나는 쪽을 골랐다(스펙 DECISION17).
