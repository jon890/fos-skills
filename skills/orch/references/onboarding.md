# orch 처음 쓰기와 온보딩

코디네이터가 저장소에서 orch 를 처음 쓰거나, 기존 설정을 지금 기본값에 맞춰 다시 볼 때 따르는 절차다.
판정 규칙은 `scripts/core/init.ts`, 쓰기 규칙은 `scripts/lib/setup/init-apply.ts` 머리 주석이 소유한다. 기능의 결정은 `docs/features/orch-onboarding/spec.md` 다.

## 절차

1. `orch init` 으로 제안을 본다. 설정과 공통 지시서를 쓰지 않고, 조사 중 찾은 명령을 실행하지 않는다.
2. "먼저 확인할 값"(기준 브랜치, 필수 CI 체크, 검증 명령)을 사용자에게 근거와 함께 확인받는다. 나머지는 기본값을 따르고, 기본값을 바꾸는 제안과 정리 후보는 사용자가 고른 것만 적용한다. 리뷰 봇을 믿게 하는 설정(`queue.auto_review.trusted_bots`)은 반드시 따로 확인받는다.
3. `orch init --out "$(orch paths tmp)/init-confirm.json"` 으로 확인 파일 초안을 만들고, 확인받은 값만 채운다. 초안은 저장소 안에 쓰지 않는다.
4. `orch init --apply <확인 파일>` 로 적용하고 `INIT-` 줄을 사용자에게 알린다.

## 확인 파일

초안의 `format`, `repo`, `orch_root`, `state` 는 고치지 않는다. `state` 는 제안 때 `config.json` 과 공통 지시서의 지문이다. 적용 때 지문이 다르면 아무것도 쓰지 않고 `INIT-STALE` 뒤 새 제안을 낸다. 새 제안을 다시 확인받는다.

`required.<항목>.choice` 는 아래 가운데 하나다. `null` 로 두면 그 항목은 적용하지 않는다.

| choice | 뜻 | 받는 상태 |
| --- | --- | --- |
| `proposed` | 제안을 그대로 쓴다 | `ready` |
| `input` | `value` 에 사용자가 입력하거나 고른 값을 쓴다. 체크 이름은 목록, 검증 명령은 한 줄이다 | 모두 |
| `keep` | 지금 값을 둔다 | 모두 |
| `none` | CI 가 없다고 확인받았다. `queue.allow_no_checks` 를 켠다 | 필수 CI 체크만 |

- 상태 `choose`(후보 여럿, 근거끼리 다름)와 `hold`(조회 실패, 요금제 제한)는 `input`, `keep`, 또는 필수 CI 체크에 한해 `none` 을 받을 때까지 적용하지 않는다.
- 고른 값이 orch 의 기본 동작(origin/HEAD, GitHub 규칙의 필수 체크)과 같으면 설정에 쓰지 않는다. 기준 브랜치가 origin/HEAD 와 다르면 `finish.base_branch` 에 쓰고, worker 워크트리도 그 브랜치에서 만들도록 `git remote set-head origin <브랜치>` 를 안내한다.
- 검증 명령이 모듈마다 다르면 고른 모듈의 명령만, 둘 이상이면 `&&` 로 이은 한 줄을 입력받는다.
- `changes` 는 `{ "op": "set", "path": "절.키", "value": 값 }` 이나 `{ "op": "unset", "path": "절.키" }` 목록이다. 제안의 "확인받으면 changes 에 넣는다" 와 정리 후보에서 고른 것만 넣는다.
- `spec_values` 는 공통 지시서에 채울 나머지 값(`format_command`, `read_first`, `commit_format`, `pr_format`, `design_dir`, `remote_access`)이다. 값은 한 줄 문자열이나 `false`(해당 없음)다. `format_command` 는 기본값이 없으니 확인받은 명령을 넣고, 포맷 명령이 없는 저장소면 `false` 로 둔다. 나머지는 기본값과 다를 때만 적는다.

## 적용 결과

- 검증 명령과 `spec_values` 는 설정 `worker.common` 에 쓴다. 저장소의 공통 지시서 파일은 고유 규칙만 갖는다.
- 그 파일이 없고 값이 모두 있으면 정리 표시만 든 파일을 만든다. 값이 빠졌으면 만들지 않고 `INIT-MISSING` 으로 이름과 채우는 방법을 알린다. 채우기 전에는 worker 를 새로 띄우지 못한다. 다른 설정 변경은 적용한다.
- 이미 있는 파일은 바꾸지 않는다. 옛 사본이면 `INIT-MANUAL` 로 [정리 절차](overlay.md#공통-지시서-사본-정리)를 안내한다.
- 설정에 오류(모르는 키, 잘못된 타입)가 있으면 그 경로를 고치거나 지우는 변경만 적용한다. 지운 옛 키(`queue.before` 같은 것)는 지우지 않고 `orch doctor migrate-hooks --apply` 로 옮긴다.
- 파일은 하나씩 바꾼다. 일부가 거절되면 고친 뒤 `orch init` 부터 다시 한다. 이미 적용한 변경은 새 제안에 다시 나오지 않는다.

## 적용한 검증 명령이 실패할 때

사용자나 그 명령을 실행한 worker 가 실패를 보고했을 때만 다시 본다. `orch init` 의 후보 조사로 돌아가지 않는다.
실패 내용을 읽고 고칠 명령을 정해 사용자에게 확인받은 뒤, `orch init --out` 초안의 `verify_command` 에 `input` 과 고친 명령을 넣어 `--apply` 한다. 고친 명령도 확인 전에는 실행하지 않는다.
