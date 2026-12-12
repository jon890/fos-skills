# orch: 작업 폴더 역할, 밤사이 기록, 미리보기 정리 기술 설계

스펙: [spec.md](spec.md)

코드 경로는 `skills/orch/scripts/` 기준이다. `<orch>` 는 `lib/paths.ts` 의 `orchDir` 이 정한 orch 작업 폴더다.

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | `lib/paths.ts` 의 `NAMES` 에 `from-workers` 를 더하고, 경로를 문자열로 박아 둔 곳(`lib/pr-handoff.ts`, `queue/finish-pr.ts`, `worker/worker-ask.ts`, `lib/worker-spec-copy.ts`, `spec/sync-common.ts`, `templates/spec-common.md`, references 네 곳)이 모두 `pathOf('from-workers')` 나 `from-workers/` 를 쓰게 바꾼다. 안의 이름 꼴(`pr-<번호>/`, `pending/<워크트리 이름>/`)과 판정은 그대로 두고 폴더만 바꾼다 |
| REQ2 | 지시서 첨부 자리는 `specs/<지시서 이름>/` 이다. 지시서 이름은 파일 이름에서 `.md` 와 앞의 `spec-` 를 뗀 것이다. `lib/spec.ts` 의 `deleteSpecs` 가 지시서를 옮길 때 같은 이름의 첨부 폴더도 함께 옮긴다. `lib/worker-spec-copy.ts` 는 지금 절대경로 낱말과 `.orch/data/`, `.orch/handoff/` 상대 경로만 다루므로, 상대 경로 정규식에 `specs` 를 더해 `.orch/specs/<지시서 이름>/...` 도 주 checkout 절대경로로 바꾼 뒤 복사하게 한다. `$(orch paths root)/specs/...` 처럼 셸 치환으로 적은 첨부는 복사기가 풀지 못하므로 `spec-lint` 가 `.orch/specs/` 나 절대경로로 적으라고 안내한다 |
| REQ3 | 결정 질문이나 확인 본문을 승인 카드로 보일 사본은 `previews/<보드 항목 id>/` 에 만든다고 `references/replying.md` 의 결정 질문 절차(`$PREVIEW`)와 overlay 표에 적는다. `board approval add --preview` 는 옛 `handoff/` 아래 경로를 REQ5 의 옛 경로 거절로 받지 않는다. `from-workers/` 의 파일을 주면 지금처럼 `keepPreview` 가 미리보기 폴더로 복사하므로 사본이 worker 쪽 폴더에 새로 생기지 않는다 |
| REQ4 | `spec/spec-lint.ts` 의 `인계` 검사를 바꾼다. 옛 `handoff/` 경로는 접두와 꼴에 상관없이 모두 오류이고 `from-workers/` 를 안내한다. `from-workers/` 경로는 지금 꼴 검사를 그대로 받는다. 그 경로가 이미 있는 파일이고, 그 지시서 자신의 반환 자리(`pending/<자기 워크트리 이름>/`, `pr-<자기 PR 번호>/`) 밖이고, 재개 절 밖의 줄이면 코디네이터 입력으로 보고 오류를 내며 `specs/<지시서 이름>/` 를 안내한다(설계 DECISION3) |
| REQ5 | 새 `lib/legacy-handoff.ts` 가 옛 폴더 옮기기, 대응 기록, 옛 경로 거절을 맡는다. 정기 정리(`cleanup/steps/state.ts`)와 `cleanup/handoff-cleanup.ts` 가 `--apply` 일 때 Run 과 상관없이 먼저 부른다. 정리할 것은 지금 `handoffCandidates` 판정으로 휴지통에, 나머지는 `from-workers/` 의 같은 상대 경로로 옮기고 `옛 경로 -> 새 경로` 를 줄마다 낸다. 대응은 `state/from-workers-moves.json` 에 남는다. 옛 경로를 받는 orch 명령은 이 기록으로 새 경로를 알리며 종료 코드 2 로 끝난다 |
| REQ6 | 새 `lib/night-log.ts` 가 날짜 경계(한국 시간 06시), 파일 꼴, 읽기와 검사를 맡고, 새 명령 `orch night add` 만 기록을 쓴다. 자리는 `<orch>/night-log/<YYYY-MM-DD>.md` 하나다. `add` 는 쓰기 전에 파일 전체를 검사하고, 꼴이 깨졌으면 쓰지 않고 이유를 내며 1 로 끝난다 |
| REQ7 | 새 훅 `hooks/night-log-morning.ts` 가 SessionStart(시작, 이어 열기)와 UserPromptSubmit 에서 처리할 기록이 있는지 파일만 보고, 있으면 `orch night morning` 을 돌리라는 한 줄을 세션 문맥에 넣는다. `orch doctor` 도 같은 줄(`NIGHT-LOG`)을 내서 훅이 없는 에이전트도 시작 점검에서 처리한다. 사용자 없이 이어진 세션은 프롬프트가 오지 않으면 훅만으로는 돌지 않으므로, 상주 루프가 06시 뒤 처리할 기록을 보면 메인 Run 에 `NIGHT-LOG` 알림을 날짜마다 한 번 보내 코디네이터를 깨운다. `morning` 이 요약 카드와 질문 카드를 올리고, 채팅에 옮길 요약과 질문을 내고, 다 올린 기록을 휴지통으로 옮긴다 |
| REQ8 | `morning` 은 처리할 기록을 날짜 순으로 모두 읽고, 요약 카드 하나에 날짜별 절로 묶는다. 물을 것은 기록마다 모두 카드로 올린 뒤 기록마다 휴지통으로 옮긴다 |
| REQ9 | 진행 표시는 `state/night-log.json` 에 기록 날짜마다 남긴다. 카드 id 는 날짜와 항목 내용에서 정해지고 `keepOpen` 으로 올려, 진행 표시를 쓰기 전에 끊겨도 같은 카드가 두 번 생기지 않는다. 기록 파일은 그 날짜의 요약과 물을 것이 모두 올라간 뒤에만 옮긴다 |
| REQ10 | 꼴이 깨졌거나 읽지 못한 기록은 옮기지 않고 `NIGHT-BROKEN <경로> <이유>` 로 알린다. 훅은 아침마다 한 번 다시 알린다. `night-log/` 는 `NAMES` 에 들어 `handoff-cleanup` 의 폴더 기한 규칙에서 빠지고, 정기 정리는 이 폴더를 보지 않는다 |
| REQ11 | `lib/folder-retention.ts` 에 미리보기 판정 하나(`previewCandidates`)를 두고 두 정리가 함께 쓴다. 카드가 모두 닫힌 폴더(`approval-closed`)와, 지키는 카드가 없고 마지막 수정 뒤 `cleanup.folder_days` 가 지난 이름(`preview-stale`)을 낸다. `handoff-cleanup` 은 Run 이 정해져도 미리보기를 이 판정으로 본다 |
| REQ12 | 같은 판정에서 눌린 지(`press.at`) `folder_days` 가 지난 `approved`, `revise` 카드는 닫힌 카드로 보고 30분 대기를 더하지 않는다. `--apply` 이면 옮길 폴더를 먼저 옮긴 뒤 만료된 카드를 모두 `cancelled`(이유 `expired`)로 바꾸고 `APPROVAL-EXPIRED <카드 id> <Run> <제목>` 줄을 낸다. 정기 정리와 `handoff-cleanup` 이 같은 단계를 거친다. 상주 루프는 정기 정리의 이 줄을 그 카드의 Run 에 알림으로 보내고, `handoff-cleanup` 은 부른 터미널에 줄로 낸다 |
| REQ13 | 미리보기에서는 보드 파일 본문 검색(`referenced`)을 쓰지 않고 `liveItemOf` 만 쓴다. 끝난 항목의 이름은 지키지 않는다. 열린 카드, 확인 전 카드, 닫힌 지 30분이 안 된 카드, `.keep` 의 이름은 지금처럼 남긴다 |
| REQ14 | `board/board-handoff.ts`, `lib/claims.ts` 의 인계 꼴, 인계 대기 알림은 손대지 않는다. 이름에 `handoff` 가 든 정리 명령(`orch cleanup handoff`)과 `cleanup.handoff_days` 설정 키도 출력 계약이라 이름을 바꾸지 않는다. 기존 두 맥 인계 테스트가 그대로 통과하는지로 확인한다 |

## 책임과 경계

| 모듈 | 맡는 것 | 바뀌는 PR |
| --- | --- | --- |
| `lib/paths.ts` | `from-workers`, `night-log` 이름과 경로. 다른 모듈은 이 둘의 경로 문자열을 갖지 않는다 | 2, 3 |
| `lib/folder-retention.ts` | `from-workers/` 와 미리보기의 정리 판정(순수 함수). 카드 만료 판정도 여기 둔다 | 1, 2 |
| `core/approvals.ts` | 카드 상태 전이. 새 `applyExpire` 가 눌린 뒤 기한이 지난 `approved`, `revise` 카드만 `cancelled` 로 바꾼다 | 1 |
| `cleanup/steps/state.ts` | 정기 정리. 옛 폴더 옮기기, `from-workers/`, `data/`, 미리보기 정리를 부르고 줄을 낸다 | 1, 2 |
| `cleanup/handoff-cleanup.ts` | 사용자나 코디네이터가 직접 부르는 정리. 미리보기와 옛 폴더 옮기기는 Run 과 상관없이, `from-workers/` 기한 정리는 지금처럼 `--run` 이 없을 때만 본다 | 1, 2 |
| `loop/steps/cleanup.ts` | 정리 출력의 `APPROVAL-EXPIRED` 줄을 카드의 Run 에 알림으로 옮긴다. `FINISH-MISSING` 을 옮기는 방식과 같다 | 1 |
| `lib/legacy-handoff.ts`(새) | 옛 `handoff/` 옮기기, 대응 기록의 쓰기와 정리, 옛 경로 거절 문구 | 2 |
| `spec/spec-lint.ts` | 옛 경로와 방향이 틀린 자리 검사 | 2 |
| `lib/spec.ts` | `deleteSpecs` 가 지시서 첨부 폴더도 함께 옮긴다 | 2 |
| `lib/night-log.ts`(새) | 날짜 경계, 기록 꼴, 진행 표시 읽기와 쓰기 | 3 |
| `night/night-log.ts`(새, `orch night add|check|morning`) | 기록 쓰기, 검사, 아침 처리. 카드는 `lib/approvals.ts` 의 `updateApprovals` 로 올린다 | 3 |
| `hooks/night-log-morning.ts`(새) | 처리할 기록이 있다는 안내만 넣는다. 카드를 올리거나 파일을 옮기지 않는다 | 3 |

의존 방향은 지금과 같다. 명령과 정리 단계가 `lib/` 를 부르고, `lib/` 는 `core/` 의 순수 규칙을 부른다. 훅은 `lib/night-log.ts` 의 읽기 함수만 쓰고 Orca 를 부르지 않는다.

## 인터페이스와 데이터

### 데이터 자리와 주인

| 데이터 | 자리 | 쓰는 쪽 | 지우는 때 |
| --- | --- | --- | --- |
| worker 가 돌려주는 파일 | `<orch>/from-workers/pr-<번호>/`, `<orch>/from-workers/pending/<워크트리 이름>/` | worker | 지금 `handoff/` 규칙 그대로(`handoffCandidates` 를 이름만 바꿔 쓴다) |
| 지시서 첨부 | `<orch>/specs/<지시서 이름>/` | 코디네이터 | 그 지시서를 `deleteSpecs` 가 옮길 때 |
| 카드용 사본 | `<orch>/previews/<보드 항목 id>/` | 코디네이터 | REQ11, REQ12 의 미리보기 규칙 |
| 옛 경로 대응 기록 | `<orch>/state/from-workers-moves.json` | `lib/legacy-handoff.ts` | 항목의 새 경로가 없어지면 그 항목만 |
| 밤사이 기록 | `<orch>/night-log/<YYYY-MM-DD>.md` | `orch night add` | `morning` 이 처리를 마친 뒤 휴지통 |
| 아침 처리 진행 표시 | `<orch>/state/night-log.json` | `orch night morning`, 훅과 상주 루프(알린 날짜만) | 그 날짜의 기록을 옮길 때 그 날짜 항목만 |
| 밤사이 카드 미리보기 | `<orch>/previews/night-log-<처리한 날짜>/` | `orch night morning` | 미리보기 규칙(카드가 닫히면 옮긴다) |

`references/overlay.md` 의 "작업 산출물의 자리와 지우는 때" 표가 위 자리의 원본이다. PR 2 와 PR 3 이 그 표에 줄을 더하고 `handoff/` 줄을 `from-workers/` 로 바꾼다.

### 옛 경로 대응 기록

```json
{ "migratedAt": "2026-12-12T00:10:00.000Z",
  "moves": [ { "from": "<orch>/handoff/pending/wt-a/body.md", "to": "<orch>/from-workers/pending/wt-a/body.md", "at": "…" } ] }
```

- `from`, `to` 는 절대경로다. 폴더째 옮긴 경우도 파일마다 한 줄씩 남겨 질문에 적힌 파일 경로를 바로 찾는다.
- 새 자리에 같은 이름이 있으면 확장자 앞에 번호를 넣어(`body.2.md`) `keepPreview` 가 옆의 `*.md` 본문을 그대로 알아보게 하고, 실제로 옮긴 경로를 `to` 에 쓴다.
- 옮기면서 휴지통으로 간 파일도 `to` 에 휴지통 경로와 `trashed: true` 를 남긴다. 거절 문구가 "휴지통으로 옮겼다: <경로>" 를 알려 준다.
- 정리의 짧은 출력(`cleanup/steps/output.ts` 의 `sweepLine`, `lib/output.ts` 의 규칙)에 `MOVED <옛 경로> <새 경로>` 줄을 더해, 짧은 출력에서도 파일마다 대응이 보인다.
- `handoff-cleanup` 의 폴더 기한 제외 목록(`RESERVED`)에는 `handoff` 를 그대로 남긴다. 다시 생긴 옛 폴더를 폴더 기한 후보로 내지 않고 옮기기 단계만 다룬다.
- 거절은 `refuseLegacyHandoff(path, repo)` 하나가 맡는다. 받은 경로가 `<orch>/handoff/` 안이면 대응을 찾아 `옛 handoff/ 경로다: <from>. 옮긴 곳: <to>` 를, 없으면 `옛 handoff/ 는 더 읽지 않는다. <orch>/from-workers/ 아래를 쓴다` 를 내고 2 로 끝낸다.
- 거절을 거는 명령은 파일 경로를 받는 orch 명령이다: `board approval add --preview`, `worker report --body-file`, `request --body-file`, `worker ask` 와 `worker report` 본문 안의 절대경로. `worker ask` 는 이미 세션 임시 폴더 경로를 같은 자리에서 거절하므로 그 검사 옆에 둔다.
- 정리가 `from-workers/` 의 항목을 휴지통으로 옮길 때와, 매 정리 시작에 `to` 가 없는 항목을 지운다. `moves` 가 비면 파일을 지운다. `migratedAt` 은 파일과 함께 남겨 두지 않으므로, 다시 생긴 옛 폴더를 알아보는 표지는 아래처럼 따로 둔다.
- 다시 생긴 옛 폴더: 옮기기는 `state/from-workers-moved` 빈 표지 파일이 있으면 `경고: 옛 handoff/ 가 다시 생겼다. 옮긴다` 한 줄을 먼저 낸다. 표지는 처음 옮긴 뒤 만들고 지우지 않는다.

### 지시서 검사

| 경로 | 판정 | 안내 |
| --- | --- | --- |
| `handoff/...` (접두 상관없음) | 오류 | `from-workers/` 의 같은 꼴. 대응 기록에 그 경로가 있으면 기록의 새 경로를 함께 적고, 새 경로가 아래 입력 조건에 걸리면 `specs/<지시서 이름>/` |
| `from-workers/...` 꼴 밖이나 한 번 쓰는 파일 | 오류 | 지금 `인계` 문구에서 폴더 이름만 바꾼다 |
| `from-workers/...` 이고 그 파일이 있고, 자기 반환 자리 밖이고, 재개 절 밖이다 | 오류 | `specs/<지시서 이름>/` |
| `from-workers/pending/<자기 워크트리 이름>/...`, `from-workers/pr-<자기 PR 번호>/...`, 재개 절 안의 줄 | 통과 | 다시 띄울 때 앞 worker 의 결과를 가리키는 정상 사례다 |

자기 워크트리 이름은 지시서의 브랜치에서 `lib/spec.ts` 의 `specCandidates` 와 같은 규칙으로 얻고, 자기 PR 번호는 지시서가 적은 PR 번호다. 둘 다 없으면 자기 반환 자리는 없다고 본다.
| `.orch/specs/<지시서 이름>/...`, 절대경로 | 통과 | |
| `$(orch paths root)/specs/...` | 오류 | worker 사본 복사기가 풀지 못한다. `.orch/specs/` 나 절대경로로 적는다 |

`spec-common.md` 도 같은 검사를 받는다. 저장소의 공통 지시서는 PR 2 머지 뒤 `orch spec sync-common` 으로 새 틀을 받는다. 그 전까지 옛 공통 지시서로 띄우기가 막히는 것이 스펙 DECISION15 가 바란 동작이다.

### 미리보기 판정

`previewCandidates(dir, entries, statuses, keep, host)` 가 두 정리의 공통 진입점이다. `host` 는 `now`, `graceMs`(30분), `folderDays` 다.

1. 카드마다 지키는지 정한다. 열린 카드, 닫힌 지 30분이 안 된 카드, 눌린 지 `folderDays` 가 안 된 `approved`, `revise` 카드가 지킨다. 눌린 지 기한이 지난 `approved`, `revise` 카드는 닫힌 카드이고 대기 시간이 없다(`expired`).
2. 지키는 카드가 가리키는 이름, `.keep` 의 이름, `liveItemOf` 가 끝나지 않은 항목을 돌려주는 이름은 남긴다. 보드를 읽지 못하면 미리보기를 모두 남기고, 보드 파일이 없으면 지킬 항목이 없다고 본다(지금 `sweepPreviews` 와 같다).
3. 남은 이름 가운데 닫힌 카드가 가리키는 폴더는 `approval-closed`, 그 밖에 마지막 수정이 `folderDays` 보다 오래된 파일과 폴더는 `preview-stale` 이다.
4. 결과에 `expired` 카드 목록도 함께 돌려준다. 호출한 쪽은 `--apply` 로 후보 폴더를 옮긴 뒤 `updateApprovals` 안에서 `applyExpire` 로 만료 카드를 모두 닫는다. 폴더가 다른 이유(끝나지 않은 항목, `.keep`, 다른 열린 카드)로 남아도 카드는 닫는다. 닫힌 카드는 그 폴더를 더 지키지 않고, 남은 폴더는 그 이유가 풀린 뒤 다른 규칙이 옮긴다. 미리보기가 `previews/` 밖이나 바로 아래 파일이어도 카드는 닫는다.
5. 미리보기 폴더 자리는 부르는 쪽이 정한다. 정기 정리는 `pathOf('previews')`, `handoff-cleanup` 은 지금처럼 `--previews` 와 `cleanup.previews` 를 따른다. 판정 함수는 받은 폴더만 본다.

정기 정리는 `cleanup.folder_days` 를 읽기 시작한다. 지금은 `handoff-cleanup` 만 읽는 키라 새 키는 생기지 않는다.

### 밤사이 기록 꼴

```markdown
# 밤사이 기록 2026-12-11

## 대신 정한 결정

- 23:40 <무엇을 왜 정했는지>

## 처리한 알림과 막힘

- 01:12 <알림이나 막힘과 한 일>

## 아침에 물을 것

- 02:30 <질문, 배경, 권장안>
```

- 제목 줄 하나와 세 절이 이 순서로 있고, 절 안은 `- HH:MM ` 로 시작하는 한 줄 항목만 있다. 빈 절은 허용한다.
- 날짜는 `nightDate(now)` 다. `Asia/Seoul` 시각이 06시 전이면 전날이다. 머신의 시간대와 상관없다.
- 처리할 기록은 날짜가 `nightDate(now)` 보다 이른 기록이다. 오늘 날짜의 기록은 다음 날 06시 뒤에 처리한다.
- `orch night add --section decided|handled|ask --text <한 줄>` 이 시각을 붙여 추가한다. 줄바꿈이 든 글은 거절한다.
- 사람 없는 원격 인스턴스(`machine.unattended`)에서는 `night add` 가 `NIGHT-UNATTENDED` 를 내며 1 로 끝나고, `night check` 와 `night morning` 은 같은 줄만 내고 0 으로 끝난다. 훅, 루프 단계, doctor 줄도 아무것도 하지 않는다(스펙 DECISION23, [원격 인스턴스 분배 설계](../instance-distribution/design.md) DECISION29).
- `orch night check` 는 기록 폴더의 모든 기록을 읽어 `NIGHT-OK <날짜>` 나 `NIGHT-BROKEN <경로> <이유>` 를 내고, 깨진 기록이 있으면 1 로 끝난다.

### 아침 처리와 진행 표시

```json
{ "notifiedOn": "2026-12-12", "pendingSummary": null,
  "records": { "2026-12-11": { "summary": "night-summary-3f9a0c1d2b7e", "asks": { "<항목 해시 12자>": "night-ask-2026-12-11-<해시 12자>" } } } }
```

`orch night morning` 의 차례는 이렇다. `cleanup` 묶음처럼 쓰기 명령이라 메인 코디네이터 확인(`guardWrite`)을 거치고, Run 은 명령 문맥이 채운다.

1. 처리할 기록을 날짜 순으로 읽는다. 깨진 기록은 `NIGHT-BROKEN <경로> <이유>` 를 내고 빼놓는다.
2. 요약을 아직 보내지 않은 기록이 있으면 요약 미리보기 하나(`previews/night-log-<오늘>/summary-<해시 12자>.md`, 기록마다 날짜 절)를 만들고 카드 `night-summary-<해시 12자>` 를 올린다. 해시는 묶은 기록 날짜들에서 정한다. 같은 날 두 번째 요약(고친 깨진 기록, 오후의 새 세션)은 날짜 묶음이 달라 카드와 미리보기 파일이 모두 달라지므로 첫 카드의 본문을 덮지 않는다. 카드를 올리기 전에 묶을 날짜와 카드 id 를 진행 표시의 `pendingSummary` 에 먼저 적는다. 다시 실행했을 때 `pendingSummary` 가 있으면 새 기록을 섞지 않고 그 묶음부터 끝낸다. 같은 id 로 `keepOpen` 을 주므로 이미 올린 카드는 그대로 돌려받고(`kept`), 없으면 그때 올린다. 그 뒤 묶음의 기록에 카드 id 를 적고 `pendingSummary` 를 지운다. 채팅 보고는 아직 안 했을 수 있으므로 이때 `NIGHT-REPORT` 를 한 번 더 낸다. 다음 날 새로 처리할 기록이나 고친 깨진 기록은 그 뒤 별도 묶음으로 처리해, 이미 카드에 담긴 기록이 새 요약에 다시 들어가지 않는다. 그 기록들에 카드 id 를 적은 뒤 `NIGHT-REPORT <미리보기 경로>` 와 본문을 낸다. 이미 보낸 기록은 `NIGHT-REPORTED <날짜>` 만 낸다.
3. 물을 것은 항목마다 미리보기 파일 하나와 카드 `night-ask-<날짜>-<해시>` 를 올리고 진행 표시에 적은 뒤 `NIGHT-ASK <카드 id> <글>` 을 낸다. 이미 올린 항목은 `NIGHT-ASKED <카드 id>` 만 낸다.
4. 요약과 물을 것이 모두 올라간 기록을 휴지통(`<휴지통>/night-log/`)으로 옮기고, 진행 표시에서 그 날짜를 지운 뒤 `NIGHT-DONE <날짜> <옮긴 경로>` 를 낸다.

카드는 `--kind spec` 이다. 요약 카드의 `then` 은 "읽음 표시만 한다", 질문 카드의 `then` 은 "고른 답으로 미뤄 둔 일을 이어 간다" 다. 코디네이터는 `NIGHT-REPORT` 본문을 채팅에서 요약해 보고하고, `NIGHT-ASK` 마다 결정 블록으로 묻는다. 이 절차는 새 `references/night-log.md` 가 소유하고 `SKILL.md` 의 0단계와 원칙이 가리킨다.

### 훅

- 같은 `hooks/night-log-morning.ts` 를 `hooks.json` 의 SessionStart(`startup|resume` 매처)와 새 UserPromptSubmit 에 둔다. 시간 한도는 다른 훅처럼 10초다.
- `cwd` 가 주 checkout 이 아니면(worker 는 워크트리에서 돈다) 아무것도 하지 않는다. Orca 를 부르지 않는다.
- SessionStart 는 처리할 기록이 있으면 늘 `처리하지 않은 밤사이 기록이 있다. orch night morning 을 먼저 돌리고 references/night-log.md 대로 보고한다` 를 넣는다. `claude --resume` 은 세션 id 를 그대로 쓰므로, 이어 연 세션도 여기서 다시 안내받는다.
- UserPromptSubmit 은 같은 안내를 `세션 id` 와 `nightDate(now)` 마다 한 번만 넣는다. 밤새 켜진 세션의 06시 뒤 첫 입력이 여기 해당한다.
- 상주 루프의 새 단계(`loop/steps/night-log.ts`)는 06시 뒤 처리할 기록이 있으면 메인 Run 에 `NIGHT-LOG` 알림을 보낸다. 보낸 날짜는 `state/night-log.json` 의 `loopNotifiedOn` 에 적는다. 사용자 없이 시작된 세션에서 첫 차례를 만드는 길이다(스펙 DECISION18).
- 깨진 기록만 남았으면 `notifiedOn` 이 오늘이 아닐 때만 넣고 `notifiedOn` 을 오늘로 바꾼다.
- 세션 id 별 기록은 `state/night-log-hook/<세션 id>` 빈 파일이다. 정기 정리의 상태 파일 기한(`state_days`)으로 옮기는 목록에 더한다.

## 실패와 일관성

- 옛 폴더 옮기기는 파일 이동 하나하나가 원자적인 `rename` 이고, 대응 기록은 옮긴 직후 파일마다 덧붙인다. 중간에 끊기면 옛 폴더에 남은 것은 다음 `--apply` 가 같은 방법으로 옮긴다. 대응 기록은 `lib/flock.ts` 의 잠금 안에서 쓴다. 상주 루프의 정리와 직접 부른 정리가 겹쳐도 같은 파일을 두 번 옮기지 않는다(먼저 옮긴 쪽 뒤에는 원본이 없다).
- 휴지통이 다른 볼륨이면 지금 `moveRetained` 처럼 복사 뒤 지운다. `from-workers/` 는 같은 볼륨이라 `rename` 이다.
- 카드 만료는 폴더 옮기기를 시도한 뒤에 쓴다. 옮기기가 실패한 폴더를 가리키는 카드는 닫지 않는다. 파일이 그대로 있으니 다음 정리가 다시 시도한다. 미리 보기(`--apply` 없음)는 카드를 바꾸지 않고 `APPROVAL-EXPIRED` 를 후보 줄로만 낸다.
- 루프는 Run 마다 정리를 돌리므로 같은 카드가 여러 번 만료 후보가 될 수 있다. 처음 돈 정리가 카드를 닫으면 다음 정리에서는 이미 `cancelled` 라 줄이 다시 나오지 않는다. 알림은 `state/approval-expired.json` 에 카드 id 와 시각을 적어 한 번만 보낸다(`finish-missing.json` 과 같은 방식). 이 파일의 항목은 승인 파일의 `KEEP_DAYS`(7일)가 지나면 같은 정리에서 지운다.
- 아침 처리는 카드 id 를 내용에서 정하고 `keepOpen` 으로 올리므로, 카드를 올린 뒤 진행 표시를 쓰기 전에 끊겨도 다음 실행이 같은 카드를 다시 만들지 않는다. 그 사이에 사용자가 카드를 눌러 닫았다면 다음 실행이 같은 id 로 새 카드를 올린다. 이 창은 명령 한 번 안의 수 밀리초라 받아들인다.
- 두 세션이 함께 `morning` 을 부르면 `state/night-log.json` 잠금이 하나를 기다리게 한다.
- `night add` 는 같은 잠금 안에서 읽고 검사하고 덧붙인다.
- 배포 순서: PR 1 은 혼자 동작한다. PR 2 는 머지 뒤 첫 `--apply` 정리가 옛 폴더를 옮긴다. 플러그인 갱신은 모든 저장소에 한꺼번에 들어가므로, `orch doctor` 가 공통 지시서 사본과 오버레이에 옛 `handoff/` 줄이 있으면 `RETIRED-TEXT` 와 같은 방식의 `HANDOFF-RETIRED <자리>` 줄과 `orch spec sync-common` 안내를 낸다. 시작 점검에서 이 줄을 보고 고치면 띄우기가 막히지 않는다. 이미 띄운 worker 가 옛 공통 지시서대로 옛 경로에 쓴 파일은 다음 정리가 다시 옮기고 경고를 낸다. PR 3 은 새 폴더와 명령만 더하므로 순서 제약이 없다.

## 검증 전략

| ID | 경계 | 방법 |
| --- | --- | --- |
| REQ1 | 명령 출력과 문서 | `worker-ask` 거절 문구 테스트, `sync-common` 과 `spec-common.md` 의 규칙 문구 테스트, references 에 `handoff/` 가 남지 않았는지 문서 테스트 |
| REQ2 | `lib/spec.ts`, `worker-spec-copy`, `spec-lint` | 임시 orch 폴더에서 `deleteSpecs` 가 첨부 폴더를 함께 옮기는지, `.orch/specs/<이름>/x` 와 절대경로 첨부가 worker 사본에 복사되는지, `$(orch paths root)/specs/` 꼴이 안내되는지 |
| REQ3 | 문서와 `board approval add` | `replying.md` 예시가 `previews/` 를 가리키는지, 옛 경로 미리보기를 2 로 거절하는지 |
| REQ4 | `spec-lint` | 옛 경로, 자기 반환 자리 밖의 있는 `from-workers/` 파일, 자기 반환 자리와 재개 절 안의 줄(다시 띄우기), 꼴 밖 경로, `specs/<이름>/` 경로의 오류와 통과 |
| REQ5 | `lib/legacy-handoff.ts`, 두 정리 | 임시 폴더에 옛 꼴 파일을 만들고 미리 보기와 `--apply` 의 긴 줄과 짧은 줄, 휴지통과 새 자리, 이름 충돌(`body.2.md`), 대응 기록, 옛 폴더 삭제, 다시 생긴 옛 폴더의 경고, 대응 기록 정리, 명령의 옛 경로 거절을 본다 |
| REQ6 | `lib/night-log.ts`, `night add` | 06시 경계(05:59, 06:00, 머신 시간대 UTC), 깨진 꼴에서 `add` 가 1 로 끝나는지 |
| REQ7 | 훅, 루프 단계, `night morning` | 훅 입력 JSON 을 주어 주 checkout 과 워크트리, 처리할 기록 유무, 같은 세션 두 번째 입력과 같은 세션 id 의 이어 열기 출력. 루프 단계의 날짜마다 한 번 알림. 가짜 승인 파일로 요약 카드, 질문 카드, `NIGHT-DONE` 과 휴지통 이동 |
| REQ8 | `night morning` | 기록 세 개에서 요약 카드 하나, 날짜 순 절, 질문 카드 수, 기록 셋 모두 이동 |
| REQ9 | `night morning` | 카드 추가 뒤 진행 표시 쓰기 전에 실패를 넣고 다시 돌려 카드와 `NIGHT-REPORT` 가 두 번 나오지 않는지, 같은 날 두 번째 요약이 새 카드로 올라가는지 |
| REQ10 | `night morning`, 훅, 두 정리 | 깨진 기록이 남는지, 훅이 하루 한 번 알리는지, 두 정리가 `night-log/` 를 후보로 내지 않는지 |
| REQ11 | `folder-retention`, 두 정리 | 카드 없는 폴더의 기한, `--run` 을 준 `handoff-cleanup` 의 미리보기 후보, 2026-12-11 두 꼴을 옮겨 만든 재현 |
| REQ12 | `folder-retention`, `core/approvals.ts`, 두 정리, 루프 정리 | 눌린 지 3일 전후의 `approved`, `revise`, 정기 정리와 `handoff-cleanup` 양쪽의 만료 뒤 카드 상태, 폴더가 다른 이유로 남을 때도 카드가 닫히는지, `APPROVAL-EXPIRED` 줄과 루프 알림 한 번 |
| REQ13 | `folder-retention` | 끝난 항목 이름, 다른 항목 설명에만 적힌 이름, 끝나지 않은 항목의 `<id>-x` 이름 |
| REQ14 | 기존 테스트 | `board-handoff`, `handoff-transfer`, `claims` 테스트를 고치지 않고 통과 |

실제 저장소에서 확인할 것은 PR 마다 verify 단계가 맡는다. PR 1 은 2026-12-11 에 남은 미리보기가 첫 정기 정리 미리 보기에 나오는지, PR 2 는 이 저장소의 옛 `handoff/` 를 옮긴 줄과 대응 기록을 본다.

## 원칙 대조

- 작업 폴더의 자리와 지우는 때는 `references/overlay.md` 표가 원본이라는 규칙(사용자 결정 2026-11-24)을 따른다. 판정 코드는 지금처럼 `lib/folder-retention.ts` 에 모은다.
- [ADR-035](../../adr/035-orch-main-coordinator.md) 의 Run 규칙은 지시서와 PR 본문을 그 Run 의 것만 옮기게 한다. 미리보기는 Run 에 묶이지 않아 스펙 DECISION14 대로 Run 과 상관없이 보되, 열린 카드와 끝나지 않은 항목이 다른 세션의 미리보기를 지킨다. 지시서 판정은 바꾸지 않는다.
- 정리는 미리 보기와 `--apply` 를 나누고 지우지 않고 휴지통으로 옮긴다는 기존 규칙을 새 정리(옛 폴더, 밤사이 기록)도 따른다.
- 승인 카드의 상태 종류는 늘리지 않는다. 기한이 지난 카드는 `cancelled` 와 이유 `expired` 로 닫는다. 보드 창과 `approval check` 가 이미 아는 상태라 화면 코드를 바꾸지 않는다.
- ADR 은 만들지 않는다. 폴더 이름과 정리 규칙은 overlay 표가 원본이고, 되돌리기 어려운 구조 선택(바로 옮기기)은 스펙 DECISION5 에서 사용자가 정했다.

## 다른 기능과 겹치는 곳

- 지식 후보(`knowledge-candidates`, 결정 대기)는 하루 한 번 알림을 아침 처리와 같은 때와 같은 06시 경계로 두려 한다. `lib/night-log.ts` 의 `nightDate` 와 처리할 날짜 판정을 공유 함수로 내보낸다. 그 기능이 아침 보고에 묶음을 더하려면 `night morning` 출력에 줄을 더하는 쪽으로 합치고, 같은 훅을 하나 더 만들지 않는다. 코디네이터에게 알린다.
- 원격 인스턴스 분배(`instance-distribution`, 사람 없는 원격 인스턴스 PR)는 원격 인스턴스의 결정 질문을 맥 코디네이터로 보내고 맥 보드에 카드를 올린다. 그 기능의 설계 DECISION29 대로 사람 없는 원격 인스턴스는 밤사이 기록을 쓰지 않고, 이 기능의 명령, 훅, 루프 단계, doctor 줄이 `machine.unattended` 를 보고 멈춘다. 물을 것은 `orch relay ask` 로 맥에 바로 보낸다.

## 결정

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 밤사이 기록 폴더 | `<orch>/night-log/<YYYY-MM-DD>.md`, `NAMES` 에 더한다 | 작성자 | 스펙 DECISION2 가 자리를 orch 가 정하게 했다. `NAMES` 에 넣으면 `handoff-cleanup` 의 폴더 기한 규칙이 저절로 빼서 스펙 DECISION22 를 지킨다 |
| DECISION2 | 옛 경로 대응 기록 자리 | `state/from-workers-moves.json` | 작성자 | `from-workers/` 안에 두면 그 폴더의 이름 꼴 판정이 이 파일을 꼴 밖으로 옮긴다. 상태 파일 자리가 맞다 |
| DECISION3 | 코디네이터 입력을 알아보는 방법 | 지시서가 가리킨 `from-workers/` 파일이 이미 있고, 그 지시서 자신의 반환 자리 밖이고, 재개 절 밖이면 입력으로 본다 | 작성자 | worker 가 돌려줄 파일은 띄우기 전에는 없다. 다시 띄울 때 재개 절을 덧붙이면 지시서가 앞 worker 의 결과보다 늦게 바뀌므로 수정 시각은 쓰지 않는다(독립 검토 지적). 글의 동사로 방향을 짐작하면 틀리기 쉽다 |
| DECISION4 | 기한이 지난 눌린 카드의 닫힘 상태 | `cancelled` 에 이유 `expired` | 작성자 | 새 상태를 만들면 승인 파일 꼴, 보드 창, `approval check` 를 함께 고쳐야 한다. 이미 있는 닫힘 상태로 충분하다 |
| DECISION5 | 만료 알림을 코디네이터에게 보내는 길 | 정리가 `APPROVAL-EXPIRED` 줄을 내고 상주 루프가 카드의 Run 에 알림으로 보낸다 | 작성자 | `FINISH-MISSING` 이 이미 같은 길을 쓴다. 정리 스크립트는 Orca 에 직접 보내지 않는다 |
| DECISION6 | 아침 처리를 누가 하나 | 훅과 `orch doctor` 는 안내만 넣고, 카드 올리기와 파일 옮기기는 코디네이터가 부르는 `orch night morning` 이 한다 | 작성자 | 카드에는 Run 이 필요하고 메인 확인은 Orca 를 불러 훅의 10초 한도를 넘길 수 있다. 명령은 Run 문맥 채우기와 메인 확인을 이미 갖고 있다. doctor 줄은 훅이 없는 에이전트를, 루프 알림은 사람 없이 이어진 세션을 받친다 |
| DECISION7 | 요약 내용 | 기록의 항목을 날짜별로 그대로 모은 미리보기를 카드로 올리고, 채팅 보고는 코디네이터가 그것을 줄여 쓴다 | 작성자 | 사람 없이 시작한 세션에서도 카드 내용이 정해진다. 항목은 이미 한 줄이라 그대로 읽힌다 |
| DECISION8 | 진행 표시와 중복 방지 | 카드 id 를 날짜와 항목 내용 해시로 정하고 `keepOpen` 으로 올린다. 요약은 묶을 날짜를 카드보다 먼저 `pendingSummary` 에 적는다. 진행 표시는 `state/night-log.json` | 작성자 | 진행 표시를 쓰기 전에 끊겨도 열린 카드는 다시 만들어지지 않고, 다시 실행해도 요약 묶음이 바뀌지 않는다. 스펙 DECISION8, DECISION21 을 파일 하나로 지킨다 |
| DECISION9 | 훅과 루프가 다시 알리는 단위 | 세션 시작은 처리할 기록이 있으면 늘, 입력은 세션 id 와 날짜마다 한 번, 루프는 날짜마다 한 번, 깨진 기록만 남으면 날짜마다 한 번 | 작성자 | 입력마다 알리면 사용자 대화가 매번 막힌다. 이어 열기는 세션 id 가 같아 세션 시작에서 늘 알려야 끊긴 처리가 이어진다(스펙 DECISION8). 사람 없는 세션은 루프 알림이 깨운다 |
| DECISION10 | 날짜 경계의 시간대 | 코드 상수 `Asia/Seoul` 06시 | 작성자 | 스펙 DECISION17 이 한국 시간으로 정했다. 머신 시간대가 달라도 같은 날짜가 나와야 한다. 설정 키는 바꿀 사람이 생길 때 더한다 |
| DECISION11 | `orch cleanup handoff` 와 `cleanup.handoff_days` 이름 | 바꾸지 않는다 | 작성자 | 명령과 설정 키는 출력 계약이고 스펙 범위 밖이다. 문서에서 이 명령이 `from-workers/` 를 본다고 적는다 |

## PR 나눔

| 번호 | 이름 | 맡는 요구사항 | 앞 PR |
| --- | --- | --- | --- |
| 1 | 미리보기 정리 | REQ11, REQ12, REQ13 | - |
| 2 | 폴더 방향 나누기와 옛 폴더 옮기기 | REQ1, REQ2, REQ3, REQ4, REQ5, REQ14 | 1 |
| 3 | 밤사이 기록 | REQ6, REQ7, REQ8, REQ9, REQ10 | 2 |

순서는 스펙 DECISION11 을 따른다. PR 2 와 PR 3 이 함께 고치는 파일은 `lib/paths.ts` 의 `NAMES`, `cleanup/steps/state.ts`(PR 3 은 상태 파일 기한 목록 한 줄), `references/overlay.md` 표, `references/replying.md` 다. 순서대로 머지하면 PR 3 이 PR 2 위에서 시작해 충돌이 없다.

### PR 1 바꿀 파일

- `scripts/lib/folder-retention.ts`: `previewCandidates`, 카드 만료 판정. `approvalPreviewCandidates` 와 `previewNamesHeld` 는 이 함수로 합친다.
- `scripts/core/approvals.ts`: `applyExpire`.
- `scripts/cleanup/steps/state.ts`: `sweepPreviews` 가 새 판정, `folder_days`, 카드 만료와 `APPROVAL-EXPIRED` 줄을 쓴다.
- `scripts/cleanup/steps/output.ts`, `scripts/lib/output.ts`: 짧은 출력에 `APPROVAL-EXPIRED` 와 `preview-stale` 후보 줄 규칙.
- `scripts/cleanup/handoff-cleanup.ts`: 미리보기를 `push`(Run 에 묶인 후보만 받는 함수) 밖에서 새 판정으로 보고, 카드 만료 단계와 `APPROVAL-EXPIRED` 줄을 정기 정리와 같이 둔다. 미리보기에서 `referenced` 를 쓰지 않는다.
- `scripts/loop/steps/cleanup.ts`, `scripts/lib/notice-digest.ts`: `APPROVAL-EXPIRED` 알림과 그 종류 등록.
- `references/waiting.md` 의 알림 표, `docs/data-schema.md` 의 state 표(`approval-expired.json`).
- `references/overlay.md` 의 `previews/` 줄, `references/cleanup.md` 의 정리 설명, 머리 주석.
- 테스트: `folder-retention`, `cleanup-sweep`, `handoff-cleanup`, 루프 정리 단계의 테스트 파일. 변경 조각 `skills/orch/changes/`.

### PR 2 바꿀 파일

- `scripts/lib/paths.ts`, 새 `scripts/lib/legacy-handoff.ts`, `scripts/lib/folder-retention.ts`(`handoffCandidates` 의 폴더 이름), `scripts/lib/pr-handoff.ts`, `scripts/queue/finish-pr.ts`.
- `scripts/cleanup/steps/state.ts`, `scripts/cleanup/handoff-cleanup.ts`, `scripts/cleanup/steps/output.ts`, `scripts/lib/output.ts`: 옛 폴더 옮기기와 `from-workers/` 정리, 대응 기록 정리, `MOVED` 짧은 줄.
- `scripts/doctor/orch-doctor.ts`: `HANDOFF-RETIRED` 줄. `docs/data-schema.md` 의 state 표(`from-workers-moves.json`, `from-workers-moved`).
- `scripts/spec/spec-lint.ts`, `scripts/spec/sync-common.ts`, `scripts/lib/spec.ts`(첨부 폴더), `scripts/lib/worker-spec-copy.ts`.
- 옛 경로 거절: `scripts/board/board-approval.ts`, `scripts/worker/worker-ask.ts`, `scripts/worker/worker-report.ts`, `scripts/request/orch-request.ts`.
- 문서: `templates/spec-common.md`, `references/replying.md`, `references/spec-writing.md`, `references/overlay.md`, `references/cleanup.md`, `references/launch.md`.
- 테스트: 위 모듈의 테스트와 `spec-lint`, `worker-spec-copy`, `pr-handoff`, `finish-pr` 테스트의 경로. 두 맥 인계 테스트는 고치지 않는다.

### PR 3 바꿀 파일

- `scripts/lib/paths.ts`(`night-log`), 새 `scripts/lib/night-log.ts`, 새 `scripts/night/night-log.ts`, `scripts/lib/commands.ts`(새 `night` 묶음).
- 새 `hooks/night-log-morning.ts`, `hooks/hooks.json`(SessionStart 항목과 새 UserPromptSubmit), `hooks.json` 의 `description`.
- `scripts/doctor/orch-doctor.ts` 에 `NIGHT-LOG` 줄, `references/doctor.md`.
- 새 `scripts/loop/steps/night-log.ts` 와 루프 단계 등록, `scripts/lib/notice-digest.ts` 와 `references/waiting.md` 의 `NIGHT-LOG` 알림.
- `docs/data-schema.md` 의 state 표(`night-log.json`, `night-log-hook/`).
- `scripts/cleanup/steps/state.ts`: `state/night-log-hook/` 을 상태 파일 기한 목록에 더한다.
- 문서: 새 `references/night-log.md`(기록하는 때와 아침 보고 절차), `SKILL.md` 의 0단계와 원칙, `references/replying.md` 의 사용자 결정 절, `references/overlay.md` 표.
- 테스트: `night-log` 라이브러리, 명령, 훅. 변경 조각.
