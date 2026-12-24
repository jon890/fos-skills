// 저장소의 .orch/hooks/<이벤트>.ts 로 복사해 채운다. 파일 이름이 이벤트 이름과 같아야 불린다(다르면 orch doctor 가 UNKNOWN-HOOK 을 낸다).
// 함께 쓰는 모듈은 hooks/lib/ 에 둔다. 다 쓰면 이 안내를 지운다.
//
// 이벤트 고르기
//   막을 수 있다: 10 으로 끝나면 그 동작을 하지 않는다. 이유는 stdout 의 마지막 줄에 적는다. 다른 코드로 실패해도 멈춘다
//     before-launch   worker 를 시작하기 전
//     before-merge    PR 마다 머지 직전. 11 로 끝나면 머지 큐가 base 를 합치고 CI 를 다시 기다린 뒤 다시 부른다
//     verify-merged   같은 파일을 고친 PR 을 base 와 합친 사본에서. 시점은 queue.verify_merged_when 이 정한다. 작업 폴더가 사본이다
//     before-cleanup  워크트리를 지우기 직전
//     worker-stalled  worker 가 멈췄을 때. 있으면 기본 재시도 대신 돈다. 0 은 처리함, 10 은 코디네이터에게 넘김이다.
//                     지시는 worker send 로 보내고 횟수는 입력의 since 마다 센다
//   막지 못한다: 실패해도 orch 의 기본 동작은 이어진다
//     after-queue     머지 큐가 끝난 뒤 한 번. 배포를 여기서 한다
//     after-merge     PR 하나가 머지된 뒤
//     after-deploy    배포와 마지막 PR 을 확인한 뒤. 업무 완료를 여기서 한다
//     worker-launched, worker-question, worker-done, worker-lost
//     decision-pending  있으면 기본 알림을 대신한다. 사용자에게 묻기만 하고 답을 정하지 않는다. 전달했을 때만 0 으로 끝낸다
//     ci-passed, ci-failed, pr-conflict, after-cleanup, tick, session-resume
//     ci-missing      아직 불리지 않는다
//   입력 필드와 환경 변수는 skills/orch/scripts/lib/coordinator/events.ts 머리 주석에 있다.
//
// 쓸 때 지킬 것
//   타입은 지우면 되는 문법만 쓴다(enum 이나 namespace 는 안 된다).
//   orca 와 gh 는 환경 변수 ORCA, GH 의 경로로, orch 는 `node "$ORCH_BIN" <묶음> <동작>` 으로 부른다.
//   머지, base 합치기, gh pr ready, orca terminal send 는 126 으로 막힌다. worker 에게는 worker send 로 보낸다.
//   오래 걸리면 `orch config set hooks.timeouts.<이벤트> <초> --json` 으로 시간 제한을 늘린다.
//
//   verify-merged 의 명령은 돌릴 테스트 파일이 실제로 있는지 확인한다.
//   before-merge 에서 DB 백업 스크립트를 돌리면, 그 스크립트는 실패를 0 이 아닌 코드로 알리고 비밀번호를 명령줄과 출력에 남기지 않는다.
//   커밋의 Actions 실행은 `gh run list --commit` 대신 `gh api "repos/OWNER/REPO/actions/runs?head_sha=SHA"` 로 찾는다.
//
// 결과 읽기
//   출력은 `[hook <이벤트>]` 를 붙여 명령의 출력에 섞이고, 지난 실행은 `orch paths state/hooks.jsonl` 이 내는 파일에 남는다. 통과하면 HOOK- 줄이 없다.
//   HOOK-REJECT: 이유를 고치고 같은 명령을 다시 부른다
//   HOOK-UPDATE before-merge: 할 일이 없다. PR 마다 3번을 넘으면 STOP 이 나오니, base 가 왜 계속 움직이는지 본 뒤 큐를 직접 건다
//   HOOK-FAIL <이벤트> <코드>: 바로 위 `[hook <이벤트>]` 줄에서 예외를 찾아 이 파일을 고친다
//   HOOK-FAIL <이벤트> timeout: 일을 줄이거나 시간 제한을 늘린다
//   HOOK-FAIL <이벤트> lock: 앞 실행이 끝난 뒤 다시 부른다
//
// 아래는 verify-merged 의 예다. 검증 명령만 두고, 사본 만들기와 머지는 머지 큐에 맡긴다.
// 배포(after-queue)면 앞에 `if (input.code_prs.length === 0) process.exit(0)` 를 두어 문서만 머지했을 때 건너뛰고(문서 PR 은 queue.docs_glob 으로 가린다. 없으면 모두 코드 PR 이다),
// 실패하면 10 대신 배포 명령의 종료 코드로 끝낸다. 머지는 이미 끝났으므로 배포 명령만 직접 다시 돌린다.
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"

const input = JSON.parse(readFileSync(0, "utf8"))
const done = spawnSync("./gradlew", ["test"], { stdio: "inherit" })
if (done.status !== 0) {
  console.log(`#${input.pr.number} 를 base 와 합친 사본에서 테스트가 실패했다`)
  process.exit(10)
}
