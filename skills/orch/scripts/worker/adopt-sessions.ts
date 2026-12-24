// 이전 코디네이터의 살아 있는 dispatch 에 묶이지 않은 터미널을 발견해 이어 붙인다.
// 사용법: adopt-sessions.ts [--repo DIR] [--json] [--apply TERMINAL --run RUN [--spec FILE]]
// 기본은 읽기만 한다. 사람의 셸도 목록에는 보이지만 apply 는 확인된 에이전트의 빈 입력 대기/오류/중단 화면에만 허용한다.
// 읽기 전용 실행은 다시 띄울 worker 도 낸다. 명령은 안내만 하고 부르지 않는다.
//   LIMITED <터미널>  살아 있는 dispatch 인데 화면이 사용 한도 안내에서 멈췄다
//   RESTART          Task 가 ready 인데 마지막 dispatch 가 failed 이고 그 터미널이 열려 있지 않다(재부팅)
//   줄 아래 들여 쓴 줄의 명령을 부른다. RESTART 는 같은 워크트리에서 앞 세션을 이어 가는 `orch worker resume --dispatch <id>` 이고,
//   resume 이 거절하는 구조화 worker 와 claude, codex 밖의 에이전트면 그 까닭과 먼저 할 일 한 줄(--json 은 note 칸) 뒤에 새 worker 를 띄우는 `orch worker launch --task <Task>` 다.
//   LIMITED 는 다음 제공자로 다시 띄우는 `orch worker relaunch --dispatch <id>` 다. 사용자가 이미 계정을 바꿨으면 LIMITED 에도 resume 을 쓸 수 있다(claude, codex 만).
//   --json 은 limited, restartable 목록으로 낸다
// apply 는 모든 Run 과 현재 화면을 다시 읽고 worker-start --terminal --worktree 로 새 Task/dispatch 를 만든다.
// --spec 은 그 브랜치의 지시서 후보여야 한다. 후보가 하나면 자동 선택하고, 없거나 여럿이면 명시하도록 거부한다.
// CLI 에 재연결 기능이 없으면 임시 폴더에 이어받기 뼈대를 쓰고 수동 교체 방법만 안내한다. 닫거나 입력하지 않는다.
// worker-start 실패 뒤에는 재시도하지 않는다. receipt 의 실패 단계와 잔여 자원을 확인해야 하기 때문이다.
// 짧은 출력(진입점의 orch worker adopt, lib/output.ts): SESSION 은 `SESSION <터미널> <화면 상태> <브랜치> specs=<지시서 후보를 쉼표로 또는 ->` 한 줄(JSON 은 --full),
// ADOPTED 는 `ADOPTED <터미널> <지시서>`, ADOPT-MANUAL 은 첫 줄만이다. LIMITED, RESTART 와 그 들여 쓴 명령 줄은 그대로다.
// 종료 코드: 0 목록/연결 성공, 1 조회/연결 실패, 2 사용법 오류, 3 안전하게 연결할 수 없거나 수동 이어받기가 필요함.
import { guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { mainCheckout } from "../lib/git.ts"
import { orca, orcaJson } from "../lib/orca.ts"
import { emit, short } from "../lib/output.ts"
import { discoverAll, discoverSessions, handover, isStructured, matchingSpecs, type Stuck } from "../lib/worker/sessions.ts"
import { objectOr } from "../core/json.ts"
import { orchWord } from "../lib/commands.ts"
import { readLaunch } from "../lib/launch/launched.ts"
import { pathOf } from "../lib/paths.ts"
import { shQuote } from "../lib/py.ts"
import { renderHelp, usageError } from "../lib/help/format.ts"
import { ADOPT } from "../lib/help/worker.ts"

// resume 이 거절하는 worker(resume-worker.ts 의 judge)면 실제로 되는 명령으로 바꾼다. worker 를 읽지 못하면 그대로 둔다. resume 이 이유와 다음 명령을 낸다
function restartGuide(stuck: Stuck, repo: string): Stuck & { note?: string } {
  const shown = orcaJson<unknown>(["orchestration", "worker-show", "--dispatch", stuck.dispatch])
  if (!shown.ok) return stuck
  const data = objectOr(shown.data)
  const worker = objectOr(data.worker)
  const options = objectOr(worker.startOptions)
  const launch = objectOr(options.launch)
  const recorded = readLaunch(repo, stuck.dispatch)
  const handle = worker.agentTerminalHandle || objectOr(data.dispatch).assigneeHandle || objectOr(data.terminal).handle || ""
  const agent = recorded?.agent || objectOr(launch.effective).agent || objectOr(launch.requested).agent || options.agent || stuck.agent
  const why = isStructured(String(handle), options) ? "구조화 worker" : agent && agent !== "claude" && agent !== "codex" ? `에이전트 ${agent}` : null
  if (!why) return stuck
  const specs = matchingSpecs(pathOf("specs", repo), stuck.branch)
  const spec = recorded?.spec ?? (specs.length === 1 ? specs[0] : "<지시서 경로>")
  const command = [orchWord(), "worker", "launch", "--spec", shQuote(spec), "--repo", shQuote(repo), "--task", shQuote(stuck.task), ...(stuck.run ? ["--run", shQuote(stuck.run)] : [])]
  return {
    ...stuck,
    note: `resume 은 이 worker 를 받지 않는다(${why}). ${orchWord()} worker --help 의 "끊긴 worker 다시 띄우기" 대로 지시서에 "재개" 절을 쓴 뒤 아래 명령을 부른다`,
    commands: [command.join(" ")],
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const options = {
    ...MAIN_GUARD_OPTIONS,
    repo: { type: "string" },
    json: { type: "boolean" },
    apply: { type: "string" },
    run: { type: "string" },
    spec: { type: "string" },
    help: { type: "boolean" },
  } as const
  let values
  try {
    values = parseArgs({ args: expandArgs(argv, options), options }).values
  } catch (error) {
    process.stderr.write(`${usageError(ADOPT, `${(error as Error).message}`)}\n`)
    return 2
  }
  if (values.help) {
    console.log(renderHelp(ADOPT))
    return 0
  }
  if ((!values.apply && (values.run || values.spec)) || (values.apply && !values.run)) {
    console.error(renderHelp(ADOPT))
    return 2
  }
  const repo = mainCheckout(values.repo ?? process.cwd())
  if (values.apply) {
    const mainGuard = guardWrite(repo, "worker adopt", values["not-main"])
    if (mainGuard.code !== 0) return mainGuard.code
  }
  try {
    if (!values.apply) {
      const { sessions, limited, restartable: stopped } = await discoverAll(repo)
      const restartable = stopped.map((stuck) => restartGuide(stuck, repo))
      if (values.json) console.log(JSON.stringify({ repo, sessions, limited, restartable }))
      else {
        if (!sessions.length) emit("NO-SESSIONS 살아 있는 dispatch 에서 떨어진 터미널이 없다")
        for (const session of sessions) {
          emit(
            short()
              ? `SESSION ${session.terminal} ${session.state} ${session.branch || "-"} specs=${session.specs.join(",") || "-"}`
              : `SESSION ${session.terminal}\n${JSON.stringify(session, null, 2)}`,
          )
        }
        for (const stuck of [...limited, ...restartable]) {
          const head = stuck.kind === "limited" ? `LIMITED ${stuck.terminal}` : "RESTART"
          // 들여 쓴 줄은 부를 명령이라 짧은 출력에서도 판정 줄 뒤에 남긴다
          emit(
            [
              `${head} dispatch=${stuck.dispatch} task=${stuck.task} run=${stuck.run ?? "-"} branch=${stuck.branch}`,
              ...("note" in stuck && stuck.note ? [`  ${stuck.note}`] : []),
              ...stuck.commands.map((c) => `  ${c}`),
            ].join("\n"),
            [],
            { fix: true },
          )
        }
      }
      return 0
    }
    // 목록을 읽고, apply 직전 한 번 더 읽어 그사이 다른 세션이 가져간 터미널을 제외한다.
    await discoverSessions(repo)
    const selected = (await discoverSessions(repo)).find((session) => session.terminal === values.apply)
    if (!selected || typeof selected.agent !== "string" || !selected.agent || !["idle", "error", "interrupted"].includes(selected.state)) {
      console.error("ADOPT-REFUSED 대상이 없거나 살아 있는 dispatch, 사람의 셸, 작업/권한/초안 대기 화면이다")
      return 3
    }
    const spec = values.spec ? resolve(values.spec) : selected.specs.length === 1 ? selected.specs[0] : null
    if (!spec || !selected.specs.includes(spec)) {
      console.error("ADOPT-REFUSED 해당 브랜치의 지시서를 --spec 으로 고른다")
      return 3
    }
    const help = orca(["orchestration", "worker-start", "--help"])
    if (help.code !== 0) throw new Error("worker-start 기능을 확인하지 못했다")
    const file = join(mkdtempSync(join(tmpdir(), "orch-adopt-")), "handover.md")
    writeFileSync(file, handover(selected, spec))
    if (!help.stdout.includes("--terminal") || !help.stdout.includes("--worktree")) {
      emit(
        `ADOPT-MANUAL ${file} 다음: 이 이어받기 지시서를 검토하고, 사용자가 교체를 고른 뒤 같은 워크트리에 새 worker 를 띄운다\n현재 CLI 는 재연결을 지원하지 않는다. 사용자 확인 뒤 이 터미널을 정리하고 같은 워크트리에 이 지시서를 읽는 새 worker 를 띄운다.`,
      )
      return 3
    }
    // 실패 receipt 의 잔여 자원과 request id 를 자르지 않는다. 연결이 이미 일어났을 수도 있어 자동 재시도하지 않는다.
    const result = orca([
      "orchestration",
      "worker-start",
      "--spec",
      `지시서 ${JSON.stringify(file)} 를 끝까지 읽고 수행한다.`,
      "--terminal",
      selected.terminal,
      "--worktree",
      `path:${selected.worktree}`,
      "--run",
      values.run!,
      "--json",
    ])
    if (result.code !== 0) throw new Error(`${result.stdout}\n${result.stderr}\n이어받기 지시서: ${file}. 자동 재시도하지 않고 receipt 를 확인한다`)
    const receipt = JSON.parse(result.stdout)
    if (receipt?.ok !== true || !receipt.result) throw new Error(`연결 결과를 확인하지 못했다: ${result.stdout}. 자동 재시도하지 않는다. 지시서: ${file}`)
    emit(short() ? `ADOPTED ${selected.terminal} ${spec}` : `ADOPTED ${selected.terminal} ${file}\n${JSON.stringify(receipt.result)}`)
    return 0
  } catch (error) {
    console.error(`ADOPT-ERROR ${(error as Error).message}`)
    return 1
  }
}
// 직접 실행할 때만 돈다. 테스트는 main 을 import 해 부른다
if (import.meta.main) process.exitCode = await main()
