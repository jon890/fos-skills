// 지식 후보(<orch 루트>/knowledge/<id>.md)를 적고, 고르고, 상태를 바꾼다.
//
// 파일 꼴과 판정은 core/knowledge.ts, 폴더와 잠금은 lib/records/knowledge.ts, 적는 기준과 상태의 뜻은 references/knowledge-candidates.md 가 소유한다.
// 근거는 docs/features/knowledge-candidates/design.md 의 「명령」 이다. 묶음과 보내기, 회신 읽기도 lib/records/knowledge.ts 가 한다.
//
// 사용법:
//     knowledge-candidates.ts add --criteria-checked --layer 층 --topic 주제 --fact 사실 [--source 출처] [--repo-doc 경로 | --fix 쪽 경로] [--repo DIR]
//     knowledge-candidates.ts list [--open] [--repo DIR]
//     knowledge-candidates.ts set --id ID --status 뺌|넘김 --note 글 [--repo DIR]
//     knowledge-candidates.ts bundle [--rebuild] [--repo DIR]
//     knowledge-candidates.ts send --card ID (--version V | --chat --version V) [--direct] --run RUN [--repo DIR]
//     knowledge-candidates.ts send ... --open-main <사용자 답> [--agent claude|codex] [--model 이름] [--after-unknown <안내 시각>]
//     knowledge-candidates.ts moved --file 경로 (--id ID[,ID...] | --none 이유) [--repo DIR]
//     knowledge-candidates.ts harvest [--repo DIR]
//     knowledge-candidates.ts search --topic 주제 [--repo DIR]
//     knowledge-candidates.ts public --bundle 묶음 (--version V --confirm 근거 [--by 역할] | --exclude 후보 id --reason 이유 | --edit 경로 --file 본문 파일) [--repo DIR]
//
//     add    같은 후보(층, 주제, 종류, 원본 문서나 고칠 쪽이 같은 것)가 보류나 후보면 사실 줄을 더하고, 뺌이면 적지 않고,
//            없거나 보냄, 넘김뿐이면 새 파일을 만든다. 출처가 비면 보류로 둔다. --criteria-checked 가 없으면 저장하지 않는다.
//            사실이 날짜(12/17, 2026-12-17)나 조사에서, 실측 으로 시작하면 저장하지 않는다.
//            출처가 실측으로 시작하고 주제가 설정이나 명령이면, 또는 사실이 오류 코드나 HTTP 상태 코드이면 저장은 하고 표준 오류에 KNOWLEDGE-SUSPECT 로 알린다.
//            --repo-doc 은 이 저장소 문서가 원본인 사실이다.
//            사실 전체와 대소문자, 공백까지 같은 문자열을 찾는다. 추적 중인 저장소 Markdown, Claude 설치 기록의 캐시 번들과
//            Codex 캐시의 스킬 Markdown 을 각각 1초까지 보고, 검색에 실패한 위치는 건너뛴다.
//            --fix 는 맥락 문서 저장소의 틀린 쪽(<층>/<층 안의 파일>)을 고칠 사실이다. 종류가 기존 쪽 고침이 된다. 둘은 함께 주지 않는다
//     list   한 줄에 후보 하나를 `<id>\t<종류>\t<층>\t<상태 칸>\t<주제>` 로 id 순서대로 낸다. --open 이면 보류, 후보, 보냄만 낸다
//     set    상태를 바꾼다. 보류와 후보와 보냄은 뺌으로, 보냄과 저장소 문서 후보, 자기 세션에서 직접 처리할 본문에 든 후보는 넘김으로 바꿀 수 있다. --note 는 이유나 PR 주소다.
//            뺌의 이유가 이미 뺀 후보와 같으면 스킬 개선 후보를 하나 만든다. 같은 이유 비교는 references/knowledge-candidates.md 가 소유한다
//     bundle 아침 처리(orch night morning)와 같은 묶음 단계를 혼자 돌린다. 보낸 결과를 먼저 읽고, 오늘(06시 경계) 묶음 본문을
//            previews/knowledge-<날짜>/bundle.md 에 쓴다. --rebuild 는 오늘 묶음을 지금 후보로 다시 만든다. 메인 코디네이터만 부른다
//     send   승인된 묶음 카드(KNOWLEDGE-BUNDLE 줄의 카드 id, 기본 knowledge-<날짜>)를 확인하고 빼지 않은 후보를 맥락 문서 저장소 메인에 요청 하나로 보낸다.
//            --chat 은 채팅 승인이라 카드를 닫고 보낸다. --direct 는 받는 메인 없이 보낼 본문만 만든다. 메인 코디네이터만 부른다
//     moved  <orch 루트>/from-workers/knowledge/ 의 지식 파일 하나를 후보로 옮겼다고(--id) 또는 옮길 것이 없다고(--none) 적는다.
//            파일은 고치지 않고, 지금 내용의 지문을 state/knowledge-harvest.json 에 적는다. 내용이 바뀌면 다시 옮기지 않은 파일이 된다.
//            --file 은 작업 디렉터리 기준이다. 근거는 docs/features/knowledge-harvest/design.md 의 「지식 파일 거두기」 다
//     search 관련 작업을 시작할 때 knowledge.public_remote 의 기본 브랜치에 머지된 공개 지식 문서를 주제로 찾는다.
//            출력과 무결과, 조회 실패의 구분은 lib/records/knowledge-public-search.ts 가 소유한다
//     public 받는 fos-skills 메인이 공개 원고를 확인한다. --confirm 은 공식 링크나 공개 화면을 열어 값이 없음을 확인한 근거다.
//            --exclude 는 그 후보만 뺌으로 닫고, --edit 는 그 공개 문서의 본문을 바꿔 새 버전으로 다시 확인받는다.
//            확인을 남겨야 상주 루프가 승인 카드를 만든다(lib/records/knowledge-public-review.ts)
//     harvest 옮기지 않은 지식 파일을 한 줄에 하나씩 낸다. 세션 마무리 보고와 압축 직후 안내도 같은 목록을 보인다
//     --repo orch 루트를 찾을 저장소. 기본은 작업 디렉터리다. 워크트리에서 불러도 주 checkout 의 orch 루트에 쌓인다
//
// 출력:
//     KNOWLEDGE-ADDED <id> <상태>              새 파일을 만들었다
//     KNOWLEDGE-MERGED <id> <상태>             같은 후보에 사실 줄을 더했다
//     KNOWLEDGE-DOCUMENT-MATCH <문서 경로>  이미 문서에 같은 사실이 있다. stderr 에 알리고 저장은 했다고 보고한다
//     KNOWLEDGE-SUSPECT <설정명령|오류코드>    기준 밖일 가능성이 크다. stderr 에 알리고 저장은 했다. 코디네이터가 묶음에서 확인한다
//     KNOWLEDGE-DROPPED <id> <이유>            이미 뺀 후보와 같다. 적지 않았다
//     KNOWLEDGE-SECRET <칸> <꼴>               비밀값이나 이메일 꼴이 있다. 적지 않았다. 값은 내지 않는다
//     KNOWLEDGE-LAYER <값> <허용 목록>          설정 knowledge.layers 밖의 층이다. 적지 않았다
//     KNOWLEDGE-MISSING <칸>                   층, 주제, 사실 가운데 빈 칸이 있다
//     KNOWLEDGE-UNCHECKED                      --criteria-checked 가 없다. 저장하지 않았다(2)
//     KNOWLEDGE-REFUSED <날짜|조사에서|실측>    사실이 그 말로 시작한다. 저장하지 않았다(1)
//     KNOWLEDGE-SET <id> <상태 칸>             set 이 바꿨다
//     KNOWLEDGE-CRITERIA <slug>                같은 뺀 이유로 스킬 개선 후보를 새로 만들었다. stderr. 파일이 이미 있으면 내지 않는다
//     KNOWLEDGE-BUNDLE <날짜> <본문 경로> <개수>  묶음을 만들었다. 코디네이터가 content-preview 로 카드를 올린다
//     KNOWLEDGE-BUNDLED <날짜>                 오늘 카드까지 올라갔다
//     KNOWLEDGE-REBUILD-REFUSED <날짜>          승인 뒤라 다시 만들지 않았다(1)
//     KNOWLEDGE-REPLY <id> <상태 칸>           회신으로 상태가 바뀌었다
//     KNOWLEDGE-REPLY-MISMATCH R<번호> <수>     완료됐는데 회신 꼴이 다르다. 사용자에게 확인받아 set 으로 적는다
//     KNOWLEDGE-REPLY-UNKNOWN R<번호> <이유>    회신을 조회하지 못했다
//     KNOWLEDGE-SENT R<번호> <후보 수>, KNOWLEDGE-ALREADY-SENT R<번호>, KNOWLEDGE-DIRECT <본문 파일>, KNOWLEDGE-SELF <본문 파일>,
//     KNOWLEDGE-NO-MAIN <저장소>, KNOWLEDGE-NO-CONFIG <설정 명령>(0), KNOWLEDGE-SEND-FAIL <이유>, APPROVAL-REJECT <이유>(1)
//     받는 메인이 없으면 묶음 승인을 먼저 확인한다. MAIN-OPEN-ASK/WITH 는 열기 확인(0), MAIN-OPEN-FAIL/UNKNOWN/TIMEOUT/OTHER 는 열기 실패(1)다.
//     KNOWLEDGE-MOVED <상대경로> <지문 앞 8자>  moved 가 옮김을 적었다
//     KNOWLEDGE-MOVE-REFUSED <이유>            폴더 밖이거나 없는 파일, 없는 후보 id, 깨진 옮김 기록이라 적지 않았다(1)
//     KNOWLEDGE-FILE <절대경로>                harvest 가 찾은 옮기지 않은 지식 파일
//     KNOWLEDGE-FILE-ERROR <이유>              옮김 기록을 읽지 못했다(1)
//     KNOWLEDGE-PUBLIC-HIT, -NONE, -FAIL(1)    search 의 결과(lib/records/knowledge-public-search.ts)
//     KNOWLEDGE-PUBLIC-CONFIRMED 등, KNOWLEDGE-PUBLIC-REFUSED <이유>(1)  public 의 결과
//
// 종료 코드:
//     0  했다
//     1  하지 않았다. 뺀 후보, 비밀값, 층 밖의 값, 날짜나 조사에서, 실측 으로 시작하는 사실, 후보가 없다, 바꿀 수 없는 상태다,
//        승인 뒤 다시 묶기, 보내기 실패, 메인이 아니다, moved 의 폴더 밖 파일이나 없는 후보 id, 깨진 옮김 기록
//     2  사용법 오류. 빠진 칸, --criteria-checked 없음, 줄바꿈이나 사실 줄 구분자 " | " 가 든 입력,
//        moved 의 빠진 --file 이나 --id 와 --none 을 함께 주거나 둘 다 빠짐
//
// 옵션은 고유 접두로 줄여 쓸 수 있다(lib/args.ts).

import { existsSync, readFileSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { findSecret } from "../core/knowledge-secrets.ts"
import { textProblem } from "../core/knowledge.ts"
import { expandArgs } from "../lib/args.ts"
import { git } from "../lib/git.ts"
import { harvestRecordFile, markKnowledgeMoved, unmovedKnowledgeFilesOf } from "../lib/records/knowledge-harvest.ts"
import { addCandidate, bundleStep, configuredLayers, isOpen, knowledgeDir, scan, sendBundle, setStatus, writerOf } from "../lib/records/knowledge.ts"
import { orchDir } from "../lib/paths.ts"
import { confirmDraft, type ConfirmInput } from "../lib/records/knowledge-public-review.ts"
import { searchPublic } from "../lib/records/knowledge-public-search.ts"
import { guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { OPEN_MAIN_OPTIONS, openMainUsage, type OpenMainOptions } from "../lib/coordinator/open-main.ts"

const CRITERIA_RULES = ["몇 달 뒤에도 맞는다. 날짜가 붙은 조사 결과, 실측 수치, 지금 상태는 아니다.", "소스코드, 설정, 저장소 문서, 그 서비스의 위키로 알 수 없다."]

const USAGE = [
  "사용법: orch knowledge add --criteria-checked --layer 층 --topic 주제 --fact 사실 [--source 출처] [--repo-doc 경로 | --fix 쪽 경로] [--repo DIR]",
  "        orch knowledge list [--open] [--repo DIR]",
  "        orch knowledge set --id ID --status 뺌|넘김 --note 글 [--repo DIR]",
  "        orch knowledge bundle [--rebuild] [--repo DIR]",
  "        orch knowledge send --card <카드 id> (--version V | --chat --version V) [--direct] [--repo DIR]",
  "        orch knowledge send ... --open-main <사용자 답> [--agent claude|codex] [--model 이름] [--after-unknown <안내 시각>]",
  "        orch knowledge moved --file <from-workers/knowledge 아래 파일> (--id 후보 id[,...] | --none 이유) [--repo DIR]",
  "        orch knowledge harvest [--repo DIR]",
  "        orch knowledge search --topic 주제 [--repo DIR]",
  "        orch knowledge public --bundle 묶음 (--version V --confirm 확인 근거 [--by 역할] | --exclude 후보 id --reason 이유 | --edit 공개 문서 경로 --file 본문 파일) [--repo DIR]",
  "--criteria-checked 는 아래 두 조건을 확인했다는 표시다. 없으면 저장하지 않는다.",
  ...CRITERIA_RULES.map((rule) => `- ${rule}`),
  "--source 에는 링크, 메일 제목, 날짜가 적힌 담당자 확인을 적는다.",
  "사실은 12/17, 2026-12-17 같은 날짜나 조사에서, 실측 으로 시작하면 저장하지 않는다.",
  "이 업무를 하려면 알아야 하는 핵심 사실만 적는다. 설정과 소스코드로 알 수 있는 것, 공개 도구의 사용법과 오류, 한 번의 장애 대응이나 일회성 조치는 적지 않는다.",
  "출처가 실측이고 주제가 설정이나 명령이거나, 사실이 오류 코드나 HTTP 상태 코드이면 저장하되 KNOWLEDGE-SUSPECT 로 알린다.",
  "출처가 비면 보류로 남고 넘기지 않는다. 비밀값과 이메일 주소는 적지 않는다. 사람 이름 대신 역할을 쓴다.",
  "이 저장소 문서가 원본인 사실은 --repo-doc 에 그 문서 경로를 준다. 맥락 문서의 틀린 쪽은 --fix 에 그 쪽 경로를 주고 --fact 에 맞는 사실을 적는다.",
  "후보는 주 checkout 의 orch 루트에 쌓인다.",
  "뺌의 --note 가 이미 뺀 후보의 이유와 같으면 스킬 개선 후보를 하나 만든다. 비교는 references/knowledge-candidates.md 를 본다.",
].join("\n")

const OPTIONS = {
  "criteria-checked": { type: "boolean" },
  layer: { type: "string" },
  topic: { type: "string" },
  fact: { type: "string" },
  source: { type: "string" },
  "repo-doc": { type: "string" },
  fix: { type: "string" },
  open: { type: "boolean" },
  id: { type: "string" },
  status: { type: "string" },
  note: { type: "string" },
  repo: { type: "string" },
  rebuild: { type: "boolean" },
  card: { type: "string" },
  version: { type: "string" },
  chat: { type: "boolean" },
  direct: { type: "boolean" },
  run: { type: "string" },
  file: { type: "string" },
  none: { type: "string" },
  bundle: { type: "string" },
  confirm: { type: "string" },
  by: { type: "string" },
  exclude: { type: "string" },
  reason: { type: "string" },
  edit: { type: "string" },
  ...MAIN_GUARD_OPTIONS,
  ...OPEN_MAIN_OPTIONS,
  help: { type: "boolean", short: "h" },
} as const

type Values = OpenMainOptions & {
  "criteria-checked"?: boolean
  layer?: string
  topic?: string
  fact?: string
  source?: string
  "repo-doc"?: string
  fix?: string
  open?: boolean
  id?: string
  status?: string
  note?: string
  repo?: string
  rebuild?: boolean
  card?: string
  version?: string
  chat?: boolean
  direct?: boolean
  run?: string
  file?: string
  none?: string
  bundle?: string
  confirm?: string
  by?: string
  exclude?: string
  reason?: string
  edit?: string
  "not-main"?: string
  help?: boolean
}

class Usage extends Error {}

function out(line: string): void {
  process.stdout.write(`${line}\n`)
}

function warn(line: string): void {
  process.stderr.write(`knowledge: ${line}\n`)
}

// 칸 이름과 입력 값. 줄바꿈과 구분자는 사용법 오류다
function checked(fields: ReadonlyArray<[string, string | undefined]>): void {
  for (const [name, value] of fields) {
    if (value === undefined) continue
    const problem = textProblem(value)
    if (problem) throw new Usage(`${name} 칸에 ${problem}. 한 줄로 고쳐 적는다`)
  }
}

// 비밀값이 든 첫 칸. 값은 내지 않는다
function secretIn(fields: ReadonlyArray<[string, string | undefined]>): [string, string] | null {
  for (const [name, value] of fields) {
    if (value === undefined) continue
    const found = findSecret(value)
    if (found) return [name, found]
  }
  return null
}

const SEARCH_TIMEOUT_MS = 1000
const SKILL_DOCS = [":(glob)**/skills/**/*.md", ":(glob)**/export-only-skills/**/*.md"]

function claudeBundles(config: string): string[] {
  try {
    const plugins = JSON.parse(readFileSync(join(config, "plugins", "installed_plugins.json"), "utf8")).plugins ?? {}
    const cache = join(config, "plugins", "cache")
    const sharedCache = join(homedir(), ".claude", "plugins", "cache")
    const paths = Object.values(plugins).flatMap((rows) => (Array.isArray(rows) ? rows : []))
    return [
      ...new Set(
        paths.flatMap((row) => {
          if (typeof row?.installPath !== "string" || !isAbsolute(row.installPath)) return []
          const bundle = resolve(row.installPath)
          return [cache, sharedCache].some((root) => bundle.startsWith(root + sep)) ? [bundle] : []
        }),
      ),
    ]
  } catch {
    return []
  }
}

function matchingDocuments(repo: string, fact: string): string[] {
  const claude = resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"))
  const codex = resolve(process.env.CODEX_HOME || join(homedir(), ".codex"), "plugins", "cache")
  const search = (dir: string, patterns: string[], timeoutMs: number, extra: string[] = []) => {
    const found = git(dir, ["grep", ...extra, "-z", "-l", "-F", "-e", fact, "--", ...patterns], { timeoutMs, killSignal: "SIGKILL" })
    return found.code === 0
      ? found.stdout
          .split("\0")
          .filter(Boolean)
          .map((file) => resolve(dir, file))
      : []
  }
  const paths = search(repo, [":(top,glob)**/*.md"], SEARCH_TIMEOUT_MS)
  const claudeUntil = performance.now() + SEARCH_TIMEOUT_MS
  for (const bundle of claudeBundles(claude)) {
    const left = Math.floor(claudeUntil - performance.now())
    if (left <= 0) break
    paths.push(...search(bundle, SKILL_DOCS, left, ["--no-index"]))
  }
  paths.push(...search(codex, SKILL_DOCS, SEARCH_TIMEOUT_MS, ["--no-index"]))
  return paths
}

// 사실 앞이 한 번의 조사 결과면 지식 후보가 아니다. 가운데에 있는 날짜와 실측은 보지 않는다.
function factRefusal(fact: string): string | null {
  if (/^(?:\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2})(?!\d)/.test(fact)) return "날짜"
  if (fact.startsWith("조사에서")) return "조사에서"
  if (fact.startsWith("실측")) return "실측"
  return null
}

const SETTING_TOPIC = /설정|config|명령|옵션|사용법/i
const ERROR_CODE = /(?:HTTP\s*[45]\d{2})|(?:오류|에러|error|status)\s*(?:코드|code)|(?:^|[\s(])[45]\d{2}(?=$|[\s).,])/i
const ERROR_WORD = /오류|에러|한도|거절|실패|응답|error|HTTP/i

// 업무 지식이 아니라 설정, 도구 사용법, 오류 확인일 가능성이 큰 후보를 알린다. 저장은 막지 않는다.
function suspectKinds(topic: string, fact: string, source: string): string[] {
  const kinds: string[] = []
  if (source.startsWith("실측") && SETTING_TOPIC.test(topic)) kinds.push("설정명령")
  const text = `${topic} ${fact}`
  if (ERROR_CODE.test(text) && ERROR_WORD.test(text)) kinds.push("오류코드")
  return kinds
}

function add(repo: string, values: Values): number {
  const required: Array<[string, string | undefined]> = [
    ["층", values.layer],
    ["주제", values.topic],
    ["사실", values.fact],
  ]
  for (const [name, value] of required) {
    if (value === undefined || value.trim() === "") {
      out(`KNOWLEDGE-MISSING ${name}`)
      throw new Usage(`${name} 칸이 비었다`)
    }
  }
  const layer = (values.layer as string).trim()
  const topic = (values.topic as string).trim()
  const fact = (values.fact as string).trim()
  if (values["criteria-checked"] !== true) {
    out("KNOWLEDGE-UNCHECKED")
    throw new Usage("--criteria-checked 가 없다. 위 두 조건을 확인한 뒤에 붙인다")
  }
  const source = (values.source ?? "").trim()
  const repoDoc = values["repo-doc"]?.trim()
  if (repoDoc !== undefined && repoDoc === "") throw new Usage("--repo-doc 에는 원본 문서 경로를 준다")
  const fix = values.fix?.trim()
  if (fix !== undefined && fix === "") throw new Usage("--fix 에는 고칠 쪽 경로를 준다")
  if (fix !== undefined && repoDoc !== undefined) throw new Usage("--repo-doc 과 --fix 는 함께 주지 않는다")
  const fields: Array<[string, string | undefined]> = [
    ["층", layer],
    ["주제", topic],
    ["사실", fact],
    ["출처", source],
    ["원본 문서", repoDoc],
    ["고칠 쪽", fix],
  ]
  checked(fields)
  const refusal = factRefusal(fact)
  if (refusal) {
    out(`KNOWLEDGE-REFUSED ${refusal}`)
    warn("사실은 날짜로 시작하거나 조사에서, 실측으로 시작하면 저장하지 않는다. 한 번의 조사 결과와 실측은 지식 후보가 아니다")
    return 1
  }
  const secret = secretIn(fields)
  if (secret) {
    out(`KNOWLEDGE-SECRET ${secret[0]} ${secret[1]}`)
    warn(`${secret[0]} 칸에 비밀값이나 이메일 꼴이 있어 적지 않았다. 그 값을 빼거나 역할로 바꿔 다시 적는다`)
    return 1
  }
  const layers = configuredLayers(repo, warn)
  if (layers !== null && !layers.includes(layer)) {
    out(`KNOWLEDGE-LAYER ${layer} ${layers.join(",")}`)
    warn(`층은 설정 knowledge.layers 가운데 하나다`)
    return 1
  }
  const result = addCandidate(repo, {
    layer,
    topic,
    fact,
    source,
    kind: repoDoc !== undefined ? "저장소 문서" : fix !== undefined ? "기존 쪽 고침" : "새 사실",
    repoDoc,
    fix,
    from: writerOf(repo),
  })
  if (result.action === "dropped") {
    out(`KNOWLEDGE-DROPPED ${result.id} ${result.reason}`)
    return 1
  }
  out(`KNOWLEDGE-${result.action === "added" ? "ADDED" : "MERGED"} ${result.id} ${result.status}`)
  for (const file of matchingDocuments(repo, fact)) process.stderr.write(`KNOWLEDGE-DOCUMENT-MATCH ${JSON.stringify(file)}\n`)
  for (const kind of suspectKinds(topic, fact, source)) {
    process.stderr.write(`KNOWLEDGE-SUSPECT ${kind}\n`)
    warn(
      kind === "설정명령"
        ? "실측으로 확인한 설정이나 명령은 업무 판단에 쓰는 지식이 아닐 수 있다. 설정과 소스코드로 알 수 있으면 후보에서 뺀다"
        : "오류 코드나 상태 코드는 그 도구의 스킬 개선 후보일 수 있다. 업무 판단에 쓰는 사실인지 확인한다",
    )
  }
  if (result.status === "보류") warn("출처가 없어 보류로 남겼다. 출처를 찾으면 같은 층과 주제로 --source 를 주어 다시 적는다")
  return 0
}

function list(repo: string, values: Values): number {
  const found = scan(knowledgeDir(repo))
  for (const file of found.broken) warn(`머리를 읽지 못한 파일을 건너뛴다: ${file}`)
  for (const c of found.candidates) {
    if (values.open && !isOpen(c)) continue
    out([c.id, c.values["종류"] ?? "", c.values["층"] ?? "", c.values["상태"] ?? "", c.values["주제"] ?? ""].join("\t"))
  }
  return 0
}

function set(repo: string, values: Values): number {
  const id = values.id?.trim()
  if (!id) throw new Usage("--id 를 준다")
  const status = values.status?.trim()
  if (status !== "뺌" && status !== "넘김") throw new Usage(`--status 는 뺌이나 넘김이다: ${status ?? ""}`)
  const note = values.note?.trim()
  if (!note) throw new Usage("--note 에 이유나 PR 주소를 준다")
  checked([["메모", note]])
  const secret = secretIn([["메모", note]])
  if (secret) {
    out(`KNOWLEDGE-SECRET ${secret[0]} ${secret[1]}`)
    return 1
  }
  const result = setStatus(repo, id, status, note)
  if (!result.ok) {
    warn(result.reason)
    return 1
  }
  out(`KNOWLEDGE-SET ${result.id} ${result.value}`)
  if (result.criteria) process.stderr.write(`KNOWLEDGE-CRITERIA ${result.criteria}\n`)
  return 0
}

function bundle(repo: string, values: Values): number {
  const guard = guardWrite(repo, "knowledge bundle", values["not-main"])
  if (guard.code !== 0) return guard.code
  return bundleStep(repo, { mode: "explicit", rebuild: values.rebuild === true, warn })
}

async function send(repo: string, values: Values): Promise<number> {
  const card = values.card?.trim()
  if (!card) throw new Usage("--card 에 지식 묶음 카드 id 를 준다")
  if (values.chat !== true && values.version === undefined) throw new Usage("--version 또는 --chat --version 을 준다")
  const version = values.version === undefined ? undefined : Number(values.version)
  if (version !== undefined && (!/^\d+$/.test(values.version ?? "") || !Number.isSafeInteger(version) || version < 1)) throw new Usage("--version 은 양의 정수다")
  const run = values.run?.trim()
  if (!run) {
    warn("지금 Run 을 찾지 못했다. --run 을 준다")
    return 1
  }
  const guard = guardWrite(repo, "knowledge send", values["not-main"])
  if (guard.code !== 0) return guard.code
  const code = await sendBundle(repo, { card, version, chat: values.chat === true, direct: values.direct === true, run, openMain: values, notMain: values["not-main"], warn })
  if (code === 2) throw new Usage("카드 id 나 승인 인자를 확인한다")
  return code
}

function moved(repo: string, values: Values): number {
  const file = values.file?.trim()
  if (!file) throw new Usage("--file 에 from-workers/knowledge 아래 파일 경로를 준다")
  const ids = (values.id ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id !== "")
  const none = values.none?.trim()
  if (ids.length > 0 === (none !== undefined && none !== "")) throw new Usage("--id 와 --none 가운데 하나를 준다")
  if (none) {
    checked([["이유", none]])
    const secret = secretIn([["이유", none]])
    if (secret) {
      out(`KNOWLEDGE-SECRET ${secret[0]} ${secret[1]}`)
      return 1
    }
  }
  const result = markKnowledgeMoved(repo, file, { ids, none: none || null })
  if (!result.ok) {
    out(`KNOWLEDGE-MOVE-REFUSED ${result.reason}`)
    return 1
  }
  out(`KNOWLEDGE-MOVED ${result.rel} ${result.sha256.slice(0, 8)}`)
  return 0
}

function harvest(repo: string): number {
  let files: string[]
  try {
    files = unmovedKnowledgeFilesOf(repo)
  } catch (e) {
    out(`KNOWLEDGE-FILE-ERROR ${(e as Error).message.replace(/\s+/g, " ")}`)
    warn(`옮김 기록(${harvestRecordFile(orchDir(repo))})을 고치거나 지운 뒤 다시 부른다`)
    return 1
  }
  for (const file of files) out(`KNOWLEDGE-FILE ${file}`)
  return 0
}

// 머지된 공개 지식 문서를 주제로 찾는다(lib/records/knowledge-public-search.ts)
function search(repo: string, values: Values): number {
  const topic = values.topic?.trim()
  if (!topic) throw new Usage("search 는 --topic 이 필요하다")
  const got = searchPublic(repo, topic, warn)
  for (const line of got.lines) out(line)
  return got.code
}

// 받는 쪽 공개 원고의 사람 확인, 후보 제외, 본문 고침(lib/records/knowledge-public-review.ts 의 confirmDraft)
function publicDraft(repo: string, values: Values): number {
  const short = values.bundle?.trim()
  if (!short) throw new Usage("public 은 --bundle 이 필요하다")
  const modes = [values.confirm, values.exclude, values.edit].filter((v) => v !== undefined)
  if (modes.length !== 1) throw new Usage("public 은 --confirm, --exclude, --edit 가운데 하나만 준다")
  let input: ConfirmInput
  if (values.confirm !== undefined) {
    const version = Number(values.version)
    if (!Number.isInteger(version) || version < 1) throw new Usage("--confirm 은 확인한 원고 버전 --version 이 필요하다")
    input = { by: values.by?.trim() || "받는 메인 확인 담당", note: values.confirm, version }
  } else if (values.exclude !== undefined) {
    if (!values.reason?.trim()) throw new Usage("--exclude 는 --reason 이 필요하다")
    input = { exclude: values.exclude, reason: values.reason }
  } else {
    if (!values.file) throw new Usage("--edit 는 --file 이 필요하다")
    input = { edit: values.edit!, text: readFileSync(resolve(values.file), "utf8") }
  }
  const done = confirmDraft(repo, short, input, new Date().toISOString())
  if (!done.ok) {
    out(`KNOWLEDGE-PUBLIC-REFUSED ${done.reason}`)
    return 1
  }
  out(done.line)
  return 0
}

export async function main(argv: string[]): Promise<number> {
  let parsed
  try {
    parsed = parseArgs({
      args: expandArgs(argv, OPTIONS, ["layer", "topic", "fact", "source", "repo-doc", "fix", "note", "none", "confirm", "reason", "open-main"]),
      options: OPTIONS,
      allowPositionals: true,
    })
  } catch (e) {
    process.stderr.write(`${USAGE}\nknowledge: ${(e as Error).message}\n`)
    return 2
  }
  const values = parsed.values as Values
  if (values.help) {
    out(USAGE)
    return 0
  }
  const [command, ...rest] = parsed.positionals
  if (!["add", "list", "set", "bundle", "send", "moved", "harvest", "search", "public"].includes(command ?? "") || rest.length > 0) {
    process.stderr.write(`${USAGE}\nknowledge: 명령은 add, list, set, bundle, send, moved, harvest, search, public 가운데 하나다\n`)
    return 2
  }
  const repo = values.repo ?? process.cwd()
  try {
    const opening = openMainUsage(values, command === "send" && values.direct !== true)
    if (opening) throw new Usage(opening)
    if (command === "add") return add(repo, values)
    if (command === "list") return list(repo, values)
    if (command === "bundle") return bundle(repo, values)
    if (command === "send") return await send(repo, values)
    if (command === "moved") return moved(repo, values)
    if (command === "harvest") return harvest(repo)
    if (command === "search") return search(repo, values)
    if (command === "public") return publicDraft(repo, values)
    return set(repo, values)
  } catch (e) {
    if (e instanceof Usage) {
      process.stderr.write(`${USAGE}\nknowledge: ${e.message}\n`)
      return 2
    }
    throw e
  }
}

// 테스트는 main 을 함수로 부른다. 직접 실행할 때만 스스로 부른다
if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2))
}
