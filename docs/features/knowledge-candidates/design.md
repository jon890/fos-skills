# orch: 작업 세션의 지식 후보를 모아 맥락 문서 저장소로 넘기기 기술 설계

스펙: [spec.md](spec.md)

코드 경로는 `skills/orch/scripts/` 기준이다. `<orch>` 는 `lib/paths.ts` 의 `orchDir` 이 정한 orch 작업 폴더다.
"맥락 저장소" 는 스펙의 맥락 문서 저장소, "아침 처리" 는 [orch-folder-roles 설계](../orch-folder-roles/design.md)의 `orch night morning` 이다. "묶음 날짜" 는 그 설계의 `nightDate(now)`(한국 시간 06시 경계)다.

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | `templates/spec-common.md` 에 "지식 후보 보고" 절과 `orch-rule: knowledge-candidates` 규칙 줄을 더한다. 세 후보의 경계(스펙 DECISION1)는 새 `references/knowledge-candidates.md` 가 갖고, 절과 `references/study-candidates.md` 가 그 문서를 가리킨다. 새 명령 `orch knowledge add` 가 후보 하나를 `<orch>/knowledge/<id>.md` 파일 하나로 쓴다. 끝 보고의 "지식 후보 N건" 또는 "지식 후보 없음" 은 공통 지시서 규칙 줄이 요구한다 |
| REQ2 | `add` 는 `--layer`, `--topic`, `--fact` 가 비면 저장하지 않고 `KNOWLEDGE-MISSING <칸>` 과 종료 코드 2 를 낸다. `--source` 가 비면 상태 `보류` 로 저장한다. 출처는 비었는지만 본다. 설정 `knowledge.layers` 가 있으면 층 값이 그 안에 있어야 하고, 없으면 층 값을 보지 않는다 |
| REQ3 | 코디네이터도 같은 `orch knowledge add` 를 부른다. 명령은 부른 곳이 워크트리여도 `pathOf('knowledge')`(주 checkout 의 orch 폴더)에 쓰므로 자리와 꼴이 같다. 사실 줄의 `적은 곳` 만 다르다(`worker <워크트리 이름>` 또는 `코디네이터`) |
| REQ4 | 새 `core/knowledge-secrets.ts` 가 비밀값 꼴과 이메일 주소를 찾는 순수 함수다. `add` 가 모든 입력 칸에 대해 저장 전에 부르고, 걸리면 `KNOWLEDGE-SECRET <칸> <꼴 이름>` 과 종료 코드 1 로 끝난다. 걸린 값은 출력하지 않는다 |
| REQ5 | `add` 는 잠금 안에서 같은 후보(층, 주제, 종류, 그리고 종류에 따라 원본 문서나 고칠 쪽이 같은 것)를 찾는다. `보류`, `후보` 가 있으면 사실 줄을 더하고, `뺌` 이면 쓰지 않고 `KNOWLEDGE-DROPPED <id> <이유>` 를 내며, `보냄` 이나 `넘김` 뿐이면 새 후보를 만들고 `이전` 칸에 그 후보 id 를 적는다. 묶음은 `이전` 후보의 요청이나 PR 을 겹침 칸에 보인다. 보류 후보에 출처가 있는 사실이 더해지면 상태를 `후보` 로 바꾼다 |
| REQ6 | 묶음을 만들 때 후보마다 설정 `knowledge.search` 명령을 주제로 부르고 TSV 출력의 `<층>/<파일>` 경로를 `겹침` 에, 없으면 `새 쪽` 을, 실패하면 `겹침 확인 못 함: <이유>` 를 적는다. 검색 실패는 묶음을 막지 않는다 |
| REQ7 | `add --repo-doc <경로>` 로 적은 후보는 종류가 `저장소 문서` 다. 묶음의 별도 절 "이 저장소 문서 고침" 에만 보이고 보내는 본문에서 빠진다. 사용자가 고르면 코디네이터가 이 저장소의 문서 PR 로 처리하고 `orch knowledge set --status 넘김 --note <PR 주소>` 로 닫는다 |
| REQ8 | 아침 처리가 밤사이 기록 단계 뒤에 `orch knowledge bundle` 과 같은 묶음 단계를 부른다. 단계는 묶음 날짜마다 한 번 묶음 본문을 만들고 `KNOWLEDGE-BUNDLE <날짜> <본문 경로> <요약>` 을 낸다. 넘길 후보도 고침 후보도 없으면 아무것도 내지 않는다. 묶음에는 적은 날짜와 상관없이 정하지 않은 후보가 모두 들어간다. 그날 카드까지 올라간 뒤 다시 돌면 `KNOWLEDGE-BUNDLED <날짜>` 만 낸다 |
| REQ9 | 코디네이터가 묶음 본문을 content-preview 로 HTML 로 만들어 카드 `knowledge-<날짜>` 를 `--kind post` 로 하나 올린다. 뺄 후보는 카드의 "고쳐 달라" 메모나 채팅으로 받아 `set --status 뺌` 으로 빼고 `bundle --rebuild` 뒤 같은 id 로 다시 올린다. 승인되면 `orch knowledge send --card <id> --version <버전>`(채팅 승인이면 `--chat`)을 부른다. 이 명령만 맥락 저장소로 보내고, 카드 확인을 통과하기 전에는 아무것도 보내지 않는다 |
| REQ10 | `send` 는 맥락 저장소 메인에 전송 ID 를 단 요청 하나를 보내고 보낸 후보를 `보냄: R<번호> <날짜>` 로 바꾼다. 아침 처리의 묶음 단계는 먼저 `syncReplies` 로 요청의 결과를 읽어 `넘김: <PR>` 이나 `뺌: <이유>` 로 바꾼다. 받는 메인이 없으면 `send --direct` 가 보낼 본문만 만들고 후보를 `보냄: 직접 <날짜>` 로 바꾸며, 코디네이터가 그 저장소 워크트리에서 처리한 뒤 `set` 으로 결과를 적는다. 요청 번호 없이 보내기가 실패하면 후보 상태를 바꾸지 않고 `KNOWLEDGE-SEND-FAIL <이유>` 를 낸다. 번호가 남은 실패는 `보냄` 으로 두고 회신을 기다린다 |
| REQ11 | 고침 후보는 두 길로 생긴다. 에이전트가 `add --fix <쪽 경로>` 로 적거나, 묶음을 만들 때 겹침 검색 출력의 마지막 확인 날짜가 `knowledge.stale_days`(기본 365일)보다 오래면 묶음 단계가 종류 `기존 쪽 고침` 후보를 만든다. 묶음의 "기존 쪽 고침" 절에 쪽 경로와 고칠 이유가 보인다 |
| REQ12 | 설정 `knowledge.repo` 가 없으면 `add` 와 묶음 단계는 그대로 돈다. 묶음 본문 첫 줄과 `KNOWLEDGE-BUNDLE` 줄에 `맥락 문서 저장소 설정이 없다` 와 설정 명령을 붙이고 겹침 검색은 하지 않는다. `send` 는 `KNOWLEDGE-NO-CONFIG` 와 설정 방법을 내고 종료 코드 0 으로 끝나며 카드와 상태를 바꾸지 않는다 |

## 책임과 경계

| 모듈 | 맡는 것 | 바뀌는 PR |
| --- | --- | --- |
| `lib/paths.ts` | `knowledge` 이름(`knowledge/`)을 `NAMES` 에 더한다. 다른 모듈은 경로 문자열을 갖지 않는다 | 1 |
| `core/topic.ts`(새) | 주제 정규화 `sameTopic`. `lib/study.ts` 에서 옮기고 `lib/study.ts` 는 다시 내보낸다. core 는 core 만 import 한다는 경계 검사(`tests/core-boundary.spec.ts`) 때문이다 | 1 |
| `core/knowledge.ts`(새) | 후보 파일의 머리와 사실 줄 읽기, 쓰기, 상태 전이, 같은 후보 판정, 회신 줄 파싱. 파일을 열지 않는 순수 함수다 | 1, 2 |
| `core/knowledge-secrets.ts`(새) | 비밀값 꼴과 이메일 주소 찾기. 꼴 목록과 이름을 갖는다 | 1 |
| `lib/knowledge.ts`(새) | 폴더 읽기, 잠금 안의 쓰기, 설정 읽기. PR 2 에서 묶음 단계, `syncReplies`, `send` 를 더한다 | 1, 2, 3 |
| `lib/knowledge-due.ts`(새) | `bundleDue`. 파일만 읽어 오늘 묶음 단계가 할 일이 있는지 판정한다. Orca, 보드, 요청 모듈을 import 하지 않는다 | 2 |
| `knowledge/knowledge.ts`(새, `orch knowledge add|list|set|bundle|send`) | 명령 인자와 출력 줄. 판정은 위 모듈에 맡긴다 | 1, 2 |
| `lib/commands.ts` | `knowledge` 묶음 등록. `add`, `list`, `set` 은 Run 이 필요 없고, `bundle`, `send` 는 Run 문맥과 메인 확인(`guardWrite`)을 거친다 | 1, 2 |
| `core/config.ts`, `core/config-schema.ts` | `SECTIONS` 에 `knowledge` 를 더하고 아래 "설정" 표의 키를 둔다 | 1, 2, 3 |
| `night/night-log.ts`, 훅과 루프 단계(폴더 역할 PR 3 이 만든다) | `morning` 이 밤사이 기록 단계와 그 잠금을 끝낸 뒤 묶음 단계를 부른다. 훅, `orch doctor` 의 `NIGHT-LOG` 줄, 루프 단계의 "아침에 할 일이 있다" 판정에 `bundleDue` 를 더한다 | 2 |
| `templates/spec-common.md`, `references/knowledge-candidates.md`(새), `references/study-candidates.md`, `SKILL.md` | 적는 기준, 세 후보의 경계, 아침 묶음과 카드, 보내기 절차 | 1, 2 |

의존 방향은 지금과 같다. 명령이 `lib/` 를 부르고 `lib/` 는 `core/` 의 순수 규칙을 부른다.
`lib/knowledge.ts` 와 `lib/knowledge-due.ts` 는 `lib/night-log.ts` 의 `nightDate` 를 쓴다. `lib/night-log.ts` 는 지식 모듈을 부르지 않는다. 두 판정을 합치는 자리는 훅, 루프 단계, doctor, `morning` 명령이다.
요청 보내기와 결과 읽기는 `lib/requests.ts`, `lib/main-coordinator.ts` 의 연동 함수(전송 ID 보내기, 송신 쪽 조회)를 쓰고 요청 기록 꼴을 바꾸지 않는다.
카드는 명령이 올리지 않는다. 외부 게시 카드의 미리보기는 content-preview 생성기가 만든 HTML 만 받는다(`board/board-approval.ts` 의 post 검사, `references/replying.md` 의 사용자 결정 2026-12-11). 묶음 본문을 HTML 로 만드는 일은 코디네이터가 content-preview 스킬로 하고, orch 명령은 다른 스킬의 스크립트를 부르지 않는다.

이 기능이 맡지 않는 것은 스펙 범위 밖 그대로다. 맥락 저장소의 쓰는 규칙, 층 판단, 쪽 초안과 PR 은 그 저장소의 스킬이 한다.

## 인터페이스와 데이터

### 데이터 자리와 주인

| 데이터 | 자리 | 쓰는 쪽 | 지우는 때 |
| --- | --- | --- | --- |
| 지식 후보 | `<orch>/knowledge/<id>.md` | `orch knowledge add`, `set`, `send`, 묶음 단계 | 명령이 지우지 않는다(공부 후보와 같다) |
| 묶음 진행 표시 | `<orch>/state/knowledge.json` | 묶음 단계, `send` | 묶음 단계가 30일 지난 날짜 항목을 지운다. 그 항목의 요청으로 보낸 후보가 아직 `보냄: R<번호>` 이면 회신을 읽을 전송 정보가 필요하므로 지우지 않는다 |
| 묶음 본문과 보낼 본문 | `<orch>/previews/knowledge-<날짜>/` | 묶음 단계, `send`, 코디네이터(HTML) | 미리보기 규칙(카드가 닫히면 옮긴다) |

`references/overlay.md` 의 "작업 산출물의 자리와 지우는 때" 표, `docs/data-schema.md` 의 orch 폴더 표와 state 표, "config.json 에 더하는 절" 에 줄을 더한다. 그 표들이 자리의 원본이다.

### 후보 파일

```markdown
---
종류: 새 사실
층: team
주제: 배포 서버의 DNS 설정 변경
상태: 후보
적은 날: 2026-12-12
겹침:
원본 문서:
고칠 쪽:
이전:
---
- 2026-12-12 운영 담당에게 요청해야 바뀐다 | 출처: <링크나 메일 제목> | 적은 곳: worker knowledge-candidates-design
```

- 파일 이름은 `<적은 날>-<층과 주제 정규화 값의 sha256 앞 8자>.md` 이고 확장자를 뗀 것이 id 다. 같은 이름이 있으면 `-2`, `-3` 을 붙인다(보낸 주제를 같은 날 다시 적을 때).
- `적은 날` 은 공부 후보처럼 로컬 날짜(`localDate`)다. 묶음은 적은 날을 보지 않으므로 06시 경계를 쓰지 않는다.
- 머리 꼴은 공부 후보(`lib/study.ts`)와 같다. 한 줄 `<칸>: <값>` 이고, 모르는 칸은 읽지 않고 고칠 때도 그대로 둔다.
- `종류` 는 `새 사실`, `기존 쪽 고침`, `저장소 문서` 가운데 하나다. `고칠 쪽` 은 고침일 때, `원본 문서` 는 저장소 문서일 때만 채운다.
- 머리 뒤 본문은 사실 줄 목록이다. 한 줄에 사실 하나와 출처, 적은 곳을 ` | ` 로 나눈다. 입력 칸에 ` | ` 나 줄바꿈이 있으면 `add` 가 종료 코드 2 로 거절한다. 출처가 비면 `출처: 없음` 이다. 회신의 거절 이유 같은 메모는 `  - 메모: <글>` 들여쓴 줄로 남긴다.
- 같은 후보 판정 키는 층, 정규화한 주제, 종류, 그리고 `저장소 문서` 면 `원본 문서`, `기존 쪽 고침` 이면 `고칠 쪽` 이다. 같은 주제라도 종류가 다르면 다른 후보라, 저장소 문서의 사실이 맥락 저장소로 보내는 파일에 섞이지 않는다.
- 상태 칸의 첫 낱말이 상태다: `보류`, `후보`, `보냄: R<번호> <날짜>`, `보냄: 직접 <날짜>`, `넘김: <PR 주소>`, `뺌: <이유>`.

| 지금 상태 | 바뀌는 상태 | 바꾸는 쪽 |
| --- | --- | --- |
| 보류 | 후보 | 출처가 있는 사실이 더해질 때 `add` |
| 보류, 후보 | 뺌 | 사용자 결정으로 코디네이터가 `set` |
| 후보 | 보냄 | `send` |
| 보냄: R<번호> | 넘김, 뺌, 후보 | `syncReplies`(아래 "보낸 결과 읽기") |
| 보냄 | 넘김, 뺌 | 코디네이터가 `set`. 직접 처리했거나 회신 꼴이 달라 사용자에게 확인받았을 때 |
| 후보(저장소 문서) | 넘김, 뺌 | 코디네이터가 문서 PR 뒤 `set` |

같은 주제에 사실을 더할 수 있는 후보는 `보류` 와 `후보` 뿐이다. `보냄` 파일에 사실을 더하면 보내지 않은 사실이 회신과 함께 닫히기 때문이다.
같은 이유로 `send` 는 승인 범위 밖의 사실 줄(묶은 뒤 더해진 줄)을 보내기 전에 새 `후보` 파일로 떼어 내고 `이전` 칸에 원래 후보 id 를 적는다. 원래 파일에는 승인된 줄만 남은 채 `보냄` 이 된다.

### 명령

| 명령 | 출력 줄과 종료 코드 |
| --- | --- |
| `orch knowledge add --layer L --topic T --fact F [--source S] [--fix 쪽 경로 \| --repo-doc 경로]` | `KNOWLEDGE-ADDED <id> <상태>`, `KNOWLEDGE-MERGED <id> <상태>` 와 0. 문서에 같은 사실이 있으면 표준 오류에 `KNOWLEDGE-DOCUMENT-MATCH "<문서 경로>"`. `KNOWLEDGE-DROPPED <id> <이유>`, `KNOWLEDGE-SECRET <칸> <꼴>`, `KNOWLEDGE-LAYER <값> <허용 목록>` 과 1. 빠진 칸, 금지 글자는 2 |
| `orch knowledge list [--open]` | `<id>\t<종류>\t<층>\t<상태 칸>\t<주제>` 와 0 |
| `orch knowledge set --id ID --status 뺌\|넘김 --note 글` | `KNOWLEDGE-SET <id> <상태 칸>` 와 0. 표에 없는 전이는 1 |
| `orch knowledge bundle [--rebuild]` | 아침 처리와 같은 묶음 단계를 혼자 돌린다. `--rebuild` 는 오늘 묶음을 지금의 후보로 다시 만든다 |
| `orch knowledge send --card ID (--version V \| --chat) [--direct]` | `KNOWLEDGE-SENT R<번호> <후보 수>`, `KNOWLEDGE-ALREADY-SENT R<번호>`, `KNOWLEDGE-DIRECT <본문 파일>`, `KNOWLEDGE-SELF <본문 파일>`, `KNOWLEDGE-NO-MAIN <저장소>`, `KNOWLEDGE-NO-CONFIG <설정 명령>` 과 0. `KNOWLEDGE-SEND-FAIL <이유>`, `APPROVAL-REJECT <이유>` 와 1 |

worker 의 끝 보고 꼴과 적는 기준은 공통 지시서 틀이, 출력 줄의 뜻과 코디네이터 절차는 `references/knowledge-candidates.md` 가 소유한다.

### 묶음 단계와 진행 표시

```json
{ "syncedOn": "2026-12-12", "days": { "2026-12-12": {
  "candidates": { "2026-12-11-3f9a0c1d": 2, "2026-12-12-a01b22cd": 1 },
  "approved": null, "delivery": null, "run": null } } }
```

`candidates` 는 묶은 후보 id 와 그때의 사실 줄 수다. `approved` 는 승인을 확인한 카드 `{ card, version | "chat" }`, `delivery` 는 전송 ID 와 요청 번호, `run` 은 처음 보낸 Run 이다. 전송 ID 와 `run` 은 요청을 보내기 전에 적고, 요청 번호는 받은 뒤 적는다.

묶음 단계의 차례는 이렇다. 아침 처리에서는 밤사이 기록 단계와 그 잠금이 끝난 뒤 돈다.

1. `syncReplies`: `보냄: R<번호>` 후보의 회신을 읽어 상태를 바꾼다.
2. 오늘 날짜 항목이 있고 승인 파일(`state/approvals.json`)에 카드 `knowledge-<날짜>` 가 있으면 `KNOWLEDGE-BUNDLED <날짜>` 만 내고 끝낸다. 항목은 있는데 카드가 없으면(본문을 만든 뒤 끊겼거나 코디네이터가 아직 올리지 않았다) 3단계부터 지금 후보로 다시 골라 본문을 다시 쓰고 `KNOWLEDGE-BUNDLE` 을 한 번 더 낸다. 카드를 올리기 전이라 사용자가 본 것이 없으므로, 그 사이 생긴 후보도 함께 보인다. `--rebuild` 는 이 단계를 건너뛰고 3단계부터 다시 고른다. 다만 오늘 항목에 `approved` 가 이미 있으면(승인을 받아 보내기를 시작했다) 다시 만들지 않고 `KNOWLEDGE-REBUILD-REFUSED <날짜>` 와 종료 코드 1 로 끝난다. 그 뒤 생긴 후보는 다음 아침 묶음에 들어간다. 날짜 항목 하나가 전송 기록 하나만 갖게 해, 회신을 기다리는 전송 정보가 덮이지 않게 하려는 것이다.
3. 묶을 후보를 고른다: 상태가 `후보` 인 모든 파일. `보냄` 후보는 "회신 기다림" 절에 요청 번호, 보낸 날, 요청 상태와 함께 보이고 다시 보내지 않는다. `보류` 는 개수로만 센다.
4. 설정이 있으면 잠금 밖에서 `새 사실` 과 `기존 쪽 고침` 후보마다 겹침 검색을 하고, 오래된 쪽을 고침 후보로 만든다(PR 3).
5. 넘길 후보(`새 사실`, `기존 쪽 고침`)도 `저장소 문서` 후보도 없으면 아무것도 쓰거나 내지 않는다. 보류와 회신 기다림만 있는 날도 같다.
6. 잠금 안에서 진행 표시에 오늘 항목을 쓰고, 묶음 본문 `previews/knowledge-<날짜>/bundle.md` 를 쓴다. 지난 날짜의 열린 `knowledge-*` 카드는 `cancelled`(이유 `replaced`)로 닫는다. 그 카드의 후보는 아직 `후보` 라 오늘 묶음에 들어 있다. 그 뒤 `KNOWLEDGE-BUNDLE <날짜> <본문 경로> 층별 <층>=<수>… 새 쪽 <수> 겹침 <수> 확인 못 함 <수> 고침 <수> 보류 <수> 저장소 문서 <수> 회신 기다림 <수> 회신 꼴 다름 <수>` 를 낸다.

묶음 본문의 절은 새 사실(층별), 기존 쪽 고침, 이 저장소 문서 고침, 회신 기다림, 개수 줄이다. 후보마다 id, 주제, 사실 줄, 겹침 표시가 보인다. 설정이 없으면 첫 줄이 설정 없음 안내다.
코디네이터는 `KNOWLEDGE-BUNDLE` 을 보면 본문을 content-preview(GitHub 미리보기)로 HTML 로 만들고 `orch board approval add knowledge-<날짜> --kind post --preview <HTML>` 로 카드를 올린 뒤 채팅에 요약해 보고한다. 카드의 `then` 은 "빼지 않은 후보를 맥락 문서 저장소로 보낸다" 다. 다시 올릴 때(`--rebuild` 뒤)는 `--keep-open` 없이 같은 id 로 올려 열린 카드를 바꾼다.

`bundleDue` 는 파일만 읽어 참을 낸다: 오늘 날짜 항목이 없고 상태가 `후보` 인 파일이 하나 이상이거나, 오늘 항목은 있는데 승인 파일에 그 카드가 없거나, 상태가 `보냄: R<번호>` 인 파일이 있고 진행 표시의 `syncedOn` 이 오늘이 아닐 때다. 보류만 있는 날은 거짓이다.
`syncReplies` 는 돈 날짜를 진행 표시의 `syncedOn` 에 적는다. 넘길 새 후보가 없고 보낸 후보만 있는 날에도 아침 처리가 돌아 회신을 읽기 위해서다. 회신만 읽고 묶을 것이 없으면 5단계에서 끝나고, 상태가 바뀐 후보는 `KNOWLEDGE-REPLY <id> <상태 칸>` 줄로 알린다. 완료됐는데 회신 꼴이 다른 요청은 묶을 후보가 없어도 `KNOWLEDGE-REPLY-MISMATCH R<번호> <후보 수>` 를 낸다. 코디네이터는 이 줄을 보면 요청 결과를 사용자에게 보이고 후보마다 넘김이나 뺌을 확인받아 `set` 으로 적는다. 이 줄은 `syncedOn` 이 바뀌는 날마다 한 번 나오므로 처리할 때까지 다음 아침에도 다시 나온다.

### 보내기

`send` 의 차례는 이렇다. 모두 같은 잠금 안에서 진행 표시와 후보를 읽고 쓴다.

1. 설정이 없으면 `KNOWLEDGE-NO-CONFIG`. 카드 id 의 날짜 항목이 없으면 1.
2. 항목에 `approved` 가 이미 이 카드로 있으면 카드 확인을 건너뛴다(앞 실행이 승인을 받고 보내기에서 끊겼다). `delivery` 에 요청 번호가 있으면 `KNOWLEDGE-ALREADY-SENT` 로 끝낸다.
3. 받는 메인을 찾는다(`findReceivingMain`). 없고 `--direct` 가 없으면 `KNOWLEDGE-NO-MAIN <저장소>` 와 `--direct` 안내를 내고 카드를 쓰지 않고 끝낸다. 받는 메인의 Run 이 지금 Run 이거나 앞선 전송 시도에 적힌 송신 Run 이면 묶어 둔 사실만 `self.md` 에 쓰고 `KNOWLEDGE-SELF <파일>` 를 낸다. 카드, 진행 표시, 후보 상태는 그대로다. `set` 으로 처리 결과를 적을 때 본문에 없던 사실을 새 후보로 떼어 낸다.
4. 카드를 확인한다. `--version` 이면 `approval check` 와 같은 함수를 부른다(통과하면 카드가 `used` 가 된다). `--chat` 이면 사용자가 채팅으로 승인한 경우라 카드를 `cancelled`(이유 `chat`)로 닫는다(`references/replying.md` 의 채팅 승인 규칙). 통과하면 바로 `approved` 와 전송 ID, 지금 Run 을 `run` 에 적는다. 앞 실행이 이미 `run` 을 적었으면 그 값을 그대로 쓴다. 받는 저장소는 원본 저장소, 송신 Run, 전송 ID 가 모두 같을 때만 같은 요청으로 보므로(`references/requests.md` 의 연동 절), 다른 Run 에서 다시 보내도 처음 Run 으로 보내야 중복이 생기지 않는다.
5. 보낼 후보를 고른다: 항목의 후보 가운데 지금 상태가 `후보` 이고 `저장소 문서` 가 아닌 것. 사실 줄은 항목에 적은 수까지만 넣는다. 그보다 많으면 넘는 줄을 새 `후보` 파일로 떼어 내 다음 묶음에 남긴다.
6. `previews/knowledge-<날짜>/send.md` 를 쓴다. `--direct` 면 후보를 `보냄: 직접 <날짜>` 로 바꾸고 `KNOWLEDGE-DIRECT <파일>` 로 끝낸다. 코디네이터는 그 저장소 워크트리에서 그 저장소의 스킬로 처리하고 후보마다 `set` 으로 결과를 적는다.
7. 전송 ID `knowledge-<날짜>-<승인 버전 또는 chat>` 와 적어 둔 `run` 으로 요청을 보낸다(`orch request send --delivery-id` 와 같은 함수, 제목 `지식 묶음 <날짜>`). 응답에 요청 번호가 있으면 성공이든 `REQUEST-SEND-UNCONFIRMED` 든 Orca 알림 거절(`REQUEST-SEND-FAIL`)이든 받는 저장소에 기록이 남은 것이다(`references/requests.md` 의 연동 절). 이때는 `delivery` 에 번호를 적고 후보를 `보냄: R<번호> <날짜>` 로 바꾼다. 받는 쪽 루프가 기록된 요청을 다시 전달하고, 회신은 `syncReplies` 가 읽는다. 요청 번호 없이 실패했을 때만(대상 저장소를 못 찾음, 사용법 오류, 기록 전 거절) 후보 상태를 그대로 두고 `KNOWLEDGE-SEND-FAIL` 을 낸다. `approved` 와 `run` 이 남아 있으므로 같은 명령을 다시 부르면 카드를 다시 누르지 않고 같은 전송 ID 로 다시 보낸다. 받는 저장소는 같은 전송 ID 에 기존 번호를 돌려주므로 두 번 생기지 않는다.

### 보내는 본문

본문은 후보마다 절 하나이고, 절 머리 줄 `### <후보 id>` 아래에 `종류`, `제안 층`, `주제`, `겹침`, `고칠 쪽`, `고칠 이유` 칸과 사실 줄을 그대로 둔다. 맥락 저장소 쪽 스킬이 이 본문을 읽어 층을 정하고 쪽을 쓴다.
본문 끝에는 받는 쪽에 요청하는 완료 꼴(아래)을 적는다.

### 보낸 결과 읽기

`syncReplies` 는 진행 표시의 `delivery` 와 `run` 으로 송신 쪽 조회(`orch request get --to <knowledge.repo> --repo <이 저장소> --run <보낸 Run> --delivery-id <ID> --json` 과 같은 함수)를 부른다. 요청 기록은 받는 저장소에만 있으므로 이 조회가 유일한 읽는 길이다.
받는 쪽에 요청하는 완료 꼴은 `orch request done <번호> --scope-version <버전> --result-file <JSON>` 이다. `merged_prs` 는 마무리가 기록한 PR 과 같게 두고, `summary` 에 후보마다 한 줄을 탭으로 나눠 쓴다.

```text
<후보 id><탭>넘김<탭><PR 주소>
<후보 id><탭>뺌<탭><이유>
```

| 요청 상태와 결과 | 후보 상태 |
| --- | --- |
| `done` 이나 `failed` 이고 그 후보의 줄이 있다 | 줄대로 `넘김` 이나 `뺌` |
| `done` 인데 `summary` 가 비었거나 그 후보의 줄이 없다(예: 받는 쪽 PR 마무리의 자동 완료) | 바꾸지 않는다. 묶음에 "회신 꼴 다름" 으로 보이고, 코디네이터가 사용자에게 확인받아 `set` 으로 적는다 |
| `failed` 이고 그 후보의 줄이 없다 | `후보` 로 돌린다. 실패 이유를 메모 줄로 남긴다. 다음 묶음에 다시 들어간다 |
| `rejected` | 묶음 전체를 거절한 것이므로 줄이 없는 후보는 모두 `뺌: <거절 이유>` |
| `sent`, `accepted`, `held` | 바꾸지 않는다. 묶음의 "회신 기다림" 절에 보인다 |
| 조회 실패 | 바꾸지 않고 `KNOWLEDGE-REPLY-UNKNOWN R<번호> <이유>` 를 낸다 |

이 본문 꼴과 완료 꼴은 맥락 저장소 쪽이 2026-12-12 칸 이름과 값 그대로 받기로 확정했다. 받는 쪽은 회신을 그쪽 PR 이 머지되거나 닫힌 뒤 보낸다. 제안 층은 `team` 과 `company` 만 받고, 다른 층의 후보는 받는 쪽이 `뺌` 과 이유로 회신한다.

### 공개 층

층이 `공개` 인 후보의 보내기, 받는 쪽 처리, 회신 꼴의 원본은 [공개 지식 저장소 설계](../knowledge-public-repo/design.md) 다. 이 기능의 흐름에 더하는 것은 아래뿐이다.

- 보낼 후보가 모두 공개 층이면 첫 승인 때 후보와 사실을 진행 표시의 `public` 에 고정하고, 전송 ID `knowledge-public-<날짜>-<버전>` 과 버전 있는 데이터 블록으로 보낸다. 다른 층과 섞인 묶음은 보내지 않는다.
- 회신은 처음 고른 목적지에서 읽고, 공개 요청만 `<후보 id>\t미반영\t<이유>` 줄을 `뺌: 미반영: <이유>` 로 읽는다. 공개 층은 뺀 주제를 다시 적으면 새 후보가 된다.
- `knowledge.public_remote` 가 있으면 공개 층 후보의 겹침은 원격 기본 브랜치 고정 커밋의 공개 문서와 대조한다. 오래된 공개 문서는 오늘 후보가 없어도 고침 후보가 되고, 같은 확인 날짜로 만든 고침을 뺐으면 다시 만들지 않는다(`publicFixBlocked`).

### 겹침 검색

`knowledge.search` 는 argv 배열이고, 맨 뒤에 주제를 인자로 붙여 맥락 저장소 주 checkout 에서 부른다. 검색은 읽기만 한다고 본다.
맥락 저장소 쪽 계약(2026-12-12 확정)에 따라 검색 명령은 `--tsv` 출력을 낸다. 결과마다 한 줄이 `<층>/<층 안의 파일>\t<마지막 확인 날짜 또는 ->` 다. `--json` 과 같이 쓰지 못한다. 설정 예는 `["python3", "context/find.py", "--root", "context", "--tsv"]` 다.
겹침 칸에는 `<층>/<파일>` 경로를 적고, 같은 경로는 한 번만 적는다. 빈 출력은 `새 쪽` 이다.
한 번에 `knowledge.search_timeout_sec`(기본 20초)를 넘기거나, 종료 코드가 0 이 아니거나, 비지 않았는데 꼴에 맞는 줄이 하나도 없으면 그 후보만 `겹침 확인 못 함: <이유>` 다. 꼴에 맞지 않는 줄은 건너뛴다. 묶음 하나의 검색은 모두 합쳐 120초까지이고, 넘으면 남은 후보는 `겹침 확인 못 함: 검색 시간 한도` 다.
`이전` 칸이 있는 후보는 겹침 칸 앞에 이전 후보의 요청 번호나 PR 주소를 함께 보인다. 넘긴 PR 이 아직 머지 전이면 검색이 그 쪽을 찾지 못하기 때문이다(스펙 REQ5).

오래된 쪽 판정(REQ11)에 쓸 마지막 확인 날짜는 검색 출력의 둘째 칸이다. `-` 이거나 날짜 꼴이 아니면 그 쪽은 "날짜 모름" 이고 오래된 쪽으로 보지 않는다. 묶음 본문에는 날짜 모름 개수만 보인다.
오래된 쪽으로 만드는 고침 후보는 층이 경로의 첫 조각, 주제가 그 경로, 사실이 `마지막 확인 <날짜>, 기준 <날수>일`, 출처가 `실측 <날짜>, <경로> 의 검색 결과` 다. 출처가 있으므로 `후보` 로 만들어진다. `고칠 쪽` 이 같은 후보가 열려 있거나 `뺌` 이면 만들지 않는다. 사용자가 뺀 고침을 `bundle --rebuild` 나 다음 묶음이 다시 만들지 않게 하려는 것이다(스펙 REQ9).
설정 `knowledge.layers` 가 있고 경로의 층이 그 밖이면 만들지 않는다. 사람이 `add` 로 적을 때와 같은 층 규칙이다. 경로에 사실 줄 구분자나 비밀값 꼴이 있어도 만들지 않는다.

### 설정

| 키 | 값 | 없을 때 |
| --- | --- | --- |
| `knowledge.repo` | 맥락 저장소 경로나 이름. `orch request send --to` 와 같은 값이다 | REQ12 동작 |
| `knowledge.layers` | 적을 수 있는 층 이름 배열 | 층 값을 검사하지 않는다 |
| `knowledge.search` | 겹침 검색 argv 배열 | 모든 후보가 `겹침 확인 못 함: 검색 명령 설정 없음` |
| `knowledge.search_timeout_sec` | 검색 한 번의 시간 한도 | 20 |
| `knowledge.stale_days` | 오래된 쪽으로 보는 날수 | 365 |
| `knowledge.public_sources` | 받는 fos-skills 저장소의 공개 지식 송신 저장소 목록 | 공개 층 요청을 보류한다 |
| `knowledge.public_remote` | 공개 지식을 읽을 fos-skills 원격 | 공개 문서를 대조하거나 검색하지 않는다 |

`config.reference.jsonc` 는 스키마에서 만들어진다. 저장소마다 다른 값이라 오버레이가 아니라 `config.json` 에 둔다(스펙 범위의 "저장소별 설정 값").

### 비밀값 꼴

막는 꼴은 이메일 주소, GitHub 토큰(`ghp_`, `gho_`, `ghs_`, `github_pat_`), Slack 토큰(`xox[abpr]-`), AWS 접근 키(`AKIA` 와 대문자 16자), 개인 키 머리(`-----BEGIN … PRIVATE KEY-----`), JWT(`eyJ` 로 시작하는 점 세 조각), `sk-` 로 시작하는 API 키, 그리고 `password`, `passwd`, `secret`, `token`, `비밀번호`, `암호` 뒤에 `=` 나 `:` 와 빈칸(있어도 없어도 된다)을 지나 빈칸 없는 값이 오는 꼴이다.
그 밖의 규칙(사람 이름, 출처 꼴)은 맥락 저장소 검사가 본다(스펙 DECISION5).

## 실패와 일관성

- 후보 파일과 `state/knowledge.json` 을 고치는 모든 길(`add`, `set`, 묶음 단계, `syncReplies`, `send`)은 `<orch>/knowledge/.lock` 하나(`modules/file-lock.ts` 의 `withFileLock`) 안에서 읽고 판정하고 쓴다. 쓰기는 임시 파일 뒤 `rename` 이다. 여러 worker 가 같은 주제를 함께 적어도 사실 줄이 차례로 더해지고, `send` 의 상태 쓰기가 합친 사실을 덮지 않는다.
- 겹침 검색과 요청 보내기, 회신 조회처럼 오래 걸리는 일은 잠금 밖에서 한다. 잠금 밖에서 얻은 결과를 쓸 때는 잠금 안에서 후보 상태를 다시 읽고, 그 사이 상태가 바뀐 후보는 건너뛴다.
- 묶음 단계는 진행 표시와 본문을 쓴 뒤 줄을 낸다. 카드 올리기 전에 끊기면 다음 실행이 "항목은 있는데 카드가 없다" 를 보고 같은 후보로 본문과 줄을 다시 낸다. 카드를 올린 뒤에는 `KNOWLEDGE-BUNDLED` 만 나오므로 같은 날 같은 묶음이 두 번 가지 않는다.
- 날짜 항목은 날짜 기한(30일)으로만 지운다. 같은 날 후보가 모두 닫혀도 항목이 남아 있어 그날 다시 돈 아침 처리가 두 번째 묶음을 만들지 않는다.
- `send` 는 승인을 확인한 직후 `approved` 를 적고, 전송 ID 를 날짜와 승인 버전에서 정한다. 카드가 `used` 가 된 뒤 보내기가 실패해도 다시 부르면 카드를 다시 누르지 않고 같은 ID 로 보내며, 받는 쪽이 같은 번호를 돌려준다.
- 설정 확인과 받는 메인 확인은 카드 확인보다 앞이라, 보낼 수 없는 경우에 카드를 쓰지 않는다.
- 배포 순서: PR 1 은 혼자 동작한다(후보가 쌓이기만 한다). PR 2 는 폴더 역할 PR 3(밤사이 기록)이 머지된 뒤 시작한다. PR 3 은 PR 2 의 겹침 검색 결과를 더 쓴다.

## 검증 전략

| ID | 경계 | 방법 |
| --- | --- | --- |
| REQ1 | `templates/spec-common.md`, `add` | 틀에 절과 규칙 표지가 있고 `sync-common` 이 새 절을 옮기는지. 임시 orch 폴더에서 `add` 한 번이 파일 하나를 만드는지 |
| REQ2 | `add` | 층, 주제, 사실 각각 빈 경우 2 와 파일 없음. 출처 빈 경우 `보류`. 층 설정이 있을 때 밖의 값 1, 설정이 없을 때 아무 값 통과. 사실 줄 구분자나 줄바꿈이 든 입력 2 |
| REQ3 | `add` | 워크트리 cwd 와 주 checkout cwd 에서 부른 결과가 같은 폴더에 같은 꼴로 남는지 |
| REQ4 | `core/knowledge-secrets.ts`, `add` | 꼴마다 걸리는 예(콜론 뒤 빈칸 있는 꼴 포함)와 걸리지 않는 예(이메일 꼴이 아닌 `@` 가 든 글, 평범한 `token` 낱말). 걸린 값이 출력에 없는지 |
| REQ5 | `core/knowledge.ts`, `add` | 대소문자, 빈칸, 한글 NFD 차이의 같은 주제 합치기, 같은 주제의 `새 사실` 과 `--repo-doc` 이 다른 후보로 남는지, 뺀 주제 거절, 보낸 주제와 넘긴 주제의 새 후보와 `이전` 칸, 보류의 승격, 두 프로세스 동시 `add` |
| REQ6 | 묶음 단계 | 가짜 맥락 폴더와 가짜 검색 스크립트로 TSV 의 겹침 경로, 빈 출력의 새 쪽, 0 아닌 종료, 시간 초과, 꼴이 다른 출력, 전체 시간 한도 |
| REQ7 | `add --repo-doc`, 묶음 단계, `send` | 저장소 문서 후보가 묶음의 별도 절에만 있고 보낸 본문에 없는지 |
| REQ8 | `night morning`, `bundleDue`, 훅, 루프 단계 | 넘길 후보 있음과 없음, 보류만 있음, 카드 전과 뒤의 두 번째 실행, 후보가 모두 닫힌 날의 다시 실행, 날짜를 지난 후보가 다시 들어가는지, 06시 경계 전후, 지난 날 열린 카드가 닫히는지 |
| REQ9 | `send`, `set`, `bundle --rebuild` | 승인 뒤의 `--rebuild` 가 거절되고 전송 기록이 그대로인지, 가짜 승인 파일로 열린 카드, 고쳐 달라, 승인된 카드, 채팅 승인. 승인 전과 설정 없음, 받는 메인 없음에서 요청 기록이 생기지 않고 카드가 쓰이지 않는지. 승인 뒤 더해진 사실 줄이 보낸 본문에 없고 새 `후보` 파일로 남는지 |
| REQ10 | `send`, `syncReplies`, `bundleDue` | 보낸 후보만 있는 날 `bundleDue` 가 참이고 회신을 읽은 뒤 거짓인지, 새 후보 없는 날의 `KNOWLEDGE-REPLY-MISMATCH`, 다른 Run 에서 다시 부른 `send` 가 처음 Run 과 전송 ID 로 번호 하나를 받는지, 번호가 있는 알림 거절이 `보냄` 이 되고 번호 없는 실패만 `후보` 로 남는지, 30일 지난 날짜 항목이 회신 대기 중이면 남는지, 가짜 요청 기록으로 회신 줄의 넘김과 뺌, 요약이 빈 완료, `failed`, `rejected`, `held`, 보내기 실패 뒤 다시 부를 때 같은 전송 ID 로 번호가 하나인지, `--direct` 뒤 `set` |
| REQ11 | `add --fix`, 묶음 단계 | 자동 고침 후보를 뺀 뒤 `bundle --rebuild` 가 같은 쪽의 고침을 다시 만들지 않는지, 검색 출력의 확인 날짜가 기준 전후인 쪽, 날짜가 `-` 인 날짜 모름 쪽이 고침 후보가 되지 않는지, 같은 쪽의 고침 후보가 두 번 생기지 않는지 |
| REQ12 | `add`, 묶음 단계, `send` | 설정 없는 임시 저장소에서 세 명령의 종료 코드와 설정 없음 줄, 카드가 쓰이지 않는지 |

명령 테스트는 공부 후보 명령 테스트처럼 임시 저장소와 `ORCH_DIR` 로 돈다. Orca 와 요청 전송은 기존 요청 테스트의 가짜 전송을 쓴다.
실제 맥락 저장소로 묶음을 보내고 회신을 읽는 확인은 PR 2 의 verify 단계가 맡는다.

## 원칙 대조

- 후보 하나를 파일 하나로 두고 머리 칸과 본문을 나누는 꼴은 공부 후보(`lib/study.ts`)를 따른다(스펙 DECISION10). 같은 주제 정규화도 같은 함수를 core 로 옮겨 함께 쓴다. 공부 후보 파일 꼴은 바꾸지 않는다.
- 다른 저장소에 일을 넘기는 길은 [ADR-035](../../adr/035-orch-main-coordinator.md) 의 메인 코디네이터 요청이다. 새 전달 길을 만들지 않고, 연동 전송 ID 로 중복을 막고, 회신도 요청 기록의 결과 칸을 송신 쪽 조회로 읽는다. 요청 기록 꼴은 바꾸지 않는다.
- 하루 한 번 알림은 [orch-folder-roles 설계](../orch-folder-roles/design.md)의 "다른 기능과 겹치는 곳" 대로 새 훅을 만들지 않고 `night morning` 에 단계를 더한다. 06시 경계는 `nightDate` 하나를 쓰고, 훅의 판정은 파일만 읽는다는 그 설계의 제약을 `bundleDue` 도 지킨다.
- 외부 게시 카드의 미리보기는 content-preview 가 만든다는 사용자 결정(`references/replying.md`)과 실행 직전 `approval check`, 채팅 승인 규칙을 그대로 따른다. 그래서 카드는 명령이 아니라 코디네이터가 올린다.
- 작업 산출물의 자리는 `references/overlay.md` 표가 원본이다. 새 자리는 그 표에 더한다.
- ADR 은 만들지 않는다. 새 폴더와 명령은 기존 요청과 아침 처리 위에 얹히고, 되돌리기 어려운 구조 선택은 스펙 DECISION2 에서 사용자가 정했다.

## 다른 기능의 규칙 변경

- 공부 후보: `references/study-candidates.md` 의 적는 기준 절에 "팀이나 환경에서만 맞는 절차와 사실은 지식 후보로 적는다" 한 줄과 `references/knowledge-candidates.md` 링크를 더한다(스펙 DECISION1). `sameTopic` 은 `core/topic.ts` 로 옮기고 `lib/study.ts` 가 다시 내보내 공부 후보의 동작은 바뀌지 않는다.
- 폴더 역할(밤사이 기록): `orch night morning` 에 묶음 단계와 `KNOWLEDGE-*` 줄을 더하고, 훅과 `orch doctor` 의 `NIGHT-LOG` 줄, 루프 단계의 "처리할 것이 있다" 판정에 `bundleDue` 를 더한다. `references/night-log.md` 의 아침 보고 절차에 묶음 보고 한 줄을 더한다. 그 기능의 스펙은 바꾸지 않는다.
- 원격 인스턴스 분배: 원격 인스턴스의 worker 가 적은 후보는 그 인스턴스의 orch 폴더에 쌓이고 잃지 않는다. 사람 없는 원격 인스턴스의 아침 처리가 묶음 카드를 자기 보드에 올리면 아무도 보지 않는다. 폴더 역할 설계가 밤사이 기록의 같은 문제를 그 기능의 기술 설계에 넘겼으므로, 묶음도 같은 질문 전달 길로 보낼지 그 설계가 함께 정한다. 이 설계는 원격 인스턴스 쪽 동작을 정하지 않는다.

## 결정

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 후보 폴더와 파일 이름 | `<orch>/knowledge/<적은 날>-<층과 주제 해시 8자>.md`, `NAMES` 에 더한다 | 작성자 | 적는 쪽이 slug 를 지을 필요가 없다. `NAMES` 에 넣으면 폴더 기한 정리가 저절로 뺀다. 같은 주제 판정은 파일 이름이 아니라 머리 칸으로 해서 해시 충돌이 판정을 틀리게 하지 않는다 |
| DECISION2 | 같은 주제로 더한 사실의 자리 | 한 파일의 본문에 사실 줄을 더한다. 더할 수 있는 후보는 `보류`, `후보` 뿐이다 | 작성자 | 머리 칸은 한 줄 값이라 여러 사실과 출처를 담지 못한다. 보낸 파일에 더하면 보내지 않은 사실이 회신과 함께 닫혀 스펙 DECISION15 를 어긴다(독립 검토 지적) |
| DECISION3 | 카드를 올리는 쪽 | 묶음 단계는 본문과 진행 표시만 만들고, 코디네이터가 content-preview 로 HTML 을 만들어 카드를 올린다 | 작성자 | post 카드는 content-preview 생성기의 HTML 만 받는다(사용자 결정 2026-12-11). orch 명령이 다른 스킬의 스크립트를 부르면 설치 구성에 따라 깨진다 |
| DECISION4 | 회신 기다리는 후보를 다음 묶음에 넣는 방법 | 요청이 아직 열려 있으면 묶음의 "회신 기다림" 절에 요청 번호, 보낸 날, 요청 상태와 함께 보이고 다시 보내지 않는다. 요청이 `failed` 로 끝나고 그 후보의 줄이 없으면 `후보` 로 돌려 다시 보낸다 | 작성자 | 스펙 REQ10 대로 회신 없는 후보가 다음 묶음에 다시 보인다. 열린 요청에 같은 후보를 또 보내면 맥락 저장소에 같은 일이 두 번 생긴다. 오래 기다린 후보는 보낸 날이 보여 사용자가 `set` 으로 정할 수 있다 |
| DECISION5 | 후보별 회신의 꼴과 읽는 길 | 받는 쪽은 `done --scope-version --result-file` 의 `summary` 에 후보마다 탭으로 나눈 한 줄을 쓴다. 보내는 쪽은 전송 ID 로 송신 쪽 조회를 한다. 요약이 없는 완료는 "회신 꼴 다름" 으로 보이고 상태를 바꾸지 않는다 | 작성자 | 요청 기록 꼴을 바꾸지 않고 후보별 결과를 받는다. 받는 쪽 PR 마무리의 자동 완료는 요약이 비어 있어, 그때 후보를 되돌리면 같은 후보를 다시 보내게 된다(독립 검토 지적). 맥락 저장소 쪽 회신으로 꼴이 바뀌면 PR 2 가 이 절과 파서만 고친다 |
| DECISION6 | 겹침 검색 출력과 마지막 확인 날짜 | 검색 명령의 `--tsv` 출력(`<층>/<파일>\t<날짜 또는 ->`)을 읽고, 날짜도 그 출력의 둘째 칸에서 읽는다. 읽지 못하면 날짜 모름으로 보고 고침 후보로 올리지 않는다 | 작성자 | 맥락 저장소 쪽 계약(2026-12-12)을 따른다. 첫 답의 JSON 출력은 파일 경로에 층 이름이 빠져, 받는 쪽이 층과 날짜를 함께 내는 `--tsv` 출력을 계약으로 정했다. 날짜 모름을 오래된 쪽으로 보면 날짜가 없는 쪽이 모두 고침 후보가 된다 |
| DECISION7 | 비밀값이 걸렸을 때 | 저장하지 않고 칸과 꼴 이름만 낸다 | 작성자 | 스펙 DECISION5 가 orch 작업 폴더에 남는 것도 막으라고 했다. 값을 출력하면 터미널 기록에 남는다 |
| DECISION8 | 설정 없는 저장소의 `send` 종료 코드 | 0 과 `KNOWLEDGE-NO-CONFIG`, 카드는 쓰지 않는다 | 작성자 | 스펙 REQ12 가 명령이 오류로 멈추지 않기를 요구한다. 상태와 카드를 바꾸지 않으므로 다시 불러도 안전하다 |
| DECISION9 | 설정 자리 | `config.json` 의 `knowledge` 절 | 작성자 | 명령이 읽는 값은 `config.json`, 사람이 읽는 규칙은 오버레이라는 `lib/paths.ts` 의 나눔을 따른다 |
| DECISION10 | 승인 뒤 보내기가 실패했을 때 | 승인을 확인한 직후 진행 표시에 적고, 다시 부르면 카드 확인을 건너뛰어 같은 전송 ID 로 보낸다 | 작성자 | `approval check` 는 통과하는 순간 카드를 `used` 로 바꿔 같은 카드로 다시 확인할 수 없다(독립 검토 지적). 사용자에게 같은 묶음을 다시 누르게 하지 않고, 전송 ID 가 받는 쪽 중복을 막는다 |
| DECISION11 | 승인 범위 | 묶을 때 후보마다 사실 줄 수를 적고, 보낼 때 그 줄까지만 보낸다. 넘는 줄은 새 `후보` 파일로 떼어 낸다 | 작성자 | 카드를 올린 뒤 같은 주제로 더해진 사실은 사용자가 보지 않았다. 스펙 REQ9 의 사용자 확인 뒤에만 넘긴다를 지키고, 떼어 내지 않으면 그 줄이 회신과 함께 닫혀 스펙 DECISION15 를 어긴다(PR 리뷰 지적) |
| DECISION12 | 같은 후보 판정 키 | 층, 주제에 종류와 원본 문서나 고칠 쪽을 더한다 | 작성자 | 종류는 파일 머리에만 있어, 종류가 다른 사실을 한 파일에 합치면 저장소 문서 사실이 맥락 저장소로 가거나 새 사실이 빠진다(PR 리뷰 지적). 스펙 REQ5 의 같은 주제 합치기는 같은 종류 안에서 지킨다 |
| DECISION13 | 회신을 읽는 때 | 보낸 후보가 있으면 하루 한 번 아침 처리가 돌아 `syncReplies` 를 부른다 | 작성자 | 회신을 읽는 자리가 묶음 단계뿐이라, 새 후보가 없는 날에 아침 처리가 돌지 않으면 회신이 후보에 반영되지 않는다(PR 리뷰 지적) |
| DECISION14 | 전송 정보를 적는 때와 지우는 때 | 전송 ID 와 처음 Run 은 요청을 보내기 전에 적고, 회신 대기 후보가 남은 날짜 항목은 기한이 지나도 지우지 않는다 | 작성자 | 받는 쪽 중복 판정이 송신 Run 까지 비교하고, 회신 조회가 이 두 값을 쓴다. 성공 뒤에 적거나 기한으로 지우면 다시 보내기에서 중복이 나거나 회신을 영영 읽지 못한다(PR 리뷰 지적) |

## PR 나눔

| 번호 | 이름 | 맡는 요구사항 | 앞 PR |
| --- | --- | --- | --- |
| 1 | 후보 적기와 모으기 | REQ1, REQ2, REQ3, REQ4, REQ5, REQ12 | - |
| 2 | 묶음 알림과 넘기기 | REQ6, REQ7, REQ8, REQ9, REQ10 | 1 |
| 3 | 고침 후보 | REQ11 | 2 |

순서는 스펙 DECISION8 을 따른다. PR 2 는 폴더 역할 설계의 PR 3(밤사이 기록, `lib/night-log.ts` 와 `orch night morning`)이 main 에 머지된 뒤 시작한다. 그 PR 이 만드는 `nightDate`, 아침 처리 단계, 훅 판정 위에 단계를 더하기 때문이다.
PR 1 과 폴더 역할 PR 2, PR 3 이 함께 고치는 파일은 `lib/paths.ts` 의 `NAMES` 와 `references/overlay.md` 표다. 줄 하나씩 더하는 변경이라 먼저 머지된 쪽 위에서 합치면 된다.
REQ12 는 PR 1 에서 `add` 와 설정 없음 판정을 맡고, PR 2 가 묶음 단계와 `send` 의 설정 없음 줄을 같은 판정으로 더한다. REQ5 의 "겹침 표시가 넘겼던 쪽을 가리킨다" 는 PR 1 이 `이전` 칸을 적고 PR 2 의 묶음 본문이 보인다.

### PR 1 바꿀 파일

- `scripts/lib/paths.ts`(`knowledge`), 새 `scripts/core/topic.ts` 와 `scripts/lib/study.ts` 의 다시 내보내기, 새 `scripts/core/knowledge.ts`, 새 `scripts/core/knowledge-secrets.ts`, 새 `scripts/lib/knowledge.ts`, 새 `scripts/knowledge/knowledge.ts`(`add`, `list`, `set`), `scripts/lib/commands.ts`.
- `scripts/core/config.ts` 의 `SECTIONS`, `scripts/core/config-schema.ts`(`knowledge.repo`, `knowledge.layers`), 생성되는 설정 참조.
- `templates/spec-common.md` 의 "지식 후보 보고" 절, 새 `references/knowledge-candidates.md`(적는 기준, 세 후보 경계, 상태), `references/study-candidates.md` 한 줄, `references/spec-writing.md` 의 공통 절 목록, `references/overlay.md` 표, `SKILL.md` 의 원칙 한 줄.
- `docs/data-schema.md` 의 orch 폴더 표(`knowledge/`)와 "config.json 에 더하는 절".
- 테스트: `core/topic`, `core/knowledge`, `core/knowledge-secrets`, 명령. 변경 조각.

### PR 2 바꿀 파일

- `scripts/lib/knowledge.ts`(묶음 단계, `syncReplies`, `send`), 새 `scripts/lib/knowledge-due.ts`, `scripts/core/knowledge.ts`(회신 줄 파싱), `scripts/knowledge/knowledge.ts`(`bundle`, `send`), `scripts/lib/commands.ts`.
- `scripts/night/night-log.ts` 의 `morning` 묶음 단계, `hooks/night-log-morning.ts` 와 `scripts/loop/steps/night-log.ts` 와 `scripts/doctor/orch-doctor.ts` 의 판정에 `bundleDue`.
- `scripts/core/config-schema.ts`(`knowledge.search`, `knowledge.search_timeout_sec`).
- `references/knowledge-candidates.md` 의 아침 묶음, 카드 올리기, 보내기, 회신 꼴 다름 처리 절차, `references/night-log.md` 의 묶음 보고 한 줄, `references/replying.md` 의 `KNOWLEDGE-*` 줄.
- `docs/data-schema.md` 의 state 표(`knowledge.json`).
- 테스트: 묶음 단계, `bundleDue`, 보내기, 회신 읽기, 아침 처리 통합. 변경 조각.

### PR 3 바꿀 파일

- `scripts/lib/knowledge.ts` 의 날짜 읽기, 오래된 쪽 판정과 고침 후보 만들기, `scripts/knowledge/knowledge.ts` 의 `add --fix`.
- `scripts/core/config-schema.ts`(`knowledge.stale_days`).
- `references/knowledge-candidates.md` 의 고침 후보 절.
- 테스트와 변경 조각.
