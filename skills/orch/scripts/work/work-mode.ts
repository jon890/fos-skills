// orch work on / off / status 의 진입점이다. 사용자가 출근했다고 말하면 어느 세션이든 on 을, 퇴근한다고 말하면 off 를 부른다.
// 상태는 머신 폴더의 파일 하나(lib/machine/work-mode.ts)라, 고치는 순간 모든 저장소의 루프와 띄우기가 함께 바뀐다.
// 설계: docs/features/orch/machine-load/design.md 의 「출근 모드」.
//
//   on [--until HH:MM]  오늘 그 시각까지 켠다. 주지 않으면 머신 설정 work.off_at 이다. 그 시각이 이미 지났으면 켜지 않고 --until 을 받는다. 다음 날로 넘기지 않는다
//   off                 끈다
//   status [--json]     켜져 있는지와 설정을 보인다
//
// 켜고 끈 것이 바뀌었을 때만 메인 세션에 알린다. 부른 세션에는 보내지 않는다. 같은 내용을 이 출력이 보인다.
// 메인 세션의 쓰기 확인(guardWrite)은 하지 않는다. 저장소의 상태가 아니라 이 컴퓨터의 상태이고, 아무 세션이나 부를 수 있어야 한다.
import { parseArgs } from "node:util"
import { ConfigError } from "../core/config.ts"
import { cloudEnabled } from "../lib/cloud/records.ts"
import { callerRun } from "../lib/coordinator/main-guard.ts"
import { notifyRun } from "../lib/coordinator/notice-transport.ts"
import { offText, onText, onlyLeft, settingsForOff, tellListeners, WORK_OFF, WORK_ON, workListeners, type Listener } from "../lib/coordinator/work-notice.ts"
import { visitOther } from "../lib/folder-place.ts"
import { mainCheckout } from "../lib/git.ts"
import { renderHelp, usageLine } from "../lib/help/format.ts"
import { WORK_MODE_OFF, WORK_MODE_ON, WORK_MODE_STATUS } from "../lib/help/work.ts"
import { workSettings, type WorkSettings } from "../lib/machine/machine-config.ts"
import { changeWorkMode, clockText, clockToday, savedWorkMode, workMode, type WorkMode } from "../lib/machine/work-mode.ts"
import { repoKind, withRepoReads } from "../lib/machine/work-repo.ts"

export type WorkDeps = {
  now?: () => number
  out?: (line: string) => void
  err?: (line: string) => void
  listeners?: typeof workListeners
  caller?: typeof callerRun
  send?: typeof notifyRun
}

const DOCS = { on: WORK_MODE_ON, off: WORK_MODE_OFF, status: WORK_MODE_STATUS } as const
const UNSPLIT = "회사 저장소의 목록(머신 설정 work.hosts, work.paths)이 비어 있어 켜도 달라지는 것이 없다"
const SPLIT_FIX = `다음: orch config set work.hosts '["git.example.com"]' --json --machine 으로 적은 뒤 orch work off 와 orch work on 을 차례로 부른다`

export const main = (argv: string[], deps: WorkDeps = {}): number => withRepoReads(() => runWork(argv, deps))

function runWork([command, ...args]: string[], deps: WorkDeps): number {
  const { now = Date.now, out = console.log, err = console.error } = deps
  if (command !== "on" && command !== "off" && command !== "status") {
    err("동작은 on, off, status 가운데 하나다")
    return 2
  }
  let values: { until?: string; repo?: string; json?: boolean; help?: boolean }
  try {
    const parsed: { values: Record<string, unknown> } = parseArgs({
      args,
      options: {
        repo: { type: "string" },
        help: { type: "boolean" },
        ...(command === "on" ? { until: { type: "string" as const } } : {}),
        ...(command === "status" ? { json: { type: "boolean" as const } } : {}),
      },
    })
    values = parsed.values
  } catch (error) {
    err(`${(error as Error).message}\n${usageLine(DOCS[command])}`)
    return 2
  }
  if (values.help) {
    out(renderHelp(DOCS[command]))
    return 0
  }
  let settings: WorkSettings
  try {
    settings = command === "off" ? settingsForOff() : workSettings()
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error
    err(`${error.message}\n설정을 고칠 때까지 자리를 나누지 않고, 모든 저장소의 작업을 클라우드로 보내지 않는다`)
    return 1
  }
  const repo = mainCheckout(values.repo ?? process.cwd())
  if (command === "status") return status(values.json === true, settings, now(), out)

  const tell = (kind: typeof WORK_ON | typeof WORK_OFF, text: (listener: Listener) => string, left?: string[]): void => {
    const found = (deps.listeners ?? workListeners)(repo, settings, now())
    if ("error" in found) return out(`WORK-NOTICE-FAIL 메인 세션을 찾지 못해 다른 세션에 알리지 못했다: ${found.error}. 바뀐 상태는 이미 모든 저장소가 따른다`)
    const caller = (deps.caller ?? callerRun)()
    const { told, failed } = tellListeners(onlyLeft(found, left), kind, text, { except: caller.kind === "caller" ? caller.run : null, send: deps.send })
    if (told.length > 0) out(`WORK-NOTICE ${told.length}개 메인 세션에 알렸다: ${told.join(", ")}`)
    for (const line of failed) out(`WORK-NOTICE-FAIL ${line}`)
  }

  if (command === "off") {
    const ended = changeWorkMode((saved) => ({ mode: saved.kind === "none" ? undefined : null, result: saved }))
    if (ended.kind !== "saved") {
      out("WORK-MODE off 이미 꺼져 있다")
      return 0
    }
    // 시각이 지나 저절로 꺼진 뒤 아직 아무 루프도 알리지 않은 상태도 여기서 알린다
    const text = offText(ended.mode.until > now() ? "사용자가 퇴근했다" : `${clockText(ended.mode.until)} 이 지났다`)
    out(`WORK-MODE off ${text}`)
    // 목록이 비어 있으면 켤 때도 알리지 않았다
    if (settings.split) tell(WORK_OFF, () => text, ended.mode.left?.repos)
    return 0
  }

  const at = now()
  const clock = values.until ?? settings.offAt
  const until = clockToday(clock, at)
  if (until === null) {
    err(`--until 은 19:00 처럼 HH:MM 이어야 한다: ${clock}`)
    return 2
  }
  const { mode, changed, past } = changeWorkMode<{ mode: WorkMode | null; changed: boolean; past?: true }>(() => {
    const current = workMode(at)
    // 이미 켜져 있고 시각을 새로 주지 않았으면 앞서 정한 시각을 지킨다
    if (current && (values.until === undefined || until === current.until)) return { result: { mode: current, changed: false } }
    if (until <= at) return { result: { mode: current, changed: false, past: true } }
    const next: WorkMode = { at: current?.at ?? at, until, repo }
    return { mode: next, result: { mode: next, changed: true } }
  })
  if (mode && past) {
    err(`바꾸지 않았다. ${clock} 이 이미 지났고, 출근 모드는 ${clockText(mode.until)} 까지 켜져 있다. 끄려면 orch work off 를 부른다`)
    return 1
  }
  if (!mode) {
    err(`켜지 않았다. ${clock} 이 이미 지났다. 다음 날로 넘기지 않으므로 오늘 몇 시까지인지 준다: orch work on --until HH:MM`)
    return 1
  }
  if (!changed) {
    out(`WORK-MODE on ${clockText(mode.until)} 까지 이미 켜져 있다`)
    if (!settings.split) out(`${UNSPLIT}. ${SPLIT_FIX}`)
    return 0
  }
  if (!settings.split) {
    out(`WORK-MODE on ${clockText(mode.until)} 까지. ${UNSPLIT}`)
    out(SPLIT_FIX)
    return 0
  }
  // 모드는 이미 켜졌다. 부른 저장소의 작업 폴더를 정하지 못해도 다른 메인에는 알린다
  const cloud = visitOther(repo, () => cloudEnabled(repo)) ?? false
  out(`WORK-MODE on ${onText(mode, settings, [{ kind: repoKind(repo, settings), cloud }])}`)
  tell(WORK_ON, (listener) => onText(mode, settings, listener.places))
  return 0
}

function status(json: boolean, settings: WorkSettings, now: number, out: (line: string) => void): number {
  const mode = workMode(now)
  const broken = savedWorkMode().kind === "broken"
  if (json) {
    out(JSON.stringify({ on: mode !== null, mode, broken, settings }))
    return 0
  }
  if (mode) out(`WORK-MODE on ${clockText(mode.until)} 까지. ${clockText(mode.at)} 에 ${mode.repo} 에서 켰다`)
  else out(broken ? "WORK-MODE off 상태 파일이 깨져 꺼진 것으로 본다. orch work on 이나 orch work off 가 고친다" : "WORK-MODE off")
  if (settings.split) out(`WORK-SETTINGS 개인 저장소 worker ${settings.personalMax}개까지, 저절로 꺼지는 시각 ${settings.offAt}, 회사 저장소 ${[...settings.hosts, ...settings.paths].join(", ")}`)
  else out(`WORK-SETTINGS ${UNSPLIT}. ${SPLIT_FIX}`)
  return 0
}

// 테스트는 main 을 같은 프로세스에서 부른다. 불러오기만 해서는 돌지 않는다
if (import.meta.main) process.exitCode = main(process.argv.slice(2))
