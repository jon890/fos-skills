# ADR-006: 작업 현황 창(work-board)을 이 플러그인의 구성 요소로 넣는다

- **status**: `accepted`
- **영역**: `board`
- **배치 변경**: 현재 파일 위치는 `extensions/work-board/` 다([코드 구조](../code-architecture.md#이렇게-나눈-이유)). 같은 플러그인으로 배포하는 결정은 그대로다.
- **결정**: `~/.claude/mods/work-board` 에 있던 mod 를 저장소 루트의 `work-board/` 로 옮기고, `.claude-plugin/plugin.json` 의 `hooks` 배열에 `./work-board/hooks/hooks.json` 을 더한다.
  별도 플러그인으로 나누지 않는다. 사용자 결정 2026-10-22.
- **맥락**: orch 의 `board-sync.py`, `finish-pr.py`, `goal-progress.py` 는 보드를 고칠 때 mod 의 `bin/board.py` 를 부른다.
  mod 는 홈 폴더 저장소에, orch 는 이 저장소에 있어 두 쪽이 따로 버전을 갖고, 진행률 규칙처럼 함께 바뀌어야 하는 변경을 한 PR 로 낼 수 없었다.
  orch 스크립트는 board.py 를 `~/.claude/mods/work-board/bin/board.py` 라는 홈 폴더 고정 경로로 찾았다.
- **대안 기각**:
  - 같은 marketplace 에 `work-board` 플러그인을 따로 둔다. 창만 따로 끌 수 있지만, 설치 캐시 경로(`cache/fos-skills/work-board/<버전>/`)에 버전이 들어가 orch 스크립트가 board.py 를 찾을 고정 경로가 없다.
  - 홈 폴더의 mod 로 남긴다. 위의 버전 문제가 그대로 남는다.
- **결과**:
  - 얻는 것: orch 스크립트가 board.py 를 자기 위치 기준 상대 경로로 찾는다. 체크아웃과 설치 캐시에서 같은 코드로 돌고, 창과 orch 가 같은 커밋으로 묶인다.
  - 얻는 것: `claude plugin validate .` 가 명령 훅과 mod 모듈을 한 플러그인에서 함께 받는다. mod 테스트는 저장소 루트의 `claude plugin test .` 로 돈다.
  - 감당할 것: 창을 고친 결과는 main 머지와 `claude plugin update` 뒤에 보인다. 고치는 동안은 `claude --plugin-dir` 로 작업 트리를 로드한다.
  - 감당할 것: 창만 끄려면 플러그인 전체를 꺼야 한다.
  - `work-board/bin/` 은 플러그인 루트의 `bin/` 이 아니므로 PATH 에 추가되지 않는다. 루트 `bin/` 에 `orch` 하나만 두는 [규칙](../contributing.md#공용-도구)과 부딪치지 않는다.
- **전환**: 기존 mod 와 `/board` 명령 이름이 겹친다. 이 결정을 담은 커밋을 받은 뒤 기존 mod 를 끄고, 홈 폴더 저장소에서 `~/.claude/mods/work-board` 를 지운다.

  ```bash
  claude plugin update fos-skills@fos-skills
  claude plugin uninstall work-board@local-mods --scope user
  claude plugin uninstall work-board@local-mods --scope project
  ```

  `local-mods` marketplace 에 다른 mod 가 없으면 `claude plugin marketplace remove local-mods` 로 함께 지운다.
  board.json 의 위치와 형식은 바뀌지 않는다.
- **적용 범위**: 창의 동작과 보드 명령은 [`work-board/references/behavior.md`](../../extensions/work-board/references/behavior.md) 가 소유한다. 처음 쓰는 방법은 [`work-board/README.md`](../../extensions/work-board/README.md) 에 있다.

## 뒤에 바뀐 것

- 2026-11-16: 목표 상태와 목표 진행률 집계를 없앴다. 옛 파일의 `goal`은 `doing`으로 읽어 내용을 보존한다. 창과 orch의 변경을 한 PR로 반영하는 배치는 유지한다. 현재 상태와 명령은 `orch board --help`가 소유한다.
- 2026-12-14: 옛 `goal` 상태와 `items` 객체 꼴을 읽는 호환을 없앴다. 그런 보드는 읽지 않고 고칠 것을 안내한다(테스트 시간 단축 계획의 사용자 결정).
