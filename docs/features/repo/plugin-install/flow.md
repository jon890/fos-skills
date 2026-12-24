# 플러그인 설치와 갱신 흐름

`fos-skills` 는 Claude Code 와 Codex 에 설치하는 플러그인이다. 이 문서는 플러그인을 설치하고, 새 버전으로 갱신하고, 스킬을 고치는 동안 확인하는 순서를 설명한다.

헷갈리기 쉬운 점은 스킬의 복사본이 여러 곳에 있다는 것이다.

- **체크아웃**: git 으로 받은 저장소 폴더다. 스킬을 고치는 자리이고, 아래 그림의 "작업 트리" 도 이 폴더다.
- **설치본**: `plugin install` 이 받아 캐시 폴더에 둔 복사본이다. 평소 세션이 읽는다. main 에 머지된 내용만 들어온다.
- **마켓플레이스**: 플러그인의 목록과 버전을 알려 주는 원본이다. 이 컴퓨터에는 그 사본이 있어, 갱신하기 전에 사본부터 새로 받는다.

명령만 필요하면 [README 의 "설치와 갱신"](../../../../README.md#설치와-갱신)을 본다.

## 설치

사람이 터미널에서 시작한다. 어느 컴퓨터에서나 같은 명령을 쓴다.
플러그인은 통째로 설치된다. 스킬을 골라 설치하는 방법은 두지 않는다.

개인 설정에 두는 `~/.claude/rules/` 의 규칙 파일과 `~/.claude/scripts/` 의 링크는 플러그인이 설치하지 않는다.

```mermaid
---
config:
  look: handDrawn
---
flowchart TD
    A[marketplace add jon890/fos-skills] --> B{명령의 결과}
    B -- 실패 --> B1[네트워크와 저장소 주소를 확인하고 다시 실행한다]
    B -- 이미 등록돼 있음 --> C
    B -- 새로 등록됨 --> C[plugin install fos-skills@fos-skills]
    C --> D[plugin details fos-skills@fos-skills]
    D --> E{등록한 Skills 가 모두 보이는가}
    E -- 예 --> F[세션을 새로 열어 쓴다]
    E -- 아니오 --> G[plugin.json 의 skills 배열에서 빠진 스킬을 찾는다]
    G --> H[저장소에서 배열을 고친 PR 을 머지한 뒤 갱신한다]
    class A,C,D,G,H step
    class B,E ask
    class F good
    class B1 stop
    classDef step fill:#E8F1FB,stroke:#3B7DD8,stroke-width:1.5px,color:#0B2545
    classDef ask fill:#FFF4E0,stroke:#E09A1A,stroke-width:1.5px,color:#4A3000
    classDef good fill:#E9F7EF,stroke:#2E9E5B,stroke-width:1.5px,color:#0E3B22
    classDef stop fill:#FDECEC,stroke:#D64545,stroke-width:1.5px,color:#4A0F0F
```

| 상황 | 동작 |
| --- | --- |
| 마켓플레이스가 이미 등록돼 있다 | 등록을 건너뛰고 설치로 간다 |
| 플러그인이 이미 설치돼 있다 | 설치 대신 아래 "갱신" 을 따른다 |
| 등록한 스킬이 보이지 않는다 | `.claude-plugin/plugin.json` 의 `skills` 배열을 확인한다 |

`skills` 배열은 플러그인이 어떤 스킬을 보일지 적은 목록이다. 여기서 빠진 스킬은 저장소의 매니페스트 테스트도 찾아낸다.

### 이름이 겹치는 스킬

플러그인 스킬은 `fos-skills:plan` 처럼 접두사를 붙여 부른다. 같은 이름의 스킬이 다른 곳에도 있으면 둘 다 목록에 뜨고 어느 쪽도 다른 쪽을 가리지 않는다.

| 겹치는 것 | 알아 둘 것 |
| --- | --- |
| `~/.claude/skills/<이름>` 링크 | 플러그인을 설치했으면 링크를 지운다 |
| 팀 플러그인에도 있는 스킬(`plan`, `spec`, `browser` 등) | 접두사만 다르게 두 번 보인다. 팀 저장소로 내보내기 전까지는 두 쪽의 내용이 다를 수 있다 |

팀 플러그인은 회사 팀이 따로 배포하는 플러그인이다. 이 저장소의 스킬 가운데 `scripts/team-export/export-to-team.ts` 의 `SHARED_SKILLS` 에 적은 것을 내보낸다.

팀 플러그인은 이 플러그인이 없어도 돈다. 팀 쪽 스킬은 자기 플러그인 안의 사본을 상대 경로로 읽는다.

## 갱신

PR 이 main 에 머지될 때마다 GitHub Actions 의 `Plugin version` workflow 가 플러그인 버전을 올린다. 설치한 쪽은 그 버전을 받는다. 버전을 정하는 규칙은 [버전과 변경 이력](../../../contributing.md#버전과-변경-이력)에 있다.

상주 루프(저장소마다 계속 떠서 PR 을 살피는 orch 의 프로그램)가 도는 컴퓨터에서는 루프가 설치본을 스스로 갱신한다([플러그인 자동 갱신](../plugin-auto-update/spec.md)).

아래는 명령으로 직접 갱신할 때의 순서다.

```mermaid
---
config:
  look: handDrawn
---
sequenceDiagram
    participant W as 작업 트리
    participant G as GitHub main
    participant C as 설치 캐시
    participant S as 세션
    W->>G: 커밋하고 PR 을 머지한다
    G->>G: plugin-version workflow 가 플러그인과 바뀐 스킬의 version 을 올린다
    Note over W,G: 머지 전에는 설치한 쪽에 가지 않는다
    C->>G: plugin marketplace update 로 사본을 새로 받는다
    C->>G: plugin update fos-skills@fos-skills
    G-->>C: 새 version 의 복사본
    Note over C: 캐시 디렉터리 이름이 새 version 으로 바뀐다
    S->>C: 세션을 새로 열거나 /reload-plugins 를 실행하면 새 복사본을 읽는다
```

| 상황 | 동작 |
| --- | --- |
| `already at the latest version` 이 나온다 | 마켓플레이스 사본이 낡아도 이 말이 나온다. `claude plugin marketplace update fos-skills` 뒤 다시 갱신한다. 그래도 같으면 PR 머지와 workflow 의 성공을 확인한다 |
| 커밋하지 않은 변경이 있다 | 설치본에 가지 않는다. 아래 "고치는 동안의 확인" 으로 본다 |
| 갱신한 뒤에도 옛 내용이 보인다 | 열려 있던 세션은 옛 복사본을 읽는다. `/reload-plugins` 를 실행하거나 세션을 새로 연다 |

### Codex 설치본을 갱신할 때

훅은 세션의 특정 시점에 저절로 도는 스크립트다. Codex 는 플러그인의 훅이 바뀌면 그 훅을 믿을지 묻는 화면에서 멈춘다. 그래서 갱신한 뒤 계정마다 훅을 믿는다고 기록해야 한다.

먼저 플러그인을 갱신하고 `orch doctor` 를 돌린다. doctor 가 훅의 기록까지 함께 한다.

```bash
codex plugin marketplace upgrade fos-skills
orch doctor
```

훅만 따로 기록하려면 `orch doctor` 대신 `trust-hooks` 를 부른다. `--dry-run` 은 기록하지 않고 대상만 보인다.

```bash
orch doctor trust-hooks --dry-run
orch doctor trust-hooks
```

### 예전 버전 체계에서 옮길 때

플러그인 버전은 `0.21.0` 부터 새로 시작했다. 이유는 [버전과 변경 이력](../../../contributing.md#버전과-변경-이력)에 있다.

Claude Code 2.1.332 에서 임시 마켓플레이스의 `20.10.1` 을 `0.21.0` 으로 갱신해 확인했다. 번호가 작아져도 설치 기록은 `0.21.0` 을 가리켰고, 캐시 폴더는 둘 다 남았다.

그 전의 설치본에서 처음 옮길 때는 이렇게 한다.

1. 갱신 명령을 실행한다.
2. 실행 중인 Claude 세션에서 `/reload-plugins` 를 실행한다.

옛 설치본으로 도는 루프는 버전을 숫자 크기로 비교한다. 새 설치 기록을 읽은 루프는 새 설치본의 코드로 이어 간다. 실행 중인 세션은 이전 캐시를 계속 쓸 수 있다.

버전 `1.0.0` 을 다시 쓰기 전에는 옛 캐시와 버전 비교를 어떻게 전환할지 먼저 정한다.

## 고치는 동안의 확인

설치본은 main 에 머지된 뒤에만 바뀐다. 고치는 동안에는 체크아웃을 그 세션에만 직접 불러온다.

```bash
claude --plugin-dir "$(git rev-parse --show-toplevel)"
```

```mermaid
---
config:
  look: handDrawn
---
flowchart TD
    A[작업 트리에서 스킬을 고친다] --> B[claude --plugin-dir 작업 트리]
    B --> C[스킬을 불러 Base directory 줄을 읽는다]
    C --> D{작업 트리 경로인가}
    D -- 예 --> E[고친 내용으로 동작을 확인한다]
    D -- 캐시 경로 --> F[설치본이 불린 것이다. plugin disable 로 설치본을 끄고 다시 연다]
    E --> G[커밋하고 PR 을 올린다]
    G --> H[머지 뒤 plugin update]
    class A,B,C,G,H step
    class D ask
    class E good
    class F stop
    classDef step fill:#E8F1FB,stroke:#3B7DD8,stroke-width:1.5px,color:#0B2545
    classDef ask fill:#FFF4E0,stroke:#E09A1A,stroke-width:1.5px,color:#4A3000
    classDef good fill:#E9F7EF,stroke:#2E9E5B,stroke-width:1.5px,color:#0E3B22
    classDef stop fill:#FDECEC,stroke:#D64545,stroke-width:1.5px,color:#4A0F0F
```

- 체크아웃은 `fos-skills@inline` 이라는 이름으로 불러온다. 커밋하지 않은 변경도 읽는다.
- 설치본 `fos-skills@fos-skills` 도 함께 켜져 있다. 같은 이름의 스킬 가운데 어느 쪽이 불리는지는 실측하지 못했다.
- 그래서 스킬을 부른 뒤 본문 앞의 `Base directory for this skill` 줄로 어느 복사본인지 확인한다.

스크립트만 고쳤으면 세션 없이 체크아웃의 스크립트와 테스트를 직접 실행한다. 체크아웃의 `orch` 명령을 돌리는 방법은 [기여 문서](../../../contributing.md#고치는-동안)에 있다.

### 체크아웃을 가리키는 개인 링크

`~/.claude/scripts/` 의 훅 링크와 `~/.claude/rules/korean-core.md` 는 체크아웃을 가리킨다. 이 둘은 체크아웃에서 고치면 push 하지 않아도 바로 반영된다.

설치된 스킬은 main 에 머지된 내용을 읽는다. 그래서 머지하기 전에는 둘의 내용이 다를 수 있다.

개인 링크를 걸 때는 아래를 따른다.

- 설치 캐시가 아니라 체크아웃의 경로를 가리킨다. 캐시 경로에는 버전이 들어 있어 갱신마다 바뀐다.
- 옛 `.py` 이름의 링크는 `.ts` 이름으로 다시 건다. 옛 이름의 파일은 korean-check 3.0.0 과 browser 3.0.0 에서 지웠다. `browser-driver` 명령의 링크는 browser 스킬의 `node browser_driver.ts install` 로 다시 건다.
- `~/.claude/settings.json` 에 한국어 편집 훅을 직접 걸어 두었으면 지운다. 플러그인이 같은 훅을 걸어 알림이 두 번 온다.
