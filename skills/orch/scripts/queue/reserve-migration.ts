// worker 가 Flyway 마이그레이션 파일이나 ADR 문서를 만들기 전에 다음 번호를 잠금을 걸고 예약한다. 이유는 docs/features/merge/migration-reserve/flow.md 에 있다.
// 파일은 만들지 않는다. 경로만 돌려주고 worker 가 그 이름으로 만든다. 명령이 만들면 다른 worktree 의 경로와 섞인다.
//
// 사용법:
//     reserve-migration.ts --repo DIR --module M --name TEXT [--kind sql|java|adr] [--date YYYY-MM-DD] [--dir DIR] [--branch B] [--base B] [--again [<옛 번호>] [--rename]]
//     reserve-migration.ts --repo DIR --prune
//
//     --repo    대상 저장소. 주 checkout 으로 바꿔 쓴다. 예약 파일과 잠금은 그 주 checkout 의 <orch 루트>/state/ 에 있다.
//               git 작업 트리 안의 디렉터리가 아니면 사용법 오류다(lib/git.ts 의 repoArgProblem)
//     --module  config.json 의 migrations.dirs 에 있는 모듈 이름. 없으면 사용법 오류다.
//               --kind java 면 migrations.dirs 대신 migrations.watch 에, --kind adr 면 adr.dirs 에 그 모듈이 있어야 한다
//     --name    마이그레이션 설명. 영문으로 준다. SQL 은 파일 이름 조각(lib/pr/reservations.ts 의 slug)으로 바꿔 비면 사용법 오류다.
//               Java 는 대소문자를 지켜 클래스 이름 조각으로 쓰고, ASCII Java 식별자가 아니면 사용법 오류다(lib/pr/reservations.ts 의 migrationName).
//               ADR 은 하이픈으로 이은 조각(lib/pr/reservations.ts 의 adrSlug)으로 바꿔 비면 사용법 오류다
//     --kind    sql(기본), java, adr. sql 은 migrations.dirs 의 폴더에 `V<버전>__<slug>.sql` 을,
//               java 는 그 모듈의 migrations.watch 폴더에 `V<버전>__<이름>.java` 를 낸다. Flyway Java 마이그레이션은 클래스 이름이 파일 이름이다.
//               adr 은 adr.dirs 폴더의 파일 이름 형식을 따른다. 번호 꼴은 lib/pr/reservations.ts 의 「ADR 번호」 가 소유한다.
//               날짜 꼴(ADR-YYYYMMDD-<설명>.md)은 결정한 날을 쓰고 다음 번호로 밀지 않는다
//     --date    YYYY-MM-DD. --kind adr 이고 폴더가 날짜 꼴일 때만. 없으면 예약한 날의 로컬 날짜를 쓴다.
//               번호 꼴, 영역 꼴, 빈 폴더, adr 이 아닌 종류와 함께 주면 사용법 오류다. 없는 날도 사용법 오류다.
//               같은 날의 같은 설명은 사용법 오류다. 예약 파일을 바꾸지 않는다
//     --dir     --kind java 에서 그 모듈의 migrations.watch 폴더가 여럿일 때 고른다. 하나면 생략한다.
//               목록에 없는 폴더, 여럿인데 생략, --kind sql 과 함께 주면 사용법 오류다
//     --branch  예약할 브랜치. 기본은 작업 디렉터리의 `git branch --show-current` 다. worker 는 자기 worktree 에서 부른다. 비면 사용법 오류다
//     --base    기준 브랜치. 기본은 origin/HEAD(lib/git.ts 의 defaultBase), 그것도 없으면 main 이다. 앞의 `origin/` 은 뗀다(--base origin/develop 도 develop)
//     --again   같은 브랜치, 모듈, 설명의 예약을 버리고 새 번호를 받는다.
//               설명이 다르고 그 브랜치와 모듈의 예약이 하나이며 번호가 아직 유효하면 번호를 유지하고 설명과 경로만 바꾼다. 번호가 무효면 새 번호를 받는다.
//               옛 번호(`--again V13`, `--again=V13`. `13` 이나 ADR 의 `084` 처럼 접두를 빼도 된다)를 주면 그 브랜치와 모듈에서
//               그 번호의 예약만 다시 정한다. 예약이 여럿이어도 같다. 그 번호가 없거나, 새 설명을 다른 예약이 이미 쓰면 사용법 오류다.
//               설명이 다르고 예약이 여럿인데 옛 번호가 없으면 새 번호를 잡지 않고 사용법 오류(2)로 후보 번호와 경로를 보인다.
//               예약을 바꾸지 않는다. 쓰지 않는 예약이 남지 않게 하려는 것이다.
//               여럿인지는 정리하고 남은 예약으로 센다. 끝난 예약이 파일에 남아 있어도 살아 있는 예약이 하나면 그 예약을 다시 정한다.
//               정리로 빠지는 예약이 하나뿐이면 그 파일을 이름 바꾸기 대상으로 둔다.
//               요청과 다른 종류만 남았고 정리 전에 예약이 둘 이상이면, 그 예약을 이번 요청으로 바꾸지 않고 새 번호를 받는다.
//               이름이 같아도 같다. 저장 목록에 이번 종류와 다른 종류가 함께 있으면 이번 종류만 다시 정한다.
//               같은 명령을 다시 불러도 다른 종류는 남는다. 설명 없이 부르면 다른 종류를 대상으로 삼지 않는다.
//               다른 종류만 그 이름이면 --again 에 준 값으로 그 예약을 고른다.
//               그 예약을 대상으로 삼으면 저장 목록에서 빠지고 그 번호를 새 종류가 다시 받기 때문이다
//     --rename  --again 과 함께만 준다. --again 이 다시 정한 이 브랜치의 옛 예약 파일을 새 경로로 바꾼다.
//               설명만 바뀌어 번호가 그대로면 파일 이름의 설명만 바뀐다. 번호를 새로 받았으면 그 번호의 이름으로 바꾼다.
//               부른 디렉터리가 --repo 와 같은 저장소에서 예약 브랜치를 체크아웃한 워크트리일 때만, 그리고 그 파일이 기준 브랜치에 없을 때만 바꾼다.
//               git 이 추적하는 파일이면 git mv 로 바꿔 인덱스에 둔다. 파일 안 이름을 고쳤으면 그 수정까지 인덱스에 둔다.
//               추적하지 않는 새 파일이면 이름만 바꾸고 스테이징하지 않는다.
//               파일 안의 옛 이름도 새 이름으로 고친다
//               (Java 는 클래스 이름 `V<버전>__<이름>`. 번호가 그대로여도 설명이 바뀌면 클래스 이름을 고친다.
//               ADR 은 `ADR-<번호>` 라 번호가 그대로면 본문을 바꾸지 않는다. SQL 은 파일 안에 버전이 없어 이름만 바꾼다.
//               그 SQL 의 짝인 `<파일>.conf` 도 함께 옮기고 RENAMED 줄을 낸다. 다른 예약의 파일은 옮기지 않는다)
//               옛 경로와 새 경로의 확장자가 다르면 옮기지 않고 RENAME-NONE 이다. 이름 바꾸기가 실패해도 RENAME-NONE 이고 종료 코드는 0 이다.
//               SQL 과 Java 에서 8자리 이상의 번호가 바뀌면 옛 번호를 이름에 가진 다른 추적 경로(리소스 폴더나 파일)도 새 번호로
//               git mv 하고 RENAMED 줄을 더 낸다. 다른 마이그레이션 파일(`V<번호>__…`)은 그 예약의 것이라 옮기지 않는다. 기준 브랜치에 있거나 새 이름이 이미 있는 경로는 옮기지 않고 stderr 에 경고한다.
//               추적 파일 안에 남은 옛 번호(예: Java 의 SUFFIX 상수)는 고치지 않고 stderr 에 경로와 줄을 보인다
//     --prune   번호를 받지 않고 정리만 한다. 형식이 틀린 예약도 파일에서 뺀다. --repo 밖의 옵션과 함께 주면 사용법 오류다
//     옵션은 고유 접두로 줄여 쓸 수 있다(lib/args.ts)
//
// 예약 파일: sql 과 java 는 마이그레이션 예약 파일에, adr 은 ADR 예약 파일에 둔다(lib/pr/reservations.ts 의 ReservationStore).
//     예약할 때는 그 종류의 파일만 읽고 정리하고 쓴다. --prune 은 두 파일을 마이그레이션, ADR 순서로 모두 정리한다.
//     ADR 예약은 상주 루프의 자동 머지가 읽지 않는다. 자동 머지의 번호 판정은 Flyway 마이그레이션만 본다.
//
// 번호: SQL 과 Java 는 같은 모듈의 번호 공간을 함께 쓴다(dirs 와 watch 를 모두 센다). ADR 은 adr.dirs 의 폴더마다 번호 공간이 따로다.
//     base 최고, 열린 PR 이 더한 그 모듈 마이그레이션(ADR 이면 그 폴더의 ADR), 남은 예약 가운데 가장 큰 것의 첫 자리를 올린다.
//     첫 자리가 14자리 UTC 시각(YYYYMMDDHHMMSS)이면 1초 뒤의 시각이다. 초, 분, 시, 날, 달을 넘긴다. 그 밖에는 1 을 더한다.
//     날짜 꼴 ADR 은 그 덧셈을 하지 않는다. 결정한 날(--date, 없으면 예약한 날의 로컬 날짜)을 그대로 쓰고, 같은 날의 같은 설명은 거부한다.
//     같은 브랜치, 모듈, 설명의 예약이 있으면 그 예약을 다시 준다. 설명이 다르고 그 브랜치와 모듈의 예약이 하나이며
//     번호가 아직 유효하면 번호를 유지하고 설명과 경로만 바꾼다. 그 번호가 base 최고 이하가 됐거나(다른 PC 에서 같은 번호가 머지됨)
//     다른 브랜치의 열린 PR 이나 다른 예약과 같으면 새로 정한다. 설정 migrations.out_of_order 가 true 면 SQL 과 Java 는
//     base 최고보다 낮아도 유지하고 base 에 같은 번호가 있을 때만 새로 정한다. 새 번호를 정하는 방법은 같다. 판정은 lib/pr/reservations.ts 의 choose 가 소유한다.
//     열린 PR 은 base 를 가리지 않고 모두 센다. 다른 base 로 가는 PR 의 번호도 나중에 같은 base 에 모일 수 있어 피하는 쪽을 고른다.
//
// 순서: 네트워크 조회는 잠금 밖에서 먼저 하고, 잠금 안에서는 파일만 다룬다.
//     1. 잠금 밖: 예약을 읽고 예약마다 정리 판정을 한다. --prune 이 아니면 `gh pr list --state open --limit 200
//        --json number,headRefName,baseRefName,files` 로 열린 PR 의 마이그레이션이나 ADR 을, 그 뒤 `git fetch --quiet origin <base>`,
//        `git ls-tree -r --name-only origin/<base> -- <모듈 폴더>`(ADR 이면 그 ADR 폴더 하나) 로 base 최고를 읽는다. 하나라도 실패하면 예약하지 않는다.
//        열린 PR 이 200 개 이상이면 목록이 잘렸을 수 있어 실패로 본다.
//        gh pr list 의 files 는 PR 마다 100개에서 잘릴 수 있다. 한 PR 의 files 가 100개 이상이면
//        lib/pr/pr-files.ts 의 completePullFiles 가 `gh repo view --json url` 로 호스트와 owner/repo 를 읽고
//        `gh api --hostname <호스트> --paginate repos/<owner>/<repo>/pulls/<번호>/files` 로 다시 읽는다.
//        다시 읽은 목록이 3000개에서 잘리면 git diff 로 전체를 읽는다. 구하지 못하면 예약하지 않는다.
//        자동 머지, 머지 전 검사, 머지 큐도 같은 함수를 쓴다.
//        gh api 는 origin 을 보지 않아 호스트를 빼면 github.com 으로 간다. 다시 읽지 못하면 예약하지 않는다.
//        모르는 번호를 피한 척 예약하면 겹친다. 정리 판정의 실패는 그 항목을 남길 뿐 실패가 아니다
//     2. 예약 잠금(lib/pr/reservations.ts 의 lockFile)을 잡는다. RESERVE_LOCK_WAIT_MS 동안 잡지 못하면 LOCK-TIMEOUT 이다
//     3. 잠금 안: 예약을 다시 읽고 1 의 정리 판정을 (branch, module, name, at) 이 같은 항목에만 적용한다. 그 사이 더해지거나
//        --again 으로 바뀐 항목은 판정하지 않은 것으로 보고 남긴다. 판정은 근거와 함께 넘긴다(merged 나 gone).
//        근거가 gone(브랜치 없음)인 항목은 지우기 직전에 `git show-ref --verify --quiet refs/heads/<branch>` 로 로컬 브랜치를
//        한 번 더 보고, 1(없음)일 때만 지운다. 0(있음)이거나 확인하지 못하면 남긴다. 1 과 3 사이에 같은 이름의 브랜치가 다시 생겨 그 예약을 reused 로 받았을 수 있기 때문이다.
//        로컬 git 만 보고 네트워크는 부르지 않는다. 근거가 merged(예약 뒤 머지)인 항목은 다시 보지 않고 지운다.
//        쌓인 PR 처럼 다른 base 로 머지된 예약은 번호가 main 최고보다 클 수 있어, 로컬 브랜치가 남는 동안 main 쪽 PR 을 늘 막기 때문이다.
//        그래서 다른 base 로 머지된 브랜치에서 같은 모듈과 설명으로 다시 부른 reused 예약은 같은 순간의 정리가 지울 수 있다.
//        쌓인 PR 이 main 쪽 PR 을 막지 않게 하려고 고른 절충이다.
//        머지됨은 시간이 지나도 뒤집히지 않고, 예약 파일을 잠금 안에서 다시 읽으므로 동시 예약도 서로 다른 번호를 받는다
//     4. 쓰기 직전에 잠금이 아직 내 것인지 본다. 아니면 쓰지 않고 LOCK-LOST 다. 죽은 잠금을 세 실행이 함께 회수하는 경합을 막는다
//        (lib/coordinator/events.ts 의 「잠금」 이 적은 보장 범위)
//     5. 잠금을 푼다(예외 포함)
//
// 정리 판정(예약마다. 같은 브랜치의 조회는 한 번만 한다):
//     `gh pr list --state all --head <branch> --limit 20 --json state,mergedAt,closedAt`
//       OPEN 이 있으면 남긴다. 예약 시각(at) 뒤에 머지된(mergedAt) PR 이 있으면 지운다(근거 merged). 브랜치 이름을 다시 써 남은 옛 PR 은 세지 않는다.
//       머지 없이 닫힌 PR 은 다시 열 수 있어 세지 않는다. PR 이 없거나, 닫힌 것뿐이거나, 머지가 모두 at 이전이면 브랜치를 본다.
//       gh 조회 실패는 판정 못 함이다
//     `git ls-remote --heads origin <branch>`  0 이고 그 브랜치 줄이 없으면 원격에 없음, 있으면 있음, 0 이 아니면 판정 못 함
//     `git show-ref --verify --quiet refs/heads/<branch>`  0 이면 있음, 1 이면 없음, 그 밖은 판정 못 함
//     둘 다 없음이면 지운다(근거 gone. 잠금 안에서 로컬 브랜치를 다시 본다). 하나라도 있음이면 남긴다. 그 밖은 판정 못 함이라 남긴다. 지우면 그 번호가 다시 나가기 때문이다
//     다만 예약 시각(at)에서 RESERVE_GONE_GRACE_MS 가 지나지 않은 예약은 브랜치가 없어도 남긴다. 코디네이터가 worker 를 띄우기 전에
//     --branch 로 아직 만들지 않은 브랜치의 번호를 받아 두면, 브랜치가 생기기 전의 다른 예약이 그 예약을 지우고 같은 번호를 또 주기 때문이다.
//     유예가 지난 뒤에도 브랜치가 없으면 지운다. at 을 읽지 못하면 유예 없이 판정한다
//
// 출력(stdout):
//     RENAMED <옛 경로> <새 경로>           --rename 이 파일 이름을 바꿨다. RESERVED 줄 바로 뒤에 낸다. 경로는 저장소 루트 기준이다.
//                                           옛 번호를 이름에 가진 경로를 함께 옮겼으면 그 경로마다 한 줄씩 더 낸다
//     RENAME-NONE <사유>                    --rename 이 바꿀 파일을 정하지 못했거나 바꾸면 안 된다(옛 예약이나 파일이 없음, 다른 저장소나 브랜치, 기준 브랜치에 이미 있음, 새 이름이 이미 있음, 확장자가 다름, git mv 실패, 이름 바꾸기 실패). 아무것도 바꾸지 않았다. 종료 코드는 0 이다
//     PRUNED <module> <label> <branch>      정리로 지운 항목마다. 아래 끝 줄보다 앞에 낸다
//     RESERVED <module> <label> <path>      예약했다. path 는 저장소 루트 기준이다. 다시 준 예약이면 끝에 ` reused`,
//                                           번호가 무효가 되어 새로 정했으면 ` renewed` 를 붙인다. --again 은 그 둘 대신
//                                           다시 정한 옛 예약과 번호가 같으면 ` same`, 다르면 ` new <옛 번호>` 를 붙인다.
//                                           옛 예약이 없으면 붙이지 않는다
//     PRUNED-INVALID <건너뛴 수>            --prune 이 형식이 틀린 예약을 파일에서 뺐다. 수는 두 파일의 합이다. PRUNE-DONE 바로 앞에 낸다.
//                                           상주 루프는 예약 파일에 형식이 틀린 항목이 있으면 마이그레이션 PR 을 멈추므로,
//                                           코디네이터가 --prune 으로 풀 수 있게 지울 항목이 없어도 다시 쓴다
//     PRUNE-DONE <지운 수>                  --prune 이 끝났다. 수는 두 파일의 합이다. 파일마다 지운 것이나 형식이 틀린 예약이 있을 때만 그 파일에 쓴다
//     LOOKUP-FAIL <이유>                    base 나 열린 PR 을 읽지 못함(200 개 이상이라 잘렸을 수 있음 포함), 예약 파일을 읽지 못함,
//                                           예약 파일 쓰기 실패, 그 밖의 예기치 않은 오류(이유는 오류 메시지 한 줄)
//     RATE-LIMITED <ISO 시각>               GitHub API 한도 초과로 읽지 못했다. 그 시각 뒤에 다시 부른다. LOOKUP-FAIL 바로 앞에 내고 종료 코드는 1 이다
//                                           (lib/github/gh-rate-limit.ts 의 한도 초과 공유 표시)
//     LOCK-TIMEOUT <잠금 경로>              잠금을 잡지 못했다
//     LOCK-LOST <잠금 경로>                 쓰기 직전에 잠금이 내 것이 아니었다. 쓰지 않았다
//     형식이 틀려 건너뛴 예약이 있으면 stderr 에 `경고: 형식이 틀린 예약 <n> 개를 건너뛴다. 다음 쓰기에서 빠진다` 를 낸다.
//     ADR 예약 파일이면 `예약` 을 `ADR 예약` 으로 쓴다.
//
// 종료 코드: 0 예약함(reused, renewed 포함)이나 PRUNE-DONE, 1 LOOKUP-FAIL(그 밖의 예기치 않은 오류도 LOOKUP-FAIL 줄을 낸다),
//     2 사용법 오류(설정 파일 오류 포함), 4 LOCK-TIMEOUT 이나 LOCK-LOST
//
// 환경 변수:
//     RESERVE_LOCK_WAIT_MS  잠금을 기다리는 최대 시간(밀리초). 기본 10000. 0 이상의 정수가 아니면 기본값을 쓴다
//     RESERVE_GONE_GRACE_MS 브랜치가 없어도 예약을 남기는 예약 뒤 유예(밀리초, 위 「정리 판정」). 기본 86400000(24시간).
//                           0 이상의 정수가 아니면 기본값을 쓴다
//     GH                    gh 실행 파일(lib/github/gh.ts). 기본 gh
//     ORCH_DIR              orch 루트(lib/paths.ts). 기본은 주 checkout 의 .orch

import { guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { isObject } from "../core/json.ts"
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import { extname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { unquoteGit } from "../cleanup/steps/shared.ts"
import { expandArgs } from "../lib/args.ts"
import { renderHelp, usageLine } from "../lib/help/format.ts"
import { addNext, RESERVE, RESERVE_NEXT, RESERVE_PRUNE } from "../lib/help/queue.ts"
import { autoMergeConfig, compareVersion, migrationOf, watchedDirs } from "../lib/pr/auto-merge.ts"
import type { Migration } from "../lib/pr/auto-merge.ts"
import { ConfigError, loadConfig } from "../lib/config.ts"
import { acquireLock, ownsLock, releaseLock } from "../lib/coordinator/events.ts"
import { failureText, github } from "../lib/github/port.ts"
import { callerGitSshEnv, defaultBase, git, mainCheckout, repoArgProblem } from "../lib/git.ts"
import type { RunOptions } from "../lib/proc.ts"
import { rateLimitedAt, rateLimitedLine } from "../lib/github/gh-rate-limit.ts"
import { baseRefspec, retryRefLock } from "../lib/pr/merge-readiness.ts"
import { completePullFiles } from "../lib/pr/pr-files.ts"
import { adrDirs, adrOf, addedPaths, choose, lockFile, migrationName, ownReservation, prune, readReservations, ReserveRejected, writeReservations } from "../lib/pr/reservations.ts"
import type { Reservation } from "../lib/pr/migration-reservations.schema.ts"
import type { ReservationStore, ReserveKind } from "../lib/pr/reservations.ts"

// 사용법 오류에도 결과 줄의 뜻과 실패 처리가 보이게 도움말을 함께 낸다. 공통 지시서의 번호 예약 항목이 여기에 기댄다
const USAGE = `${renderHelp(RESERVE)}\n${usageLine(RESERVE_PRUNE)}`
const LOCK_WAIT_MS = 10_000
// 브랜치가 없어도 예약을 남기는 예약 뒤 유예(머리 주석의 「정리 판정」). worker 를 띄워 브랜치를 만들기까지 하루를 넘기지 않는다고 본다
const GONE_GRACE_MS = 86_400_000
const OPEN_FIELDS = "number,headRefName,baseRefName,files"
const OPEN_LIMIT = 200

class Usage extends Error {}

function decisionDigits(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) throw new Usage("--date 는 YYYY-MM-DD 다")
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new Usage(`--date 가 없는 날이다: ${value}`)
  }
  return `${match[1]}${match[2]}${match[3]}`
}

type Target = {
  module: string
  name: string
  kind: ReserveKind
  branch: string
  base: string
  again: boolean
  rename: boolean
  // --again 에 준 옛 번호(머리 주석의 --again)
  againLabel?: string
  // 날짜 꼴 ADR 의 결정한 날(YYYYMMDD). 없으면 예약한 날의 로컬 날짜
  decided?: string
  dir: string
  // base 에서 읽을 폴더와, 경로를 그 모듈의 번호로 바꾸는 판정. 마이그레이션은 모든 감시 폴더를 읽고, ADR 은 그 폴더 하나만 읽는다
  listed: string[]
  numberOf: (path: string) => Migration | null
  // migrations.out_of_order. ADR 은 늘 false 다
  outOfOrder: boolean
}

const STORES: readonly ReservationStore[] = ["migration", "adr"]

function storeOf(kind: ReserveKind): ReservationStore {
  return kind === "adr" ? "adr" : "migration"
}

type Presence = "present" | "absent" | null
// 정리 판정. merged 는 예약 뒤 머지, gone 은 브랜치가 원격과 로컬에 모두 없음이라 지운다. false 남김, null 판정 못 함
type Verdict = "merged" | "gone" | false | null

function oneLine(text: string): string {
  return text.trim().replace(/\s*\n\s*/g, " ")
}

function say(line: string): void {
  process.stdout.write(`${addNext(line, RESERVE_NEXT)}\n`)
}

function lookupFail(reason: string): number {
  const until = rateLimitedAt(reason)
  if (until !== undefined) say(rateLimitedLine(until))
  say(`LOOKUP-FAIL ${oneLine(reason)}`)
  return 1
}

function lockWaitMs(): number {
  const raw = process.env.RESERVE_LOCK_WAIT_MS ?? ""
  return /^\d+$/.test(raw) ? Number(raw) : LOCK_WAIT_MS
}

function goneGraceMs(): number {
  const raw = process.env.RESERVE_GONE_GRACE_MS ?? ""
  return /^\d+$/.test(raw) ? Number(raw) : GONE_GRACE_MS
}

// 잠금 밖의 판정을 잠금 안에서 다시 읽은 목록에 붙이는 열쇠. --again 으로 바뀐 항목은 at 이 달라 옛 판정이 붙지 않는다.
// 두 예약 파일의 module 은 서로 다른 이름 공간이라 파일 종류도 넣는다
function verdictKey(store: ReservationStore, r: Reservation): string {
  return JSON.stringify([store, r.branch, r.module, r.name, r.at])
}

function remoteBranch(repo: string, branch: string, env: RunOptions["env"]): Presence {
  const done = git(repo, ["ls-remote", "--heads", "origin", branch], { env })
  if (done.code !== 0) {
    if (done.stderr.trim()) process.stderr.write(`reserve-migration: ${branch} 원격 브랜치를 확인하지 못했다: ${oneLine(done.stderr)}\n`)
    return null
  }
  // ls-remote 의 패턴은 끝이 맞는 ref 도 낸다(x/<branch>). 그 브랜치 줄만 센다
  return done.stdout.split("\n").some((line) => line.endsWith(`\trefs/heads/${branch}`)) ? "present" : "absent"
}

function localBranch(repo: string, branch: string): Presence {
  const done = git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])
  if (done.code === 0) return "present"
  return done.code === 1 ? "absent" : null
}

// 예약마다의 정리 판정. merged 와 gone 은 지움(근거), false 남김, null 판정 못 함(남김). 같은 브랜치의 조회는 한 번만 한다
function pruneJudge(repo: string, env: RunOptions["env"]): (r: Reservation) => Verdict {
  const prs = new Map<string, Record<string, unknown>[] | null>()
  const branches = new Map<string, Presence>()
  const time = (value: unknown) => (typeof value === "string" ? Date.parse(value) : Number.NaN)
  const grace = goneGraceMs()
  return (r) => {
    if (!prs.has(r.branch)) {
      const got = github().pulls.list({ state: "all", head: r.branch, limit: 20, fields: "state,mergedAt,closedAt" }, { cwd: repo })
      prs.set(r.branch, got.ok && Array.isArray(got.value) ? got.value.filter(isObject) : null)
    }
    const rows = prs.get(r.branch) ?? null
    if (rows === null) return null
    if (rows.some((row) => row.state === "OPEN")) return false
    const at = Date.parse(r.at)
    if (rows.some((row) => time(row.mergedAt) > at)) return "merged"
    if (!branches.has(r.branch)) {
      const remote = remoteBranch(repo, r.branch, env)
      const local = localBranch(repo, r.branch)
      branches.set(r.branch, remote === "present" || local === "present" ? "present" : remote === "absent" && local === "absent" ? "absent" : null)
    }
    const state = branches.get(r.branch) ?? null
    if (state !== "absent") return state === null ? null : false
    // 아직 만들지 않은 브랜치의 예약일 수 있어 유예 안이면 남긴다(머리 주석의 「정리 판정」)
    return Date.now() - at < grace ? false : "gone"
  }
}

// base 최고와 열린 PR 의 그 모듈 마이그레이션이나 ADR. 하나라도 읽지 못하면 error 다
function lookupNumbers(
  repo: string,
  target: Target,
  env: RunOptions["env"],
): { ok: true; baseMax: Migration | null; baseFiles: Migration[]; open: { branch: string; migrations: Migration[] }[] } | { ok: false; error: string } {
  const { base, module, numberOf } = target
  // 열린 PR 을 base 보다 먼저 읽는다. 거꾸로면 그 사이 머지된 PR 의 번호가 양쪽에서 빠진다
  const listed = github().pulls.list({ state: "open", limit: OPEN_LIMIT, fields: OPEN_FIELDS }, { cwd: repo })
  if (!listed.ok) return { ok: false, error: failureText(listed.failure) }
  const got = { data: listed.value }
  if (!Array.isArray(got.data)) return { ok: false, error: "열린 PR 의 파일 목록이 목록이 아니다" }
  if (got.data.length >= OPEN_LIMIT) return { ok: false, error: `열린 PR 이 ${OPEN_LIMIT} 개 이상이라 목록이 잘렸을 수 있다` }
  const open: { branch: string; migrations: Migration[] }[] = []
  const slug = { current: null as { slug: string; host: string } | null }
  for (const row of got.data.filter(isObject)) {
    const read = completePullFiles(repo, row, slug, env)
    if (!read.ok) return read
    // 브랜치를 모르는 행은 다른 브랜치로 센다. 빼는 것보다 피하는 쪽이 겹치지 않는다
    open.push({
      branch: typeof row.headRefName === "string" ? row.headRefName : "",
      migrations: addedPaths(read.files)
        .map(numberOf)
        .filter((m): m is Migration => m !== null && m.module === module),
    })
  }
  // 이름만 적으면 이름이 같은 태그를 받고 origin/<기준> 은 그대로라 이미 나간 번호를 다시 준다. 다른 프로세스가 같은 ref 를 함께 받다가 난 잠금 충돌이면 다시 받는다
  const fetched = retryRefLock(() => git(repo, ["fetch", "--quiet", "origin", baseRefspec(base)], { env }))
  if (fetched.code !== 0) return { ok: false, error: `origin ${base} 를 받지 못했다(종료 코드 ${fetched.code}): ${fetched.stderr}` }
  let baseMax: Migration | null = null
  const baseFiles: Migration[] = []
  for (const dir of target.listed) {
    const listed = git(repo, ["ls-tree", "-r", "--name-only", `origin/${base}`, "--", dir])
    if (listed.code !== 0) return { ok: false, error: `origin/${base} 의 ${dir} 를 읽지 못했다(종료 코드 ${listed.code}): ${listed.stderr}` }
    for (const path of listed.stdout.split("\n").map(unquoteGit)) {
      const found = path ? numberOf(path) : null
      if (!found || found.module !== module) continue
      baseFiles.push(found)
      if (!baseMax || compareVersion(found.version, baseMax.version) > 0) baseMax = found
    }
  }
  return { ok: true, baseMax, baseFiles, open }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

// --rename. 이번 예약의 파일 이름이 되도록 이 브랜치가 만든 옛 예약 파일을 바꾼다. 예약 파일은 건드리지 않는다.
// 바꿀 파일은 --again 이 다시 정한 옛 예약의 경로 하나다. 옛 번호를 주면 그 예약, 설명이 달라도 그 브랜치와 모듈의 예약이 하나면 그 경로다.
// 예약이 여럿이면 파일을 고르지 않는다.
// 부른 디렉터리가 --repo 와 같은 저장소의 예약 브랜치 워크트리가 아니거나, 그 파일이 기준 브랜치에 이미 있으면 바꾸지 않는다(이미 나간 마이그레이션이다)
function renameForReservation(repo: string, target: Target, reservation: Reservation, previous: Reservation | null): string[] {
  if (!previous) return ["RENAME-NONE 이 브랜치의 옛 예약이 없어 바꿀 파일을 정하지 못했다"]
  const oldPath = previous.path
  const top = git(process.cwd(), ["rev-parse", "--show-toplevel"])
  if (top.code !== 0) return ["RENAME-NONE 부른 디렉터리가 git 작업 트리가 아니다"]
  const root = top.stdout.trim()
  const common = (dir: string) => git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout.trim()
  if (!common(root) || realpathSync(common(root)) !== realpathSync(common(repo))) return ["RENAME-NONE 부른 디렉터리가 --repo 와 다른 저장소다"]
  const current = git(root, ["branch", "--show-current"]).stdout.trim()
  if (current !== target.branch) return [`RENAME-NONE 부른 디렉터리의 브랜치(${current || "없음"})가 예약 브랜치(${target.branch})와 다르다`]
  if (oldPath === reservation.path) return ["RENAME-NONE 같은 번호를 다시 받아 바꿀 것이 없다"]
  if (git(root, ["cat-file", "-e", `origin/${target.base}:${oldPath}`]).code === 0) return [`RENAME-NONE ${oldPath} 는 origin/${target.base} 에 이미 있어 바꾸지 않는다`]
  const to = join(root, reservation.path)
  if (extname(oldPath) !== extname(reservation.path)) {
    return [`RENAME-NONE 옛 경로와 새 경로의 확장자가 달라 옮기지 않는다: ${oldPath} ${reservation.path}`]
  }
  const moved = moveFile(root, oldPath, reservation.path)
  if (!moved.ok) return [`RENAME-NONE ${moved.reason}`]
  const tracked = moved.tracked
  // 파일 안의 옛 이름을 새 이름으로 고친다. SQL 은 파일 안에 버전이 없다
  const base = (path: string) => path.slice(path.lastIndexOf("/") + 1)
  if (target.kind !== "sql") {
    const adr = target.kind === "adr"
    // 예약 name 은 이미 새 설명이다. Java 의 옛 클래스 조각은 옛 예약 이름에서 구한다.
    // 번호만 바뀌면 두 설명이 같고, 설명만 바뀌면 번호가 같아도 클래스 이름이 달라진다.
    const oldPart = adr ? previous.label : `${base(oldPath).split("__")[0]}__${previous.name}`
    const newPart = adr ? reservation.label : `${reservation.label}__${reservation.name}`
    if (oldPart !== newPart) {
      const pattern = new RegExp(`\\b${escapeRegExp(oldPart)}\\b`, "g")
      const body = readFileSync(to, "utf8")
      const fixed = body.replace(pattern, newPart)
      if (fixed !== body) writeFileSync(to, fixed, "utf8")
    }
  }
  // git mv 는 바꾸기 전 내용을 인덱스에 둔다. 본문을 고쳤으면 그 내용까지 올려야 커밋에 새 이름이 들어간다
  if (tracked) {
    const added = git(root, ["add", "--", reservation.path])
    if (added.code !== 0) {
      const reason = (added.stderr || added.stdout).trim().split("\n")[0] || "알 수 없는 오류"
      process.stderr.write(`경고: 이름 바꾸기는 인덱스에 있는데 본문 수정은 올리지 못했다: ${reason}\n`)
    }
  }
  const lines = [`RENAMED ${oldPath} ${reservation.path}`, ...renameSqlConf(root, target, oldPath, reservation.path)]
  return [...lines, ...moveRelatedPaths(root, target, previous.label, reservation.label, reservation.path)]
}

// 추적 파일이면 git mv, 아니면 이름만 바꾼다. 실패 사유를 돌려주고 예외는 던지지 않는다.
// 예약은 이미 파일에 저장됐으므로 이름 바꾸기 실패가 LOOKUP-FAIL 이 되면 출력과 종료 코드가 어긋난다.
function moveFile(root: string, fromRel: string, toRel: string): { ok: true; tracked: boolean } | { ok: false; reason: string } {
  const from = join(root, fromRel)
  if (!existsSync(from)) return { ok: false, reason: `옛 파일이 없다: ${fromRel}` }
  if (existsSync(join(root, toRel))) return { ok: false, reason: `새 이름의 파일이 이미 있다: ${toRel}` }
  const tracked = git(root, ["ls-files", "--error-unmatch", "--", fromRel]).code === 0
  if (tracked) {
    const moved = git(root, ["mv", "--", fromRel, toRel])
    if (moved.code !== 0) {
      const reason = (moved.stderr || moved.stdout).trim().split("\n")[0] || "알 수 없는 오류"
      return { ok: false, reason: `git mv 가 실패했다: ${reason}` }
    }
    return { ok: true, tracked }
  }
  try {
    renameSync(from, join(root, toRel))
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : ""
    return { ok: false, reason: `이름을 바꾸지 못했다: ${code || "알 수 없는 오류"}` }
  }
  return { ok: true, tracked: false }
}

// 옮긴 SQL 의 짝인 `<파일>.conf` 만 함께 옮긴다. 다른 예약의 `V<번호>__….sql.conf` 는 여기서 고르지 않는다.
// 짧은 번호는 moveRelatedPaths 가 바로 끝나므로 이 함수가 짝을 옮겨야 한다.
function renameSqlConf(root: string, target: Target, oldPath: string, newPath: string): string[] {
  if (target.kind !== "sql") return []
  const fromRel = `${oldPath}.conf`
  if (!existsSync(join(root, fromRel))) return []
  const toRel = `${newPath}.conf`
  const moved = moveFile(root, fromRel, toRel)
  if (!moved.ok) {
    process.stderr.write(`경고: ${fromRel} 를 옮기지 않는다. ${moved.reason}\n`)
    return []
  }
  return [`RENAMED ${fromRel} ${toRel}`]
}

// 옛 번호를 다른 경로와 문자열에서 찾을 만큼 긴 번호만 본다. V13 같은 짧은 번호는 상관없는 경로와 겹친다
const RELATED_MIN_DIGITS = 8
// 남은 참조 경고는 이 줄 수까지만 보인다
const RELATED_REF_MAX = 20
// Flyway 마이그레이션 파일 이름 꼴. 함께 옮기는 대상에서 뺀다
const MIGRATION_NAME = /^V\d[\d._]*__/

// --rename 이 번호를 바꾼 SQL 과 Java 마이그레이션에서, 옛 번호를 이름에 가진 추적 경로(리소스 폴더나 파일)를 새 번호로 함께 git mv 한다.
// 번호가 경로 조각 안에 숫자로 끊겨 있을 때만 같은 번호로 본다(앞뒤가 숫자가 아님). 가장 위의 조각을 통째로 옮긴다.
// 기준 브랜치에 이미 있거나 새 이름이 이미 있는 경로는 옮기지 않고 경고한다.
// 옮긴 뒤 추적 파일 안에 남은 옛 번호는 자동으로 고치지 않고 경로와 줄을 경고로 보인다(예: Java 의 SUFFIX 상수)
function moveRelatedPaths(root: string, target: Target, oldLabel: string, newLabel: string, movedPath: string): string[] {
  if (target.kind === "adr") return []
  const oldVersion = oldLabel.replace(/^V/, "")
  const newVersion = newLabel.replace(/^V/, "")
  if (oldVersion === newVersion || !new RegExp(`^\\d{${RELATED_MIN_DIGITS},}$`).test(oldVersion)) return []
  const token = () => new RegExp(`(?<!\\d)${oldVersion}(?!\\d)`, "g")
  const warn = (text: string) => process.stderr.write(`경고: ${text}\n`)
  const listed = git(root, ["ls-files", "-z"])
  if (listed.code !== 0) {
    warn(`옛 번호 ${oldVersion} 를 이름에 가진 경로를 찾지 못했다(git ls-files 실패)`)
    return []
  }
  const moves = new Map<string, string>()
  for (const file of listed.stdout.split("\0")) {
    if (!file || file === movedPath) continue
    const parts = file.split("/")
    const at = parts.findIndex((part) => token().test(part))
    // 다른 모듈의 마이그레이션(`V<번호>__…`)은 그 모듈의 예약이 가진 파일이라 옮기지 않는다. 옮기면 그 예약과 충돌 검사가 어긋난다
    if (at < 0 || MIGRATION_NAME.test(parts[at])) continue
    const from = parts.slice(0, at + 1).join("/")
    if (!moves.has(from)) moves.set(from, [...parts.slice(0, at), parts[at].replace(token(), newVersion)].join("/"))
  }
  const out: string[] = []
  for (const [from, to] of moves) {
    if (git(root, ["cat-file", "-e", `origin/${target.base}:${from}`]).code === 0) {
      warn(`${from} 는 origin/${target.base} 에 이미 있어 옮기지 않는다`)
      continue
    }
    if (existsSync(join(root, to))) {
      warn(`${from} 를 옮기지 않는다. 새 이름이 이미 있다: ${to}`)
      continue
    }
    const moved = git(root, ["mv", "--", from, to])
    if (moved.code !== 0) {
      warn(`${from} 의 git mv 가 실패했다: ${(moved.stderr || moved.stdout).trim().split("\n")[0] || "알 수 없는 오류"}`)
      continue
    }
    out.push(`RENAMED ${from} ${to}`)
  }
  // 파일 안 문자열은 뜻을 모르고 바꾸면 다른 번호를 깨뜨릴 수 있어 위치만 알린다. git grep 은 찾은 것이 없으면 1 이다
  const found = git(root, ["grep", "-n", "-I", "-F", "-e", oldVersion])
  const refs = found.code === 0 ? found.stdout.split("\n").filter((line) => token().test(line.replace(/^[^:]*:\d+:/, ""))) : []
  if (refs.length > 0) {
    warn(`옛 번호 ${oldVersion} 가 파일 안에 남았다. 새 번호 ${newVersion} 로 고칠지 확인한다`)
    for (const line of refs.slice(0, RELATED_REF_MAX)) process.stderr.write(`  ${line.replace(/^([^:]*:\d+):.*$/, "$1")}\n`)
    if (refs.length > RELATED_REF_MAX) process.stderr.write(`  외 ${refs.length - RELATED_REF_MAX}줄\n`)
  }
  return out
}

// `--again <옛 번호>` 와 `--again=<옛 번호>` 의 번호를 떼어 낸다. --again 은 값 없이도 쓰므로 parseArgs 의 boolean 으로 남긴다.
// 바로 뒤 낱말이 `-` 로 시작하지 않으면 번호다. 고유 접두 펼치기(expandArgs) 뒤에 부른다
function takeAgainLabel(args: string[]): { args: string[]; label?: string } {
  const out: string[] = []
  let label: string | undefined
  for (let i = 0; i < args.length; i++) {
    const token = args[i]
    if (token === "--") {
      out.push(...args.slice(i))
      break
    }
    if (token.startsWith("--again=")) {
      label = token.slice("--again=".length)
      out.push("--again")
      continue
    }
    out.push(token)
    if (token === "--again" && i + 1 < args.length && !args[i + 1].startsWith("-")) label = args[++i]
  }
  return { args: out, label }
}

function parse(argv: string[]): { repo: string; prune: boolean; values: Record<string, string | boolean | undefined>; againLabel?: string } {
  const options = {
    ...MAIN_GUARD_OPTIONS,
    repo: { type: "string" },
    module: { type: "string" },
    name: { type: "string" },
    kind: { type: "string" },
    dir: { type: "string" },
    branch: { type: "string" },
    base: { type: "string" },
    date: { type: "string" },
    again: { type: "boolean", default: false },
    rename: { type: "boolean", default: false },
    prune: { type: "boolean", default: false },
    help: { type: "boolean", short: "h" },
  } as const
  let values
  let againLabel: string | undefined
  try {
    const taken = takeAgainLabel(expandArgs(argv, options, ["name", "branch", "base", "module", "kind", "dir", "date"]))
    againLabel = taken.label
    values = parseArgs({ args: taken.args, options }).values
  } catch (e) {
    throw new Usage((e as Error).message)
  }
  if (againLabel !== undefined && !againLabel.trim()) throw new Usage("--again 의 옛 번호가 비었다")
  if (values.help) return { repo: "", prune: false, values }
  if (!values.repo) throw new Usage("--repo 가 필요하다")
  const repoProblem = repoArgProblem(values.repo)
  if (repoProblem) throw new Usage(repoProblem)
  if (values.prune) {
    const extra = (["module", "name", "kind", "dir", "branch", "base", "date"] as const).filter((key) => values[key] !== undefined)
    if (extra.length > 0 || values.again || values.rename) throw new Usage("--prune 은 --repo 와만 준다")
  } else {
    if (!values.module) throw new Usage("--module 이 필요하다")
    if (!values.name) throw new Usage("--name 이 필요하다")
    if (values.rename && !values.again) throw new Usage("--rename 은 --again 과 함께 준다")
    if (values.kind !== undefined && values.kind !== "sql" && values.kind !== "java" && values.kind !== "adr") {
      throw new Usage(`--kind 는 sql, java, adr 중 하나다: ${values.kind}`)
    }
    if (values.dir !== undefined && values.kind !== "java") throw new Usage("--dir 는 --kind java 와만 준다")
    if (values.date !== undefined && values.kind !== "adr") throw new Usage("--date 는 --kind adr 과만 준다")
    if (typeof values.date === "string") decisionDigits(values.date)
  }
  return { repo: values.repo, prune: values.prune, values, againLabel }
}

function modulePaths(dirs: Record<string, string | string[]>): string {
  return Object.keys(dirs)
    .sort()
    .flatMap((name) => {
      const configured = dirs[name]
      const paths = typeof configured === "string" ? [configured] : configured
      return paths.map((dir) => `${name}=${dir}`)
    })
    .join(", ")
}

function sqlDir(dirs: Record<string, string>, module: string): string {
  if (Object.hasOwn(dirs, module)) return dirs[module]
  const known = modulePaths(dirs)
  throw new Usage(`설정의 migrations.dirs 에 모듈 ${module} 이 없다. ${known ? `있는 모듈: ${known}` : "migrations.dirs 가 비었다"}`)
}

// Java 마이그레이션 폴더. 그 모듈의 migrations.watch 가 하나면 그것, 여럿이면 --dir 로 고른 것이다
function javaDir(watch: Record<string, string[]>, module: string, picked: string | undefined): string {
  const found = Object.hasOwn(watch, module) ? watch[module] : []
  if (found.length === 0) {
    const known = modulePaths(watch)
    throw new Usage(`--kind java 는 migrations.watch 의 폴더에 만든다. 모듈 ${module} 이 없다. ${known ? `있는 모듈: ${known}` : "migrations.watch 가 비었다"}`)
  }
  if (picked === undefined) {
    if (found.length === 1) return found[0]
    throw new Usage(`모듈 ${module} 의 migrations.watch 폴더가 여럿이라 --dir 로 고른다: ${found.join(", ")}`)
  }
  const dir = picked.replace(/\/+$/, "")
  if (found.includes(dir)) return dir
  throw new Usage(`--dir ${picked} 는 모듈 ${module} 의 migrations.watch 에 없다. 있는 폴더: ${found.join(", ")}`)
}

function adrDir(dirs: Record<string, string>, module: string): string {
  if (Object.hasOwn(dirs, module)) return dirs[module]
  const known = modulePaths(dirs)
  throw new Usage(`--kind adr 는 adr.dirs 의 폴더에 만든다. 모듈 ${module} 이 없다. ${known ? `있는 모듈: ${known}` : "adr.dirs 가 비었다"}`)
}

// 예약 종류마다 예약을 만들 폴더, base 에서 읽을 폴더, 경로를 번호로 바꾸는 판정. 설정 오류는 ConfigError, 모듈과 폴더 오류는 Usage 다
function targetDirs(repo: string, kind: ReserveKind, module: string, picked: string | undefined): Pick<Target, "dir" | "listed" | "numberOf" | "outOfOrder"> {
  const config = loadConfig(repo)
  if (kind === "adr") {
    const dir = adrDir(adrDirs(config), module)
    const only = { [module]: dir }
    return { dir, listed: [dir], numberOf: (path) => adrOf(path, only), outOfOrder: false }
  }
  const { dirs, watch, outOfOrder } = autoMergeConfig(config)
  const watched = watchedDirs(dirs, watch)
  const dir = kind === "java" ? javaDir(watch, module, picked) : sqlDir(dirs, module)
  return { dir, listed: [...new Set(Object.values(watched).flat())], numberOf: (path) => migrationOf(path, watched), outOfOrder }
}

async function lookup(argv: string[]): Promise<number> {
  let parsed
  try {
    parsed = parse(argv)
  } catch (e) {
    if (!(e instanceof Usage)) throw e
    process.stderr.write(`${USAGE}\nreserve-migration: ${e.message}\n`)
    return 2
  }
  if (parsed.values.help) {
    say(renderHelp(parsed.values.prune ? RESERVE_PRUNE : RESERVE))
    return 0
  }
  const repo = mainCheckout(resolve(parsed.repo))
  const mainGuard = guardWrite(repo, "queue reserve", parsed.values["not-main"])
  if (mainGuard.code !== 0) return mainGuard.code

  let target: Target | null = null
  if (!parsed.prune) {
    const values = parsed.values
    try {
      const module = values.module as string
      const kind: ReserveKind = values.kind === "java" || values.kind === "adr" ? values.kind : "sql"
      const dirs = targetDirs(repo, kind, module, values.dir as string | undefined)
      const name = values.name as string
      try {
        migrationName(name, kind)
      } catch (e) {
        throw new Usage((e as Error).message)
      }
      const branch = (values.branch as string | undefined) ?? git(process.cwd(), ["branch", "--show-current"]).stdout.trim()
      if (!branch) throw new Usage("--branch 가 없고 작업 디렉터리의 현재 브랜치도 읽지 못했다")
      // origin 에서 받으므로 `origin/develop` 처럼 원격 접두를 붙여 줘도 브랜치 이름만 쓴다. 붙인 채로 fetch 하면 실패한다
      const base = ((values.base as string | undefined) || defaultBase(repo) || "main").replace(/^origin\//, "")
      const decided = typeof values.date === "string" ? decisionDigits(values.date) : undefined
      target = { module, name, kind, branch, base, again: values.again === true, rename: values.rename === true, againLabel: parsed.againLabel, decided, ...dirs }
    } catch (e) {
      if (e instanceof ConfigError) {
        process.stderr.write(`reserve-migration: ${e.message}\n`)
        return 2
      }
      if (!(e instanceof Usage)) throw e
      process.stderr.write(`${USAGE}\nreserve-migration: ${e.message}\n`)
      return 2
    }
  }

  // 1. 잠금 밖의 조회. 예약하면 그 종류의 파일만, --prune 이면 두 파일을 본다(머리 주석의 「예약 파일」)
  const stores = target ? [storeOf(target.kind)] : STORES
  const env = callerGitSshEnv(repo, process.cwd())
  const judge = pruneJudge(repo, env)
  const verdicts = new Map<string, Verdict>()
  for (const store of stores) {
    let first
    try {
      first = readReservations(repo, store)
    } catch (e) {
      return lookupFail(`예약 파일을 읽지 못했다: ${(e as Error).message}`)
    }
    for (const r of first.list) verdicts.set(verdictKey(store, r), judge(r))
  }
  const lookup = target ? lookupNumbers(repo, target, env) : null
  if (lookup && !lookup.ok) return lookupFail(lookup.error)

  // 2. 잠금
  const lock = lockFile(repo)
  if (!(await acquireLock(lock, Date.now() + lockWaitMs()))) {
    say(`LOCK-TIMEOUT ${lock}`)
    return 4
  }
  try {
    // 3. 잠금 안에서는 파일만 다룬다. 파일마다 읽고 정리하고 정한 뒤, 쓸 것을 모아 4 에서 한 번에 쓴다
    const writes: { store: ReservationStore; list: Reservation[] }[] = []
    const removedAll: Reservation[] = []
    let invalid = 0
    let chosen: ReturnType<typeof choose> | null = null
    let previous: Reservation | null = null
    for (const store of stores) {
      let current
      try {
        current = readReservations(repo, store)
      } catch (e) {
        return lookupFail(`예약 파일을 읽지 못했다: ${(e as Error).message}`)
      }
      if (current.skipped > 0) {
        process.stderr.write(`경고: 형식이 틀린 ${store === "adr" ? "ADR " : ""}예약 ${current.skipped} 개를 건너뛴다. 다음 쓰기에서 빠진다\n`)
      }
      // 브랜치 없음으로 지울 항목은 로컬 브랜치를 한 번 더 본다. 그 사이 다시 생긴 브랜치가 받은 예약과 확인하지 못한 예약은 지우지 않는다(머리 주석의 「순서」 3)
      const { kept, removed } = prune(current.list, (r) => {
        const verdict = verdicts.get(verdictKey(store, r)) ?? null
        if (verdict === "merged") return true
        if (verdict === "gone") return localBranch(repo, r.branch) === "absent"
        return verdict
      })
      removedAll.push(...removed)
      let picked: ReturnType<typeof choose> | null = null
      if (target && lookup?.ok) {
        // --rename 이 바꿀 파일. 여럿인지는 정리하고 남은 예약으로 본다(ownReservation).
        // 끝난 예약이 파일에 남아 있으면 정리 전 목록으로 세면, 살아 있는 예약이 하나여도 거절된다.
        // 정리로 빠지는 예약이 하나뿐이면 그 파일은 지금처럼 이름 바꾸기 대상으로 둔다.
        // 요청과 다른 종류만 남았고 정리 전에 예약이 둘 이상이면, 그 예약을 이번 요청으로 바꾸지 않는다.
        const own = migrationName(target.name, target.kind)
        try {
          const decision = againDecision(current.list, kept, target, own)
          previous = decision.previous
          picked = choose({
            module: target.module,
            name: target.name,
            branch: target.branch,
            again: decision.again,
            againLabel: decision.again ? target.againLabel : undefined,
            dir: target.dir,
            kind: target.kind,
            decided: target.decided,
            at: new Date().toISOString(),
            baseMax: lookup.baseMax,
            baseFiles: lookup.baseFiles,
            outOfOrder: target.outOfOrder,
            open: lookup.open,
            reservations: decision.reservations,
          })
          // 고르는 동안 이름을 바꾼 사본은 저장하지 않는다. 원래 예약을 목록에 되돌린다.
          if (decision.pairs.length > 0) {
            const survivors = new Map(decision.pairs.map((pair) => [pair.hidden, pair.survivor]))
            picked = { ...picked, list: picked.list.map((reservation) => survivors.get(reservation) ?? reservation) }
          }
        } catch (e) {
          if (e instanceof ReserveRejected) {
            process.stderr.write(`${USAGE}\nreserve-migration: ${e.message}\n`)
            return 2
          }
          throw e
        }
        chosen = picked
      }
      // --prune 은 형식이 틀린 예약만 있어도 다시 써서 뺀다(머리 주석의 PRUNED-INVALID)
      const dropInvalid = picked === null && current.skipped > 0
      if (dropInvalid) invalid += current.skipped
      if (removed.length > 0 || dropInvalid || (picked !== null && !picked.reused)) writes.push({ store, list: picked ? picked.list : kept })
    }
    if (writes.length > 0) {
      // 4. 쓰기 직전에 잠금을 다시 본다
      if (!ownsLock(lock)) {
        say(`LOCK-LOST ${lock}`)
        return 4
      }
      for (const { store, list } of writes) {
        try {
          writeReservations(repo, list, store)
        } catch (e) {
          return lookupFail(`예약 파일에 쓰지 못했다: ${(e as Error).message}`)
        }
      }
    }
    for (const r of removedAll) say(`PRUNED ${r.module} ${r.label} ${r.branch}`)
    if (!chosen) {
      if (invalid > 0) say(`PRUNED-INVALID ${invalid}`)
      say(`PRUNE-DONE ${removedAll.length}`)
      return 0
    }
    const { reservation } = chosen
    const suffix = chosen.reused ? " reused" : chosen.renewed ? " renewed" : target?.again ? againSuffix(previous, reservation) : ""
    say(`RESERVED ${reservation.module} ${reservation.label} ${reservation.path}${suffix}`)
    if (target?.rename) for (const line of renameForReservation(repo, target, reservation, previous)) say(line)
    return 0
  } finally {
    // 5. 예외가 나도 내 잠금은 푼다
    releaseLock(lock)
  }
}

function reservationKind(path: string): ReserveKind {
  if (path.endsWith(".md")) return "adr"
  if (path.endsWith(".java")) return "java"
  return "sql"
}

function branchSlot(list: Reservation[], target: Target): Reservation[] {
  return list.filter((reservation) => reservation.branch === target.branch && reservation.module === target.module)
}

// --again 이 다시 정한 옛 예약. 여럿인지는 정리하고 남은 목록이 정한다.
// 끝난 예약이 파일에 남아 있어도 살아 있는 예약이 하나면 그 파일을 바꾼다.
// 정리로 빠지는 예약이 이 브랜치와 모듈에 하나뿐이면, 그 파일은 정리 전 목록에서 찾던 것과 같다.
// 요청과 다른 종류만 남았고 정리 전에 예약이 둘 이상이면 그 예약을 이번 요청의 대상으로 삼지 않는다.
// 대상으로 삼으면 그 예약이 저장 목록에서 빠지고, 그 번호를 새 종류가 다시 받는다.
// ownReservation 은 종류를 보지 않고 이름이 같으면 그 예약을 고른다. again 을 꺼도 같다.
// 이름이 같은 다른 종류는 고르는 동안 이름을 다르게 둔다. 설명 없는 호출이 그 예약을 대상으로 삼지 않게 하려는 것이다.
// --again 에 값이 있고 이번 종류가 그 이름으로 없으면 가리지 않는다. 그 값으로 다른 종류를 고른다.
// 저장 목록에는 원래 이름을 되돌린다. 이번 종류가 함께 있으면 그 예약만 다시 정한다.
function againDecision(
  current: Reservation[],
  kept: Reservation[],
  target: Target,
  name: string,
): { previous: Reservation | null; again: boolean; reservations: Reservation[]; pairs: { hidden: Reservation; survivor: Reservation }[] } {
  const keptSlot = branchSlot(kept, target)
  const currentSlot = branchSlot(current, target)
  const sameKept = keptSlot.filter((reservation) => reservationKind(reservation.path) === target.kind)
  const otherSurvivor = target.again && target.againLabel === undefined && sameKept.length === 0 && keptSlot.length === 1 && currentSlot.length > 1 && reservationKind(keptSlot[0].path) !== target.kind
  const cloaked = cloakSameName(kept, target, name, otherSurvivor)
  if (!otherSurvivor) return { previous: renameSource(current, kept, target, name), again: target.again, ...cloaked }
  const dropped = currentSlot.filter((reservation) => reservationKind(reservation.path) === target.kind && !kept.includes(reservation))
  return { previous: dropped.length === 1 ? dropped[0] : null, again: false, ...cloaked }
}

// 설명 없는 호출은 이름이 같은 다른 종류를 가린다. 이름 비교가 그 예약을 집지 않게 하려는 것이다.
// --again 에 값이 있고 이번 종류가 그 이름으로 없으면 가리지 않는다. 그 값으로 다른 종류를 고른다.
function cloakSameName(kept: Reservation[], target: Target, name: string, force: boolean): { reservations: Reservation[]; pairs: { hidden: Reservation; survivor: Reservation }[] } {
  const companion = branchSlot(kept, target).some((reservation) => reservationKind(reservation.path) === target.kind && reservation.name === name)
  if (!force && !companion && target.again && target.againLabel !== undefined) return { reservations: kept, pairs: [] }
  const pairs: { hidden: Reservation; survivor: Reservation }[] = []
  const reservations = kept.map((reservation) => {
    if (reservation.branch !== target.branch || reservation.module !== target.module) return reservation
    if (reservationKind(reservation.path) === target.kind || reservation.name !== name) return reservation
    const hidden = { ...reservation, name: `${reservation.name}\u0000` }
    pairs.push({ hidden, survivor: reservation })
    return hidden
  })
  return { reservations, pairs }
}

function renameSource(current: Reservation[], kept: Reservation[], target: Target, name: string): Reservation | null {
  const alive = ownReservation(kept, target.branch, target.module, name, target.again, target.againLabel)
  if (alive && reservationKind(alive.path) !== target.kind) {
    const same = branchSlot(kept, target).filter((reservation) => reservationKind(reservation.path) === target.kind && reservation.name === name)
    if (same.length === 1) return same[0]
  }
  if (alive || !target.again) return alive
  const slot = branchSlot(current, target)
  const dropped = slot.filter((reservation) => !kept.includes(reservation))
  return slot.length === 1 && dropped.length === 1 ? dropped[0] : null
}

// --again 이 다시 정한 옛 예약과 번호가 같으면 same, 다르면 new <옛 번호>. 옛 예약을 정하지 못했으면 붙이지 않는다(머리 주석의 출력)
function againSuffix(previous: Reservation | null, reservation: Reservation): string {
  if (!previous) return ""
  return previous.label === reservation.label ? " same" : ` new ${previous.label}`
}

// 예상하지 못한 예외는 LOOKUP-FAIL 한 줄과 종료 코드 1 이다. 테스트는 같은 프로세스 실행기(tests/fixtures/github-memory-main.ts)로 부른다
export async function main(argv: string[]): Promise<number> {
  try {
    return await lookup(argv)
  } catch (e) {
    say(`LOOKUP-FAIL ${oneLine(e instanceof Error ? e.message : String(e))}`)
    return 1
  }
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  })
}
