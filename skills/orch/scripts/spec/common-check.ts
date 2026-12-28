// 공통 지시서를 정리하지 않았거나 값이 빠진 저장소를 찾는다. 파일과 설정을 바꾸지 않는다.
// 사용법: orch spec common-check [--repo DIR]
//   --repo 가 없으면 이 컴퓨터의 Orca 에 등록된 저장소 가운데 orch 설정이나 공통 지시서가 있는 곳을 모두 본다.
// 출력은 저장소마다 한 줄이다.
//   COMMON-OK <저장소>               정리했고 빠진 값이 없다. 공통 지시서가 없는 저장소는 값만 본다
//   COMMON-COPY <저장소> [빠진 값]   옛 사본이 남았다
//   COMMON-VALUES <저장소> <빠진 값> 값이 빠졌다
//   COMMON-SCOPE <저장소> <경로:줄> 작업 범위를 예상 파일로 좁히던 옛 문장이 남았다
//   COMMON-FAIL <저장소> <이유>      설정이나 파일을 읽지 못했거나 규칙 이름이 틀렸다. 작업 폴더를 정하지 못한 등록 저장소도 이 줄로 알리고 나머지를 본다
// 종료 코드: 0 모두 COMMON-OK, 1 하나라도 아니다, 2 인자가 틀렸거나 등록 목록을 읽지 못했거나 볼 저장소가 하나도 없다.
// 아무것도 보지 않은 것을 통과로 보지 않는다.
import { existsSync, realpathSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { folderDoubt } from "../lib/folder-place.ts"
import { mainCheckout } from "../lib/git.ts"
import { orcaJson } from "../lib/orca.ts"
import { trackedFile, pathOf } from "../lib/paths.ts"
import { COMMON_FILE, readCommonDocument, readMaybe } from "../lib/spec/common-document.ts"
import { oldScopeLines } from "../lib/spec/common-rules.ts"
import { renderHelp, usageLine } from "../lib/help/format.ts"
import { SPEC_HELP } from "../lib/help/spec.ts"
import { shQuote } from "../lib/py.ts"
import { planMigration } from "./common-migrate.ts"

const HELP = SPEC_HELP["spec common-check"]
const USAGE = usageLine(HELP)

// 할 일은 저장소 경로를 아는 여기서 만든다. 출력 줄에서 경로를 다시 읽으면 공백에서 잘린다
export function checkRepo(repo: string): { ok: boolean; line: string } {
  const bad = (kind: string, rest: string, next?: string) => ({ ok: false, line: `COMMON-${kind} ${repo}${rest ? ` ${rest}` : ""}${next ? ` 다음: ${next}` : ""}` })
  try {
    const done = readCommonDocument(repo)
    if (done.state === "copy")
      return bad(
        "COPY",
        planMigration(repo)
          .missing.map((row) => row.name)
          .join(", "),
        `orch spec common-migrate --repo ${shQuote(repo)} 로 미리보기를 본다`,
      )
    if (done.missing.length) return bad("VALUES", done.missing.map((row) => row.name).join(", "), done.missing.map((row) => row.fix).join(" / "))
    if (done.errors.length) return bad("FAIL", done.errors.join("; "))
    const scope = done.state === "own" ? oldScopeLines(readMaybe(done.file) ?? "") : []
    if (scope.length) return bad("SCOPE", scope.map((line) => `${done.file}:${line}`).join(", "), "목표와 할 일이 정하는 범위에 맞게 저장소 문장을 확인한다")
    return { ok: true, line: `COMMON-OK ${repo}` }
  } catch (e) {
    return bad("FAIL", (e as Error).message.split("\n")[0])
  }
}

// 등록된 저장소의 주 checkout. 같은 저장소를 두 번 보지 않는다
function registered(): string[] {
  const got = orcaJson<{ repos?: Array<{ path?: unknown }> }>(["repo", "list"])
  if (!got.ok) throw new Error(got.error)
  if (!Array.isArray(got.data.repos)) throw new Error("orca repo list 의 repos 가 배열이 아니다")
  const roots = got.data.repos.flatMap((row) => (typeof row.path === "string" && existsSync(row.path) ? [mainCheckout(row.path)] : []))
  const found = [...new Set(roots)].filter((repo) => folderDoubt(repo) !== null || existsSync(pathOf("config", repo)) || existsSync(trackedFile(repo, join("specs", COMMON_FILE)))).sort()
  if (!found.length) throw new Error(`Orca 에 등록된 저장소 ${got.data.repos.length}개 가운데 orch 설정이나 공통 지시서가 있는 곳이 없다. 한 저장소만 보려면 --repo 를 준다`)
  return found
}

export function main(argv: string[]): number {
  let values
  try {
    const options = { repo: { type: "string" }, help: { type: "boolean", short: "h" } } as const
    values = parseArgs({ args: expandArgs(argv, options), options }).values
  } catch (e) {
    process.stderr.write(`${USAGE}\ncommon-check: ${(e as Error).message}\n`)
    return 2
  }
  if (values.help) {
    console.log(renderHelp(HELP))
    return 0
  }
  let repos: string[]
  try {
    if (values.repo !== undefined && !existsSync(values.repo)) throw new Error(`폴더가 없다: ${values.repo}`)
    repos = values.repo === undefined ? registered() : [mainCheckout(resolve(values.repo))]
  } catch (e) {
    process.stderr.write(`common-check: 볼 저장소를 정하지 못했다: ${(e as Error).message}\n`)
    return 2
  }
  // 등록된 저장소를 모두 볼 때는 멈춘 이동 하나를 기다리지 않는다
  const rows = repos.map((repo) => {
    const doubt = values.repo === undefined ? folderDoubt(repo) : null
    return doubt === null ? checkRepo(repo) : { ok: false, line: `COMMON-FAIL ${repo} ${doubt}` }
  })
  for (const { line } of rows) console.log(line)
  return rows.every((row) => row.ok) ? 0 : 1
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2))
