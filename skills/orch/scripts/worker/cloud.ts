// orch worker cloud-list / cloud-done / cloud-setup 의 진입점이다. 기록은 lib/cloud/records.ts, 시작용 복사본은 lib/cloud/start.ts 가 소유한다.
// 클라우드 세션은 여기서 시작하지 않는다. 시작은 상주 루프(lib/cloud/dispatch.ts)만 한다.
import { parseArgs } from "node:util"
import { cloudAccount, cloudLoop, cloudRepo, coveredClouds, untrackedClouds } from "../lib/cloud/gate.ts"
import { codexReason } from "../lib/cloud/codex-run.ts"
import { cloudLine, cloudRecords, endCloud, unfinished, updateCloudRecord } from "../lib/cloud/records.ts"
import { makeClone } from "../lib/cloud/start.ts"
import { guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { mainCheckout } from "../lib/git.ts"
import { renderHelp, usageLine } from "../lib/help/format.ts"
import { CLOUD_DONE, CLOUD_LIST, CLOUD_SETUP } from "../lib/help/worker.ts"
import { shQuote } from "../lib/py.ts"

const HELP = { list: CLOUD_LIST, done: CLOUD_DONE, setup: CLOUD_SETUP }

function fail(line: string): number {
  console.error(line)
  return 1
}

// 메인 저장소에서 부르면 함께 맡은 저장소와, 맡아 도는 루프가 없는 저장소의 작업도 낸다. 읽지 못한 저장소는 이유를 stderr 에 내고 나머지를 보인다
function list(repo: string, json: boolean): number {
  const untracked = untrackedClouds(repo)
  const covered = coveredClouds(repo)
  // 맡지 않은 저장소의 깨진 기록은 이유만 내고 이 명령의 실패로 세지 않는다
  const failed = covered.some((place) => place.error !== null)
  const places = [...covered, ...untracked.places].filter((place) => {
    if (place.error === null) return true
    console.error(`SKIP-CLOUD ${place.repo} ${place.error}`)
    return false
  })
  if (untracked.error) console.error(`Orca 저장소 목록을 읽지 못해 맡은 상주 루프가 없는 저장소의 작업이 빠졌을 수 있다: ${untracked.error}`)
  // 이 저장소의 기록을 읽지 못해도 나머지를 먼저 보이고 그 오류로 끝낸다
  let broken: unknown = null
  try {
    const rows = cloudRecords(repo)
    places.unshift({ repo, tag: () => "", rows, error: null })
    const loop = rows.some(unfinished) ? cloudLoop(repo) : null
    if (loop && !loop.ok) console.error(`이 저장소의 끝나지 않은 작업을 시작하거나 추적하는 상주 루프가 없다: ${loop.reason}`)
  } catch (error) {
    broken = error
  }
  if (json) console.log(JSON.stringify(places.flatMap((place) => place.rows.map(({ row: _row, ...rest }) => ({ ...rest, repo: place.repo })))))
  else for (const place of places) for (const row of place.rows) console.log(`${cloudLine(row, Date.now(), codexReason(place.repo, row))}${place.tag(row)}`)
  if (broken) throw broken
  return failed ? 1 : 0
}

function done(repo: string, id: string): number {
  // 시작하는 중인 기록을 끝내면 대기 목록에 아직 남은 같은 항목이 다시 시작된다. 다음 틱이 상태를 정한 뒤에 받는다
  let refusal: string | null = null
  const row = updateCloudRecord(repo, id, (entry) => {
    if (!unfinished(entry)) refusal = `이미 끝난 작업이다: ${id}(${entry.note ?? "-"})`
    else if (entry.state === "starting" || entry.returning) refusal = `시작을 처리하는 중이라 끝내지 않았다: ${id}. 상주 루프의 다음 틱 뒤에 다시 부른다`
    else endCloud(entry, "메인이 끝냈다", Date.now())
  })
  if (!row) return fail(`클라우드 작업을 찾지 못했다: ${id}`)
  if (refusal) return fail(refusal)
  console.log(`CLOUD-DONE ${id} ${row.title}`)
  return 0
}

function setup(repo: string): number {
  const account = cloudAccount()
  if (!account.ok) return fail(`준비하지 못했다: ${account.reason}`)
  const allowed = cloudRepo(repo)
  if (!allowed.ok) return fail(`준비하지 못했다: ${allowed.reason}`)
  const clone = makeClone(allowed.slug)
  if (!clone.ok) return fail(`준비하지 못했다: ${clone.reason}`)
  console.log(`CLOUD-SETUP ${allowed.slug} ${clone.dir}`)
  console.log("다음: 새 터미널에서 아래 명령을 실행해 폴더 신뢰를 한 번 확인하고 나온다. 계정을 바꾸면 다시 한다")
  console.log(`cd ${shQuote(clone.dir)} && CLAUDE_CONFIG_DIR=${shQuote(account.account.configDir)} claude`)
  return 0
}

export function main([command, ...args]: string[]): number {
  const { values } = parseArgs({
    args,
    options: { ...MAIN_GUARD_OPTIONS, repo: { type: "string" }, id: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean" } },
  })
  if (command !== "list" && command !== "done" && command !== "setup") throw new Error(usageLine(CLOUD_LIST))
  if (values.help) {
    console.log(renderHelp(HELP[command]))
    return 0
  }
  const repo = mainCheckout(values.repo ?? process.cwd())
  if (command === "list") return list(repo, values.json === true)
  if (command === "done" && !values.id) throw new Error(usageLine(CLOUD_DONE))
  const guard = guardWrite(repo, `worker cloud-${command}`, values["not-main"])
  if (guard.code !== 0) return guard.code
  return command === "done" ? done(repo, values.id!) : setup(repo)
}

// 테스트는 main 을 같은 프로세스에서 부른다. 불러오기만 해서는 돌지 않는다
if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    console.error(`cloud: ${(error as Error).message}`)
    process.exitCode = 1
  }
}
