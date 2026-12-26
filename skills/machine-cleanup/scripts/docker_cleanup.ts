#!/usr/bin/env node
// 승인한 런타임의 엔진에 이미지 삭제(`docker rmi`)와 빌드 캐시 삭제(`docker builder prune -af`)를 보낸다. 기본은 dry-run 이다.
//
// 사용법:
//   docker_cleanup.ts --runtime ID [--apply] RUNTIMES_JSON builder-prune
//   docker_cleanup.ts --runtime ID [--apply] --images-json FILE RUNTIMES_JSON rmi REF [REF ...]
//   docker_cleanup.ts --runtime ID [--apply] --images-json FILE --class 미사용 [--class '확인 필요(최근 생성)'] RUNTIMES_JSON rmi
//
// 옵션은 위치 인자(RUNTIMES_JSON, 동작, REF) 앞에 둔다. 위치 인자는 이어진 덩어리 하나만 받는다.
// RUNTIMES_JSON 은 `container_runtimes.ts --json-out FILE` 이 쓴 파일이고 ID 는 그 파일의 런타임 id 다. REF 는 `docker_images.ts` 줄 끝의 `rmi=` 값이다.
// --images-json FILE 은 `survey_docker.ts` 가 쓴 이미지 조사 파일(`docker_images.ts --json-out`)이고 rmi 에 꼭 필요하다.
// --class 를 주면 그 분류의 `rmi` 값을 모두 지우고, REF 를 주면 그 이미지만 지운다. 파일에 없는 REF 는 입력 오류다.
// 이미지마다 지우기 직전에 지금 이미지 ID 를 조사 때와 대조한다. 다르거나 확인하지 못하면 건너뛰고 알린다(조사 뒤 태그가 새 이미지로 옮겨 간 경우).
// REF 가 이미지 ID 면(조사 때 이름이 없던 이미지 등) 지금 태그도 함께 읽어, 조사 때 없던 태그가 있거나 태그를 읽지 못하면 건너뛰고 알린다. `docker rmi <ID>` 는 하나뿐인 태그를 이미지와 함께 지운다.
// REF 가 태그면 그 태그만 지우므로 다른 태그는 보지 않는다.
// 그 합계는 이미지 id 가 같은 행을 한 번만 센다. 태그가 둘인 이미지는 행마다 이미지 전체 크기가 적혀 있어 그대로 더하면 두 번 센다. id 가 없는 행은 각각 센다.
// --class 는 `미사용` 이나 `확인 필요(최근 생성)` 이고, 거듭 주면 분류를 모두 합쳐 한 번에 지운다. `사용 중` 은 받지 않는다. 파일의 context 가 그 런타임의 context 와 다르면 입력 오류다.
// 그 분류의 이미지가 없으면 아무것도 보내지 않고 0 으로 끝난다.
// 명령은 그 런타임의 context 를 지정해(`docker --context <context> ...`) 보낸다. 사용자의 현재 context 설정은 바꾸지 않는다.
// 이 맥 밖의 엔진에는 보내지 않는다(`delete_volumes.ts` 와 같다). 조사 파일에서 이 맥 안의 런타임이 아니거나, 지금 context 의 엔드포인트를 읽어
// 이 맥의 unix 소켓이 아니거나 비어 있으면 dry-run 과 --apply 모두 거부하고 종료 코드 5 로 끝난다. 조사 뒤 context 가 다른 엔진을 가리키게 바뀐 경우도 막는다.
// `rmi` 는 REF 마다 `docker rmi` 를 따로 부르고 `-f` 를 쓰지 않는다. `-` 로 시작하는 REF 는 옵션으로 읽히므로 입력 오류다.
// --apply 가 없으면 아무것도 바꾸지 않고 보낼 명령만 보인다.
// `builder prune` 은 캐시가 크면 오래 걸려 시간 제한(1800초)을 넉넉히 둔다. 그래도 넘으면 바로 실패로 끝내지 않고 `docker system df` 로 남은 빌드 캐시를 다시 읽는다.
// 남은 빌드 캐시가 0B 면 성공으로, 남았거나 다시 읽지 못하면 실패로 보인다.
//
// 종료 코드: 0 실패 없음(건너뛴 것은 실패가 아니다), 1 명령이 하나라도 실패함, 2 입력 오류, 4 docker 를 쓸 수 없음, 5 이 맥 밖의 엔진이라 거부.

import { readFileSync } from "node:fs"
import { readArgs, type Entry } from "./cli.ts"
import { contextEndpoint, isLocalEndpoint, readRuntimesFile } from "./container_runtimes.ts"
import { dockerArgv, DockerError, docker, formatSize, parseSize, useContext } from "./docker_volumes.ts"
import { shortId } from "./docker_images.ts"
import { isMain, runText, write, type RunResult } from "./io.ts"
import { pySplitLines } from "./kit/py.ts"
import { loadJson, osErrorMessage } from "./pylike.ts"

const USAGE = `usage: docker_cleanup.ts [-h] --runtime RUNTIME [--apply]
                         [--images-json IMAGES_JSON]
                         [--class {미사용,확인 필요(최근 생성)}]
                         runtimes_json {builder-prune,rmi} [ref ...]
`

// argparse 가 만든 도움말(80칸)과 같다. 옵션 이름 대신 파일 이름이 .ts 다
const HELP = `${USAGE}
승인한 런타임의 엔진에 이미지 삭제와 빌드 캐시 삭제를 보낸다. 기본은 dry-run 이다.

positional arguments:
  runtimes_json
  {builder-prune,rmi}
  ref

options:
  -h, --help            show this help message and exit
  --runtime RUNTIME
  --apply
  --images-json IMAGES_JSON
  --class {미사용,확인 필요(최근 생성)}
                        거듭 주면 분류를 모두 지운다
`

const ENTRY: Entry = {
  prog: "docker_cleanup.ts",
  usage: USAGE,
  help: HELP,
  spec: {
    options: [
      { name: "runtime", value: true, required: true },
      { name: "apply", value: false },
      { name: "images-json", value: true },
      { name: "class", value: true, choices: ["미사용", "확인 필요(최근 생성)"], append: true },
    ],
    positionals: [
      { name: "runtimes_json", nargs: 1 },
      { name: "action", nargs: 1 },
      { name: "refs", nargs: "*" },
    ],
  },
}

export const ACTIONS = ["builder-prune", "rmi"]

// builder prune 의 시간 제한(초). 실측: 빌드 캐시 38.7GB(633개)에서 300초를 넘겼다(2026-11-20)
export const BUILDER_PRUNE_TIMEOUT = 1800

type ImageItem = { class: string; ref: string | null; rmi: string; size_bytes: number | null; id: string | null }

// 이미지 조사 파일을 읽어 {context, images} 를 돌려준다. 형식이 맞지 않으면 Error 다
export function readImagesFile(text: string): { context: string | null; images: ImageItem[] } {
  const data = loadJson(text) as any
  const bad = new Error("docker_images.ts --json-out 형식이 아니다")
  if (data === null || typeof data !== "object" || Array.isArray(data) || !Array.isArray(data.images)) throw bad
  if (data.context !== undefined && data.context !== null && typeof data.context !== "string") throw bad
  for (const i of data.images) {
    if (i === null || typeof i !== "object" || typeof i.class !== "string" || typeof i.rmi !== "string") throw bad
    if (i.size_bytes !== undefined && i.size_bytes !== null && typeof i.size_bytes !== "number") throw bad
    if (i.id !== undefined && i.id !== null && typeof i.id !== "string") throw bad
    if (i.ref !== undefined && i.ref !== null && typeof i.ref !== "string") throw bad
  }
  return {
    context: data.context ?? null,
    images: data.images.map((i: any) => ({ class: i.class, ref: i.ref ?? null, rmi: i.rmi, size_bytes: i.size_bytes ?? null, id: typeof i.id === "string" && i.id !== "" ? i.id : null })),
  }
}

// 같은 이미지 id 의 크기는 한 번만 더한다. id 가 없으면 그 행은 따로 더한다
export function uniqueImageBytes(items: { id: string | null; size_bytes: number | null }[]): number {
  const seen = new Set<string>()
  let total = 0
  for (const item of items) {
    if (item.id !== null) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
    }
    total += item.size_bytes ?? 0
  }
  return total
}

// `docker system df --format '{{json .}}'` 의 Build Cache 크기(바이트). 읽지 못하면 null 이다
export function buildCacheBytes(dfText: string): number | null {
  for (const line of pySplitLines(dfText)) {
    if (!line.trim()) continue
    const row = loadJson(line) as Record<string, any>
    if (row && row.Type === "Build Cache") return parseSize(row.Size)
  }
  return null
}

// `{{json .RepoTags}}` 출력에서 태그만 고른다. 읽지 못하면 null 이다. 태그가 없으면 docker 가 null 을 내기도 한다.
// `repo:tag@sha256:...` 으로 저장된 이름은 태그 부분만 남기고, 태그가 없는 `repo@sha256:...` 과 `<none>:<none>` 은 뺀다
function readTags(text: string): string[] | null {
  let names: unknown
  try {
    names = loadJson(text) ?? []
  } catch {
    return null
  }
  if (!Array.isArray(names) || names.some((n) => typeof n !== "string")) return null
  return names.map((n: string) => n.split("@")[0]).filter((n) => n.split("/").at(-1)!.includes(":") && !n.includes("<none>"))
}

// REF 가 지금도 조사 때의 이미지를 가리키는지, ID 로 지우는 이미지에 새 태그가 붙지 않았는지 본다. 그대로면 null, 아니면 건너뛸 이유다.
// 조사 파일의 id 는 앞 12자리다. known 은 조사 때 그 이미지의 이름이다
function movedReason(ref: string, id: string | null, known: (string | null)[]): string | null {
  if (id === null) return "조사 파일에 이미지 ID 가 없다"
  // 태그로 고른 REF 는 늘 repo:tag 다
  const byId = !ref.includes(":")
  let now: string
  let tags = ""
  try {
    now = docker(["image", "inspect", "--format", byId ? "{{.Id}} {{json .RepoTags}}" : "{{.Id}}", ref], 60).trim()
    if (byId) [, now, tags] = /^(\S*)\s*([^]*)$/.exec(now)!
  } catch (error) {
    return `지금 이미지 ID 를 확인하지 못함: ${(error as Error).message}`
  }
  if (!/^sha256:[0-9a-f]{64}$/.test(now)) return "지금 이미지 ID 를 확인하지 못함"
  const surveyed = shortId(id)
  if (shortId(now) !== surveyed) return `조사 뒤 다른 이미지를 가리킨다(조사 ${surveyed}, 지금 ${shortId(now)})`
  if (!byId) return null
  const added = readTags(tags)?.filter((t) => !known.includes(t))
  if (added === undefined) return "지금 태그를 확인하지 못함"
  return added.length ? `조사 뒤 태그가 붙었다(${added.join(", ")})` : null
}

// builder prune 의 실행 결과를 성공 여부와 출력 줄로 바꾼다. 시간 제한에 걸렸으면 readDf 로 남은 빌드 캐시를 다시 읽어 0B 면 성공으로 본다
export function settleBuilderPrune(shown: string, done: RunResult, readDf: () => string): [boolean, string] {
  if (!done.failure && done.code === 0) return [true, `[삭제] ${shown}\n${done.stdout}`]
  if (done.failure !== "timeout") return [false, `[실패] ${shown}  ${done.failure ? done.message : done.stderr.trim()}\n`]
  let left: number | null
  try {
    left = buildCacheBytes(readDf())
  } catch (error) {
    return [false, `[실패] ${shown}  ${done.message}. 남은 빌드 캐시를 다시 읽지 못했다: ${(error as Error).message}\n`]
  }
  if (left === 0) return [true, `[삭제] ${shown}\n${BUILDER_PRUNE_TIMEOUT}초 안에 응답이 끝나지 않았지만 다시 읽은 빌드 캐시가 0B 라 정리된 것으로 본다\n`]
  const shownLeft = left === null ? "읽지 못함" : formatSize(left)
  return [false, `[실패] ${shown}  ${done.message}. 남은 빌드 캐시: ${shownLeft}\n`]
}

export function main(argv: string[]): number {
  const args = readArgs(argv, ENTRY)
  if (typeof args === "number") return args
  const file = args.positionals.runtimes_json as string
  const action = args.positionals.action as string
  let refs = (args.positionals.refs as string[] | undefined) ?? []
  const apply = args.options.apply === true
  const id = args.options.runtime as string
  const imagesJson = args.options["images-json"] as string | undefined
  const classes = [...new Set((args.options.class as string[] | undefined) ?? [])]
  const cls = classes.length ? classes.join(", ") : undefined
  if (!ACTIONS.includes(action)) {
    write(2, `입력 오류: 동작은 ${ACTIONS.join(", ")} 중 하나다(받은 값 ${action})\n`)
    return 2
  }
  if (action === "builder-prune" && (refs.length || imagesJson !== undefined || cls !== undefined)) {
    write(2, "입력 오류: builder-prune 은 REF, --images-json, --class 를 받지 않는다\n")
    return 2
  }
  if (action === "rmi" && imagesJson === undefined) {
    write(2, "입력 오류: rmi 는 조사 때의 이미지 ID 를 대조할 --images-json 이 필요하다\n")
    return 2
  }
  if (action === "rmi" && (cls === undefined) === (refs.length === 0)) {
    write(2, "입력 오류: rmi 는 --class 와 REF 가운데 하나만 준다\n")
    return 2
  }
  let rt
  try {
    rt = readRuntimesFile(file).find((r) => r.id === id)
  } catch (error) {
    write(2, `입력을 읽을 수 없다: ${osErrorMessage(error, file)}\n`)
    return 2
  }
  let picked: ImageItem[] = []
  let surveyed: ImageItem[] = []
  if (imagesJson !== undefined) {
    let survey
    try {
      survey = readImagesFile(readFileSync(imagesJson, "utf8"))
    } catch (error) {
      write(2, `입력을 읽을 수 없다: ${osErrorMessage(error, imagesJson)}\n`)
      return 2
    }
    if (rt && survey.context !== rt.context) {
      write(2, `입력 오류: 이미지 조사 파일의 context(${survey.context ?? "없음"})가 런타임 ${rt.id} 의 context(${rt.context ?? "없음"})와 다르다\n`)
      return 2
    }
    surveyed = survey.images
    const unknown = refs.find((r) => !r.startsWith("-") && !survey.images.some((i) => i.rmi === r))
    if (unknown !== undefined) {
      write(2, `입력 오류: 이미지 조사 파일에 없는 REF 다(${unknown})\n`)
      return 2
    }
    if (cls !== undefined) {
      picked = survey.images.filter((i) => classes.includes(i.class))
      refs = picked.map((i) => i.rmi)
    } else picked = survey.images.filter((i) => refs.includes(i.rmi))
  }
  const bad = refs.find((r) => r.startsWith("-"))
  if (bad !== undefined) {
    write(2, `입력 오류: REF 가 -로 시작한다(${bad}). 옵션으로 읽히므로 보내지 않는다\n`)
    return 2
  }
  if (!rt) {
    write(2, `입력 오류: 런타임 ${id} 가 조사 파일에 없다\n`)
    return 2
  }
  if (!rt.local || rt.kind === "remote") {
    write(2, `거부: ${rt.label}(${rt.id}) 는 이 맥 밖의 엔진이다. 맥 밖 엔진의 이미지와 빌드 캐시는 지우지 않는다\n`)
    return 5
  }
  if (!rt.context) {
    write(2, `입력 오류: ${rt.label}(${rt.id}) 는 조사 파일에 context 가 없어 대상 엔진을 정할 수 없다\n`)
    return 2
  }

  if (cls !== undefined && refs.length === 0) {
    write(1, `이미지 조사 파일에 ${cls} 이미지가 없다. 보낼 명령이 없다\n`)
    return 0
  }

  useContext(rt.context)
  let endpoint: string
  try {
    endpoint = contextEndpoint(rt.context)
  } catch (error) {
    write(2, `docker 를 쓸 수 없다: ${(error as Error).message}\n`)
    return 4
  }
  if (!isLocalEndpoint(endpoint)) {
    write(2, `거부: context ${rt.context} 의 엔드포인트가 이 맥의 unix 소켓이 아니다(${endpoint || "비어 있음"}). 맥 밖 엔진의 이미지와 빌드 캐시는 지우지 않는다\n`)
    return 5
  }

  const commands = action === "builder-prune" ? [["builder", "prune", "-af"]] : refs.map((ref) => ["rmi", ref])
  const surveyedIds = new Map(picked.map((i) => [i.rmi, i.id]))
  const surveyedNames = (id: string | null) => surveyed.filter((i) => i.id === id).map((i) => i.ref)
  write(1, apply ? "## 실행\n" : "## dry-run (변경 없음, 실제 삭제는 --apply)\n")
  write(1, `런타임: ${rt.label}(${rt.id}), context: ${rt.context}\n`)
  if (cls !== undefined) {
    const total = uniqueImageBytes(picked)
    write(1, `대상: 이미지 조사 파일의 ${cls} ${picked.length}개, 합계 최대 ${formatSize(total)}\n`)
  }
  let failed = false
  for (const command of commands) {
    const shown = dockerArgv(command).join(" ")
    const id = surveyedIds.get(command[1]) ?? null
    const moved = action === "rmi" ? movedReason(command[1], id, surveyedNames(id)) : null
    if (moved !== null) {
      write(1, `[건너뜀] ${shown}  ${moved}\n`)
      continue
    }
    if (!apply) {
      write(1, `[삭제 예정] ${shown}\n`)
      continue
    }
    if (action === "builder-prune") {
      const done = runText(dockerArgv(command), { timeoutSec: BUILDER_PRUNE_TIMEOUT })
      const [ok, text] = settleBuilderPrune(shown, done, () => docker(["system", "df", "--format", "{{json .}}"], 120))
      if (!ok) failed = true
      write(1, text)
      continue
    }
    try {
      const out = docker(command, 300)
      write(1, `[삭제] ${shown}\n${out}`)
    } catch (error) {
      failed = true
      write(1, `[실패] ${shown}  ${error instanceof DockerError ? error.message : String(error)}\n`)
    }
  }
  return failed ? 1 : 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
