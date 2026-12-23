# 저장소 오버레이

`<repo-root>/.orch/overlay.md` 는 이 스킬의 코어가 모르는 저장소 고유 사정을 담는다.
코디네이터가 그 저장소의 worker 를 띄우기 전에 먼저 읽고, 코어와 어긋나면 오버레이를 따른다.
없으면 코어 기본값으로 동작한다. `.orch/` 폴더의 구조는 아래 「orch 작업 폴더」 가 소유한다.

**오버레이에는 저장소마다 달라지는 값과 절차만 둔다.** 코어의 단계와 규칙을 옮겨 적지 않는다.
옮겨 적으면 코어가 바뀔 때 오버레이의 사본이 낡는다.
기능 루프의 다음 단계 worker 를 바로 띄우는 규칙은 [`feature-loop.md`](feature-loop.md#전이) 에 있으므로 저장소 오버레이에서 같은 규칙을 지워도 된다.

## 적을 것

| 항목 | 담는 것 | 쓰는 단계 |
| --- | --- | --- |
| 기준 브랜치 | PR 의 base, `--base-branch` 에 줄 원격 브랜치 | 3, 7 |
| 공통 지시서 | 저장소 고유 규칙을 적은 파일 경로. 값은 설정 `worker.common` 에 둔다 | 2 |
| 검증 명령 | worker 와 코디네이터가 돌릴 포맷, lint, 테스트 명령 | 2, 6 |
| 머지 조건 | 필수 체크 이름(`--required` 로 넘길 값), base 최신을 품게 할지(`--require-up-to-date`), 관리자 우회 가능 여부, 머지 방식(merge, squash) | 7 |
| 합친 사본 검사 | 같은 파일을 고친 PR 을 base 와 합친 사본에서 돌릴 `hooks/verify-merged.ts`, 사본 폴더(`--copy-dir`), 겹치지 않아도 검사할지(`--verify-merged-when`), 검사 없이 머지할 문서 glob(`--docs-glob`). 폴더는 저장소 hook 이 워크트리를 허용하는 곳이다 | 6, 7 |
| 무거운 검사 분류 | 같은 PC 에서 혼자 돌아야 하는 전체 검사와 브라우저 검사 명령, 대기열을 거치지 않아도 되는 가벼운 명령 | 6 |
| 문서 PR 의 CI | 문서만 바꾼 PR 이 CI 를 생략하는지, 그때 머지 큐에 줄 `--docs-glob` | 7 |
| 머지 전 명령 | DB 마이그레이션이 든 PR 앞의 백업 명령과 인자, 보관 개수 | 7 |
| 머지 뒤 명령 | `hooks/after-queue.ts`가 머지 뒤 한 번 돌릴 배포 명령. 문서 PR 만 머지했을 때 건너뛸지(`CODE_PRS`) | 7 |
| 마이그레이션 순서 | 마이그레이션 PR 끼리의 머지 순서, 모듈별 선후, 공유 DB 에 적용하지 않는 규칙. 번호는 `orch queue reserve` 로 예약한다. SQL 은 `migrations.dirs` 에, `--kind java` 는 `migrations.watch` 폴더에 경로를 받는다. 번호 붙은 ADR 은 `--kind adr` 로 `adr.dirs` 폴더에 받는다 | 2, 7 |
| CI runner 장애 대응 | runner 가 offline 이 됐을 때 누가 무엇을 하는지, 끊긴 실행을 다시 돌리는 명령 | 4, 7 |
| 원격 접속 규칙 | 개발 서버 조회에 쓸 접속 설정, 읽기만 허용하는지 | 2 |
| 비밀값 규칙 | 읽지 않을 파일, 비밀값을 넘기는 방법 | 2 |
| 업무 시스템 연동 | 업무 등록 양식, 상태 전환 시점, 링크 규칙 | 7 |
| 머지 뒤 정리에서 지울 문서 위치 | 지시서 사본, 설계 메모, PR 본문을 두는 폴더 | 7 |
| 지시서 폴더 | `orch cleanup sweep --specs-dir` 에 줄 경로. worktree 이름과 같은 지시서를 지운다. PR 본문 파일은 이 폴더에 두지 않는다(게시가 막혔을 때만 `from-workers/pending/<워크트리 이름>/`) (예: `.orch/specs/`) | 4, 7 |
| spec-lint | `## spec-lint` 절에 코디네이터 소유 경로, 소유 계약, 금지 문구, 추가 전용 폴더(PR 마다 새 파일만 더해 겹침 검사에서 빼는 폴더, 예: `.changelog/fragments/`). 형식은 `scripts/spec/spec-lint.ts` 머리 주석. 오버레이가 가리키는 경로는 `--check-overlay` 가 `origin/<base>` 와 대조한다 | 2 |
| 공부 후보 | 사용자가 고른 후보를 글로 쓸 스킬 이름과 글이 놓일 저장소. 없으면 글을 쓸 때 어디에 쓸지 묻는다. 절차는 [`study-candidates.md`](study-candidates.md) | - |
| 진행 보드 | 보드 파일 위치 | 4, 7 |
| 머지 뒤 마무리 | 설정 `finish` 절. 업무 완료 명령은 `.orch/hooks/after-deploy.ts` 에 둔다 | 7 |
| 산출물 정리 | 설정 `cleanup` 절 | 7 |
| Docker 자원 | 설정 `docker` 절. 검사 스크립트가 띄우는 임시 컨테이너의 표식과 이름, 해시 태그로 쌓이는 이미지 이름 | 7 |
| 머지 큐 기본 옵션 | 설정 `queue` 절. 머지 전 명령은 `.orch/hooks/before-merge.ts`, 합친 사본 검사 명령은 `.orch/hooks/verify-merged.ts` 에 둔다 | 7 |

## 배포 뒤 확인 켜기

배포 환경에서 직접 확인해야 하는 항목이 있는 저장소는 `.orch/overlay.md` 에 적용 대상과 확인 방법을 적는다. 코디네이터는 [기능 검증과 완료](feature-loop.md#기능-검증과-완료) 기준에 따라 해당 작업에만 [보드 단계](board.md#배포-뒤-확인)를 둔다.

> 외부 결제 정산이 바뀌는 작업은 배포 뒤 확인을 켠다. 코디네이터가 배포 뒤 실제 거래의 정산 결과를 조회해 승인된 금액과 일치하는지 확인한다.

## orch 부르기

스크립트는 `orch <묶음> <동작> [인자]` 로 부른다. 묶음과 동작은 `orch --help` 가 보이고, 원본은 명령 표 `scripts/lib/commands.ts` 다.
저장소(`--repo`), Run(`--run`), 지시서 폴더(`--specs-dir`), 대기의 루프 저장소(`--loop-repo`)는 주지 않으면 작업 폴더와 코디네이터 터미널에서 읽는다.
다른 저장소나 다른 Run 이면 그 값을 준다.
기본 출력은 판정 줄(대문자 낱말로 시작하는 줄)과 결과 데이터다. 설명과 진행 줄은 `--full` 로 본다.
명령마다의 줄은 각 스크립트 머리 주석의 「짧은 출력」 이 소유한다. 루프, worker, 보드는 `orch status` 로 한 번에 본다.

`orch` 는 부를 때마다 설치 기록의 지금 설치된 번들을 골라 실행하므로, 갱신이나 프로필 전환 뒤에도 옛 번들을 부르지 않는다.
PATH 에 없는 셸(Codex, 사람 셸)은 SKILL.md 「0. 시작 점검」 의 셸 함수를 쓰고, `orch doctor install-cli` 를 한 번 돌리면 `~/.local/bin/orch` 가 생긴다.
worker 의 공통 지시서는 `orch …` 만 쓴다. 그래서 Claude 가 아닌 worker 를 띄울 때 `orch worker launch` 와 `orch worker resume` 이 worker 셸(로그인 셸)의 PATH 에 실행기와 node 가 있는지 먼저 본다.
못 찾으면 띄우지 않고 고칠 명령을 낸다.
<!-- orch-compat -->
옛 꼴 `"$SKILL_DIR/bin/orch.ts" <스크립트 이름> [인자]` 도 같은 스크립트를 같은 인자로 부르고 stderr 에 새 꼴을 안내한다. 옛 이름을 지우는 PR 까지 받는다.
저장소 스크립트가 orch 를 부르는 방법은 아래 「저장소 스크립트에서 orch 부르기」 가 소유한다.
캐시의 스크립트를 직접 불러 현재 설치 기록과 다르면 stderr 에 `STALE-BUNDLE` 경고와 현재 진입점 경로가 나온다.

**`orca orchestration` 조회를 직접 부를 때는 `--full` 을 붙인다.** `--full` 이 없으면 줄인 보기라 `dispatchStatus`, `resource`, `thread_id` 처럼 판정에 쓰는 키가 빠진다.
스크립트는 스스로 붙인다(`scripts/lib/orca.ts` 의 `withFull`).

## 설정 바꾸기

`config.json` 에는 기본값을 바꿀 키만 둔다. 설정을 볼 때는 `orch config show` 나 `orch config get` 을, 바꿀 때는 `orch config set` 과 `orch config unset` 을 쓴다. 옵션은 `--help` 가 보인다.
키의 뜻, 타입, 짝 조건은 `orch config show --all <절>` 이나 `orch config show --all <절.키>` 로 본다. 원본은 코드라 이 문서에 키 표를 두지 않는다.
worker 는 공유 설정을 바꾸지 않고 필요한 변경을 코디네이터에게 요청한다.

```bash
orch config show --all queue
orch config set pipeline.tick_sec 60 --json
orch config set finish.deploy_workflow deploy.yml finish.deploy_branch main
```

대부분의 값은 다음 틱에 반영된다. 루프를 다시 띄워야 하는 값은 `set` 이 알린다.

켜는 시점은 이렇다.

| 상황 | 설정 |
| --- | --- |
| 머지 전에 최신 base 를 합치게 한다 | `queue.require_up_to_date`. 겹치는 PR 만 합치려면 `queue.up_to_date_when` 을 `overlap` 으로 둔다([`cleanup.md`](cleanup.md)) |
| 배포가 끝나기를 기다린다 | `finish.deploy_workflow` 와 `finish.deploy_branch` |
| 상주 루프가 스스로 머지한다 | `queue.auto_merge` 와 아래 「자동 머지 리뷰 조건」 |
| CI 가 없는 저장소 | `queue.allow_no_checks`. 플러그인을 갱신한 뒤에 켠다 |

## 마무리 설정 파일

`<repo>/.orch/config.json` 이 있으면 머지 큐, 마무리, 정리가 읽는다. `--config FILE` 로 다른 파일을 줄 수 있고 명령줄 옵션이 파일 값보다 우선한다.
공통 지시서에 채우는 값(`worker.common`)의 이름과 기본값은 `orch config show --all worker.common` 이 보인다.
업무 완료와 합친 사본 검사 명령은 설정 칸이 아니라 `.orch/hooks/after-deploy.ts`, `.orch/hooks/verify-merged.ts` 에 둔다. 쓰는 법은 [`hooks.md`](hooks.md) 다.

### 뒤처진 PR 미리 최신화

`pipeline.refresh_slots` 를 1 이상으로 두면 상주 루프가 머지 차례 전에 뒤처진 PR 에 base 를 합친다. `queue.require_up_to_date` 가 true 인 저장소에서만 돈다. 효과는 [`cleanup.md`](cleanup.md) 의 「머지 차례 전에 미리 최신화하기」 를 본다.
값은 CI runner 수보다 작게 둔다. 최신화 하나가 PR CI 한 벌을 돌리고 worker 의 push, 머지 큐, base 브랜치의 CI 도 같은 runner 를 쓴다.
runner 5대 저장소는 2~3 을 권한다. PR CI 한 벌이 job 여럿을 함께 돌리면 그만큼 줄인다.

### 계약 머리 자동 합치기

병렬 PR 이 계약 파일 맨 위의 버전과 변경 설명 줄을 함께 고쳐 충돌이 잦은 저장소는 `contracts.merge_command` 와 `contracts.paths` 를 함께 둔다. 계약 파일만 충돌한 PR 을 orch 가 worker 없이 합쳐 push 하고 결과는 PR CI 가 검증한다.
절차와 출력 줄은 `scripts/lib/pr/contract-merge.ts` 머리 주석이 소유한다.

## orch 작업 폴더

orch 의 파일은 주 checkout 의 `.orch/` 아래에 둔다. 워크트리에서 불러도 같은 폴더다.
이름과 경로는 `scripts/lib/paths.ts` 의 `NAMES` 가 정하고, 셸과 문서에서는 `orch paths specs` 처럼 이름으로 받는다.
루트를 옮기려면 `ORCH_DIR` 을 orch 스크립트를 부르는 모든 환경(코디네이터 셸, 훅)에 같은 값으로 둔다.

| 경로 | 담는 것 |
| --- | --- |
| `overlay.md` | 이 문서가 다루는 저장소 규칙 |
| `config.json` | 위의 마무리 설정 파일 |
| `specs/` | 지시서와 저장소 고유 규칙을 적은 `spec-common.md`, 지시서에 딸린 코디네이터 입력(`specs/<지시서 이름>/`). 보존 기한은 아래 작업 산출물 표를 따른다 |
| `from-workers/` | worker 가 코디네이터에게 돌려주는 파일. 지우는 때는 아래 「작업 산출물의 자리와 지우는 때」 |
| `queue/` | 머지 큐와 마무리(`finish-<PR>.out`, `.pid`) 출력 |
| `state/` | 상주 루프와 충돌 알림이 기억하는 것. 생존, 완료, 끊김, 미답변 기록과 무거운 검사 대기열, 정리한 공통 지시서의 원본(`state/common-rules/`)이 있다. 알림은 Orca Run 메일함이 소유한다([`data-schema.md`](../../../docs/data-schema.md)) |
| `hooks/` | 이벤트 핸들러 `<이벤트>.ts`. 쓰는 법은 [`hooks.md`](hooks.md) |
| `bin/` | 저장소 포장 스크립트 |
| `feedback/` | worker 가 쌓은 스킬 개선 후보. 다시 보는 법은 [`feedback-review.md`](feedback-review.md) |
| `study/` | 일하다 생긴 공부 후보. 후보마다 `<slug>.md` 하나다. 모으고 글 쓰기로 넘기는 법은 [`study-candidates.md`](study-candidates.md) |
| `knowledge/` | 맥락 문서 저장소로 넘길 지식 후보. 후보마다 `<적은 날>-<해시>.md` 하나다. 명령이 지우지 않는다. 적는 법은 [`knowledge-candidates.md`](knowledge-candidates.md) |
| `previews/` | 사용자가 볼 미리보기(승인 카드, content-preview 본문, `/report` 보고서). 코디네이터 보고의 슬러그는 [`user-report.md`](user-report.md) 가 정한다. 지우는 때는 아래 「작업 산출물의 자리와 지우는 때」 |
| `night-log/` | 밤사이 기록. 날짜마다 `<YYYY-MM-DD>.md` 하나다. 쓰는 법과 아침 처리는 [`night-log.md`](night-log.md) |

### 작업 산출물의 자리와 지우는 때

작업 중에 생기는 파일은 아래 표대로 둔다. 지시서 검사(`spec-lint`)가 표 밖의 자리를 막고, 정기 정리(`orch cleanup sweep`, 루프도 부른다)가 표대로 휴지통 폴더로 옮긴다. 사람이 확인하고 지울 일을 없애려는 것이다(사용자 결정 2026-11-24).
정리는 모두 미리 보기와 `--apply` 를 나누고, 기한은 `cleanup` 절의 설정으로 바꾼다. 판정 코드는 `scripts/lib/cleanup/folder-retention.ts`(previews 포함), `scripts/lib/queue/queue-logs.ts`, `scripts/cleanup/steps/state.ts`, `scripts/cleanup/steps/specs.ts` 에 있다.

| 폴더 | 담는 것 | 이름 꼴 | 지우는 때 |
| --- | --- | --- | --- |
| 세션 임시 폴더 | 한 번 쓰고 끝나는 파일(PR 본문 초안, 조사 결과). 미리보기 위치는 아래 행에 따른다 | 자유 | OS 가 지운다 |
| `from-workers/` | worker 가 코디네이터에게 돌려주는 파일(대신 게시할 본문, ask 로 확인받을 본문). 코디네이터가 worker 에게 주는 입력은 두지 않는다 | `pr-<번호>/`, `pending/<워크트리 이름>/` 두 꼴만 | `pr-<번호>/` 는 그 PR 이 머지되거나 닫히면 바로. 정기 정리는 그 PR 의 worker 가 살아 있거나 PR 과 worker 를 조회하지 못하면 남긴다. `pending/` 은 그 워크트리가 없어지고 `cleanup.handoff_days`(기본 3)일 뒤. 두 꼴 밖의 이름은 이름에 든 PR 이 닫혔으면 바로, 아니면 같은 기한 뒤. 진행 중이거나 띄우기를 기다리는 지시서가 가리키면 그 작업이 끝날 때까지 남긴다. 예외로 `knowledge/` 는 옮기지 않은 지식 파일(`orch knowledge harvest`)이 있는 동안 남기고, 모두 옮긴 뒤에는 두 꼴 밖 규칙을 따른다 |
| 옛 `handoff/` | 바꾸기 전의 worker 반환 자리. 명령은 읽지 않는다 | `from-workers/` 와 같다 | `--apply` 로 도는 첫 정리(정기 정리와 `orch cleanup handoff`)가 지금 규칙으로 정리할 것은 휴지통, 나머지는 `from-workers/` 의 같은 상대 경로로 옮기고 폴더를 지운다. 대응은 `state/from-workers-moves.json` 에 남는다([`cleanup.md`](cleanup.md#옛-handoff-폴더-옮기기)) |
| `previews/` | 사용자가 볼 미리보기(승인 카드와 결정 질문 사본, content-preview 본문, `/report` 보고서) | 승인 카드는 `previews/<보드 항목 id>/`, 그 밖에는 자유 | 정기 정리와 `orch cleanup handoff` 가 같은 판정(`scripts/lib/cleanup/folder-retention.ts` 의 `previewCandidates`)으로 Run 과 상관없이 옮긴다. 카드가 그 폴더 안을 가리키면, 그 카드가 모두 쓰였거나(확인 통과) 거둬졌거나 다른 카드로 바뀌고 30분이 지난 뒤 옮긴다. 승인 버튼이나 고쳐 달라 버튼이 눌린 뒤 확인 단계를 거치지 않은 카드는 눌린 지 `cleanup.folder_days`(기본 3)일이 지나면 닫힌 카드로 보아 30분 대기 없이 옮기고, 카드도 닫는다(`cancelled`, 이유 `expired`). 지키는 카드가 없는 미리보기는 마지막으로 바뀐 뒤 `cleanup.folder_days`(기본 3)일이 지나면 옮긴다. 열린 카드와 기한 안의 카드가 가리키는 이름, `previews/.keep` 의 이름, 끝나지 않은 보드 항목(done 이 아닌 항목)의 id 와 같거나 `<id>-`, `<id>.`, `<id>_` 로 시작하는 이름은 남긴다. 보드 파일 본문에 이름이 적힌 것만으로는 지키지 않는다. 승인 파일을 읽지 못하면 남긴다. 보드 파일을 읽지 못하면 폴더는 남기고 기한이 지난 눌린 카드는 닫는다. 카드 기한은 `folder_days` 가 1보다 작아도 1일이다 |
| `data/` | 여러 날 다시 돌리는 검증 도구와 그 기준값(모델 비교 자료 포함) | `data/<보드 항목 id>/` | 진행 중(`doing`) 또는 대기 중(`wait`)인 보드 항목과 이름이 같은 폴더, 사용 중인 승인 미리보기가 들어 있는 폴더는 남긴다. 그 밖의 폴더는 폴더와 하위 항목의 가장 늦은 수정 시각부터 `cleanup.handoff_days` 일이 지나면 휴지통으로 옮긴다. 보드, 승인 기록 또는 카드 보존 기간을 읽지 못하면 폴더를 남긴다. 직계 일반 파일은 기존 기한을 적용하고 심볼릭 링크는 남긴다 |
| `knowledge/` | 맥락 문서 저장소로 넘길 지식 후보. `orch knowledge add` 만 쓴다([`knowledge-candidates.md`](knowledge-candidates.md)) | `<적은 날>-<해시 8자>.md` | 명령도 정기 정리도 지우지 않는다. 넘김이나 뺌으로 닫혀도 같은 주제 판정에 쓰여 남긴다. 묶음 진행 표시는 `state/knowledge.json` 에 둔다. 묶음 본문, 확인본, 보낸 본문은 `previews/knowledge-<묶음 키>/` 에 두고 위 `previews/` 규칙으로 옮긴다 |
| `night-log/` | 밤사이 기록. `orch night add` 만 쓴다([`night-log.md`](night-log.md)) | `<YYYY-MM-DD>.md`. 날짜는 한국 시간 06시로 나눈다 | `orch night morning` 이 요약은 HTML 보고서로, 물을 것은 보드의 결정 필요 항목으로 올린 뒤 기록을 휴지통으로 옮긴다. 처리 전 기록과 읽지 못한 기록은 정기 정리도 `orch cleanup handoff` 도 옮기지 않는다. 요약 미리보기는 `previews/night-log-<처리한 날짜>/` 에 두고 위 `previews/` 규칙으로 옮긴다 |
| `queue/` | 머지 큐와 마무리 출력(`finish-<PR>.out`, `.pid`) | 지금 이름 규칙 | 든 PR 이 모두 머지되거나 닫히고 그 큐나 마무리가 끝났으면 `cleanup.queue_days`(기본 1)일 뒤. 열린 PR 과 실행 중인 것은 남긴다 |
| `state/` | 상주 루프와 정리가 기억하는 것 | 지금 이름 규칙 | 띄우기 기록, 마무리 표시, GitHub 조회 로그만 기한 뒤. 대상과 기한은 [정리](cleanup.md#정리)의 보존 기한 표 |
| `specs/` | 지시서와 `spec-common.md`, 지시서에 딸린 코디네이터 입력 | 지금 이름 규칙. 입력은 `specs/<지시서 이름>/`(파일 이름에서 `.md` 와 앞의 `spec-` 를 뗀 이름) | 워크트리 정리 때. 입력 폴더는 그 지시서를 옮길 때 함께 옮긴다. 워크트리 없이 남은 지시서는 PR 이 모두 머지됐으면 바로, 열린 PR, 살아 있는 worker, 대기 중인 배포 뒤 확인 어디에도 속하지 않으면 `cleanup.specs_days`(기본 3)일 뒤. `spec-common.md` 는 남긴다 |

## 저장소 스크립트에서 orch 부르기

**저장소의 `.orch/bin/` 스크립트와 `.orch/queue-env.sh` 같은 파일은 번들 경로를 박지 않는다.** 플러그인 경로는 프로필과 버전마다 바뀌어(`<설정 폴더>/plugins/cache/<마켓플레이스>/<플러그인>/<해시>/`), 박아 둔 경로는 갱신 뒤 옛 스크립트를 조용히 부른다. 저장소 체크아웃 경로도 그 체크아웃이 다른 브랜치에 있으면 main 과 다른 스크립트가 돈다.
아래 한 줄이 설치 기록에서 orch 실행기(플러그인 루트의 `bin/orch`)의 위치를 풀고, 스크립트는 `"$ORCH" <묶음> <동작> [인자]` 로 부른다. 저장소 스크립트는 PATH 의 `orch` 를 믿을 수 없어(Codex, 훅, cron) 경로를 푼다. 실행기가 그 호출의 설치 기록을 다시 읽어 현재 번들의 진입점에 넘긴다. 스크립트마다 새 셸이 뜨면 스크립트마다 이 줄을 둔다.
고르는 규칙은 `scripts/lib/install-record.ts` 의 `selectBundle` 과 같다. user 범위 설치본의 기록 경로가 사라졌으면 현재 설정 폴더와 ~/.claude 의 plugins 아래에서 같은 상대 경로를 차례로 찾는다. user 범위 기록에서 쓸 번들을 찾지 못하면 3 으로 끝난다.

```bash
ORCH=$(node -e 'const fs=require("node:fs"),os=require("node:os"),p=require("node:path");const h=p.join(os.homedir(),".claude"),d=process.env.CLAUDE_CONFIG_DIR||h;let l;try{l=JSON.parse(fs.readFileSync(p.join(d,"plugins","installed_plugins.json"),"utf8")).plugins["fos-skills@fos-skills"]}catch{}l=Array.isArray(l)?l.filter(e=>typeof e?.installPath==="string"&&e.installPath):[];const u=l.filter(e=>e.scope==="user");const dir=x=>{try{return fs.statSync(p.join(x,"skills","orch","scripts")).isDirectory()}catch{return false}};const moved=x=>{if(fs.existsSync(x))return [];const m=p.sep+"plugins"+p.sep,i=x.indexOf(m),t=x.slice(i+m.length);return i<0||!t||t.split(p.sep).includes("..")?[]:[p.join(d,"plugins",t),p.join(h,"plugins",t)]};const b=(u.length?u:l).flatMap(e=>u.length?[e.installPath,...moved(e.installPath)]:[e.installPath]).find(dir);if(!b||!fs.existsSync(p.join(b,"bin","orch"))){console.error("orch: fos-skills 설치본이 없거나 실행기가 없는 옛 번들이다. claude plugin update fos-skills@fos-skills");process.exit(3)}console.log(p.join(b,"bin","orch"))') && "$ORCH" slot mem --help
```

<!-- orch-compat -->
옛 꼴 `"$ORCH" --path [이름]`(진입점 경로를 풀던 예전 한 줄)도 스크립트 폴더와 그 스크립트의 파일 경로를 낸다. 스크립트를 `node` 가 아닌 다른 방식으로 불러야 할 때 쓴다.
고치는 중인 체크아웃의 스크립트를 확인하려면 `ORCH_SCRIPTS_DIR` 에 그 체크아웃의 `skills/orch/scripts` 를 준다. 설치 기록보다 앞서고, 실행기와 진입점이 그 체크아웃의 진입점으로 넘긴다.
저장소에 복사해 둘 것은 실행기 `bin/orch` 다. Node 내장 모듈만 쓰는 한 파일이라 복사해도 설치 기록을 따라간다. 진입점 `skills/orch/bin/orch.ts` 는 같은 번들의 lib 를 읽어 한 파일로 돌지 않는다.

보드 파일도 기본값은 `.orch/board.json`이다. 경로 선택은 [work-board README](../../../extensions/work-board/README.md#보드에-항목-적기)에 있다.

스크립트가 `.orch/` 아래를 처음 만들 때 `.git/info/exclude` 에 `/.orch/` 를 더해 git 이 무시하게 한다. 저장소의 `.gitignore` 는 바꾸지 않는다.
오버레이와 설정을 저장소에 커밋해 함께 쓰려면 `git add -f .orch/overlay.md` 로 추적한다.
공개 저장소에 올리면 안 되는 값(서버 이름, 접속 설정 경로, 호스트 이름, 프로젝트 코드)이 있으면 추적하지 않는다.

## 공통 지시서 사본 정리

공통 규칙은 스킬이 직접 넘긴다. 저장소에 복사해 둔 옛 `spec-common.md` 가 남은 저장소는 worker 를 새로 띄우지 못한다. 이미 도는 worker 와 그 후속 지시는 영향을 받지 않는다.
사본과 설정은 Git 에 없으므로 orch 를 쓰는 컴퓨터마다 따로 한다.

1. 스킬을 올리기 전에 새 버전의 코드로 `orch spec common-check` 와 `orch spec common-migrate` 미리보기를 돌려 저장소마다 빠진 값과 남길 줄을 알아 둔다. 이전 버전은 `worker.common` 을 모르는 키로 보고 멈추므로 값을 미리 쓰지 않는다.
2. 스킬을 올린 뒤 `orch loop status` 로 상주 루프가 새 번들로 도는지 확인한다.
3. `orch spec common-check` 로 정리할 저장소의 목록을 받는다. `COMMON-OK` 가 아닌 곳이 하나라도 있으면 1, 등록 목록을 읽지 못하면 2 로 끝난다.
4. 저장소마다 `orch spec common-migrate --repo <저장소>` 로 미리보기를 본다.
   - 지시서가 별도 위치의 공통 지시서를 사용하면 띄우기 오류에 나온 `--file <공통 지시서>` 를 미리보기와 적용에 함께 준다.
   - `MIGRATE-KEEP` 은 저장소 파일에 남길 줄, `MIGRATE-CHANGED` 는 저장소가 고쳤지만 최신 공통 규칙으로 바뀌어 지워질 줄이다. 지키려면 사본의 이름 표시에 `keep` 을 붙이고 다시 본다.
   - 공통 규칙으로 옮긴 일반 규칙(대기열, 검사 기다리기, stash 와 강제 push)이 다른 문장으로 남아 있으면 적용 전에 사본에서 지우거나 이름을 붙인다.
   - `MIGRATE-BLOCKED` 가 있으면 안내한 명령으로 값을 정하거나 사본을 고친다.
   - 설정의 값과 사본의 값이 다르면 두 값을 보이고 적용을 막는다. 쓸 값을 정해 설정이나 사본을 같게 맞춘다.
5. 남길 줄을 확인했으면 미리보기가 낸 지문으로 적용한다. `orch spec common-migrate --repo <저장소> --apply --confirm <지문>`
6. `common-check` 를 다시 돌려 0 으로 끝나는지 본다. 올리기 전에 기다리던 띄우기는 실패로 빠졌으니 다시 띄운다.

적용하면 원본을 `state/common-rules/` 에 보관하고 되돌리는 명령을 경로까지 채워 낸다. 자동으로 지우지 않는다.
되돌릴 때는 그 명령대로 `orch config unset worker.common` 을 먼저 하고, 원본을 저장소 파일에 덮어쓴 뒤 스킬 버전을 내린다. 순서를 바꾸면 이전 버전이 모르는 키 때문에 멈춘다.
분류와 종료 코드는 `common-migrate.ts`, `common-check.ts` 머리 주석이 소유한다.

## 옛 구조가 남았을 때

`.claude/orch-overlay.md`, `.claude/orch-finish.json`, `.omc/orch/`, `.omc/handoffs/specs/` 에 파일이 남은 저장소에서는
설정, 오버레이, 지시서 폴더를 읽는 진입점이 종료 코드 2 로 멈추고 옛 위치마다 옮길 새 자리를 알린다. 옛 위치는 읽지 않고, 옮기는 명령도 없다.
머지 큐와 worker 가 모두 끝난 때에 알린 자리로 직접 옮긴다. `orch paths check` 가 같은 안내를 낸다.

## 예시

```markdown
# orch 오버레이

- 기준 브랜치: develop. 필수 체크 `backend`, 관리자 우회 불가
- 머지 큐는 `--require-up-to-date --required backend` 로 돌린다
- 같은 파일을 고친 PR 은 `hooks/verify-merged.ts`에서 `cd "$copy" && ./gradlew test`를 돌리고 `--copy-dir worktrees/repo`로 머지한다
- 공통 지시서의 저장소 고유 규칙: `.orch/specs/spec-common.md`
- 검증: `scripts/verify.sh format`, `scripts/verify.sh test`
- 머지 전 명령: DB 마이그레이션이 든 PR 은 `PR:./bin/backup-db.sh <db> "before-pr-$PR"`. DB 마다 최근 2개만 보관
- CI runner 가 offline 이면 묻지 않고 runner 호스트를 재부팅하고, 끊긴 실행은 `gh run rerun --failed` 로 다시 돌린다
- 공부 후보: 글쓰기 스킬은 `blog-writer`, 글은 `~/blog` 저장소에 둔다
```

### 자동 머지 리뷰 조건

**리뷰 댓글의 문구로 통과나 막힘을 정하지 않는다(사용자 결정 2026-11-24).** 지금 HEAD 에 아래 가운데 하나가 있어야 독립 리뷰가 있다고 본다. 둘 다 없으면 루프는 어떤 PR 도 걸지 않는다.

- 믿는 리뷰 봇의 영수증(`queue.auto_review.trusted_bots`). 아래 「믿는 리뷰 봇의 영수증」
- 리뷰 CI 체크(`queue.auto_review.review_checks`)의 success

리뷰 체크는 리뷰가 반영할 곳을 찾으면 실패하는 workflow 여야 한다. 필수 체크로도 두면 머지 큐가 실패한 리뷰로 머지하지 않는다.
리뷰를 댓글로 다시 돌리는 저장소는 `review_workflows` 에 체크 이름과 workflow 파일 이름을 짝지어 둔다.

```json
{ "queue": { "auto_merge": true, "auto_review": { "review_checks": ["claude-review"] } } }
```

리뷰 체크가 리뷰 계정의 사용 한도로 실패하면 막는 실패로 세지 않고 `자동 리뷰 한도, 코디네이터 리뷰로 대신: <체크>` 를 낸다. 코디네이터는 diff 를 직접 읽는다([`cleanup.md`](cleanup.md#재리뷰-상한-뒤-코디네이터-확인)).
판정은 `scripts/core/auto-merge.ts` 머리 주석의 「judgeReview」 와 `scripts/queue/gate.ts` 머리 주석이 소유한다.

#### 믿는 리뷰 봇의 영수증

`queue.auto_review.trusted_bots` 에 봇 계정과 영수증 형식을 목록으로 적는다.

```json
{
  "trusted_bots": [
    {
      "login": "chatgpt-codex-connector[bot]",
      "receipt_marker": "<!-- codex-review-receipt:v1 -->",
      "reviewed_commit": "^\\*\\*Reviewed commit:\\*\\* `([0-9a-fA-F]{7,40})`[ \\t]*\\r?$",
      "request_comment": "@codex review"
    }
  ]
}
```

- `login` 이 같은 GitHub 봇 계정의 댓글과 리뷰만 본다. `receipt_marker` 는 한 줄 전체가 같아야 한다.
- `reviewed_commit` 은 첫 캡처 그룹에서 7~40자리 커밋을 읽는 JavaScript 정규식이다.
- `request_comment` 를 적으면 루프와 머지 전 검사가 리뷰가 없는 HEAD 에 그 댓글로 리뷰를 요청한다.
- P0, P1, P2 지적을 고친 커밋은 재리뷰를 받는다. 마지막 리뷰에 그런 지적이 없으면 그 뒤 커밋에도 앞 영수증을 인정한다. 회차 상한과 상한 뒤 처리는 `max_rounds`, `on_cap` 키를 본다.

판정과 요청 시점은 `scripts/lib/review/review-bot.ts`, `review-request.ts` 주석이 소유한다.

