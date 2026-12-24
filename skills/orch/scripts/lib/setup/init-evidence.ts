// orch init 의 근거 수집. Git 이 추적하는 파일 몇 종류, origin 기본 브랜치, GitHub 저장소 규칙의 필수 체크를 읽는다.
// 읽은 명령은 후보 문자열일 뿐이고 실행하지 않는다. 환경 파일과 인증 정보는 읽지 않는다.
// GitHub 조회는 lib/github/gh.ts 의 gh() 대신 gh 를 직접 부른다. gh() 의 호출 캐시는 orch 루트 아래 state/ 에 기록을 남겨,
// 아직 orch 를 쓰지 않은 저장소에서 제안만 봐도 .orch/ 가 생기기 때문이다. 이름 목록 해석은 gh.ts 의 규칙을 그대로 쓴다.
import { readFileSync } from "node:fs"
import { join, posix } from "node:path"
import { lineKinds } from "../../../../../modules/kit/code-fence.ts"
import { fingerprint } from "../../core/init.ts"
import type { ChecksLookup, Evidence, Source, Workflow } from "../../core/init.ts"
import { isObject } from "../../core/json.ts"
import { readConfigFile } from "../config.ts"
import type { Config } from "../config.ts"
import { ghBin, parseNames, RULES_JQ, rulesPlanLimited } from "../github/gh.ts"
import { defaultBase, git, mainCheckout } from "../git.ts"
import { parseRemote, repoIdentity } from "../distribution/multi-mac-policy.ts"
import { orchDir, pathOf } from "../paths.ts"
import { run } from "../proc.ts"
import { commonFile, commonState, readMaybe, trackedFiles } from "../spec/common-document.ts"

// doctor 는 이 모듈을 늦게 불러 추적 파일을 읽는다
export { trackedFiles }

const GUIDES = ["CONTRIBUTING.md", "docs/contributing.md", "docs/CONTRIBUTING.md", ".github/CONTRIBUTING.md"]
const SCRIPT_NAMES = ["test", "check", "verify", "build"]
const TEST_WORD = /\b(?:test|tests|check|verify|build|lint)\b/

function readText(top: string, file: string): string | null {
  try {
    return readFileSync(join(top, file), "utf8")
  } catch {
    return null
  }
}

function within(dir: string, command: string): string {
  return dir === "." ? command : `cd ${dir} && ${command}`
}

function add(list: Source[], value: string, evidence: string): void {
  const found = list.find((s) => s.value === value)
  if (found) {
    if (!found.evidence.includes(evidence)) found.evidence.push(evidence)
  } else list.push({ value, evidence: [evidence] })
}

// 빌드 설정 파일에서 읽은 명령 후보. 모듈 폴더마다 따로 낸다
function manifestCommands(top: string, files: string[], out: Source[]): void {
  const set = new Set(files)
  for (const file of files.filter((f) => posix.basename(f) === "package.json")) {
    let scripts: unknown
    try {
      scripts = (JSON.parse(readText(top, file) ?? "{}") as { scripts?: unknown }).scripts
    } catch {
      continue
    }
    if (!isObject(scripts)) continue
    const dir = posix.dirname(file)
    const near = (name: string) => set.has(dir === "." ? name : `${dir}/${name}`)
    const runner = near("pnpm-lock.yaml") ? "pnpm" : near("yarn.lock") ? "yarn" : near("bun.lock") || near("bun.lockb") ? "bun" : "npm"
    for (const name of SCRIPT_NAMES) {
      if (typeof scripts[name] !== "string") continue
      const command = runner === "npm" && name === "test" ? "npm test" : runner === "yarn" ? `yarn ${name}` : `${runner} run ${name}`
      add(out, within(dir, command), `${file} 의 scripts.${name}`)
    }
  }
  // Gradle 은 래퍼나 settings 파일이 있는 폴더가 빌드 단위다. 둘 다 없으면 위에 build 파일이 없는 build 파일의 폴더다
  const gradleDirs = new Set(files.filter((f) => /^(?:gradlew|settings\.gradle(?:\.kts)?)$/.test(posix.basename(f))).map((f) => posix.dirname(f)))
  if (gradleDirs.size === 0) {
    const builds = files.filter((f) => /^build\.gradle(?:\.kts)?$/.test(posix.basename(f))).map((f) => posix.dirname(f))
    for (const dir of builds) if (!builds.some((other) => other !== dir && (other === "." || dir.startsWith(`${other}/`)))) gradleDirs.add(dir)
  }
  for (const dir of [...gradleDirs].sort()) {
    const wrapper = set.has(dir === "." ? "gradlew" : `${dir}/gradlew`)
    add(out, within(dir, `${wrapper ? "./gradlew" : "gradle"} build`), dir === "." ? "Gradle 빌드(저장소 루트)" : `Gradle 빌드(${dir})`)
  }
  for (const file of files.filter((f) => posix.basename(f) === "pom.xml")) {
    const dir = posix.dirname(file)
    // 상위 폴더에 pom.xml 이 있으면 그 모듈은 상위 빌드가 돈다
    if (files.some((f) => posix.basename(f) === "pom.xml" && f !== file && (posix.dirname(f) === "." || dir.startsWith(`${posix.dirname(f)}/`)))) continue
    const wrapper = set.has(dir === "." ? "mvnw" : `${dir}/mvnw`)
    add(out, within(dir, `${wrapper ? "./mvnw" : "mvn"} test`), file)
  }
  for (const file of files.filter((f) => posix.basename(f) === "Makefile")) {
    const text = readText(top, file) ?? ""
    for (const target of ["test", "check"]) if (new RegExp(`^${target}\\s*:`, "m").test(text)) add(out, within(posix.dirname(file), `make ${target}`), `${file} 의 ${target} 대상`)
  }
}

// 기여 안내의 코드 블록에서 테스트나 빌드로 보이는 줄
function guideCommands(top: string, files: string[], out: Source[]): void {
  for (const file of GUIDES.filter((f) => files.includes(f))) {
    const lines = (readText(top, file) ?? "").split("\n")
    const kinds = lineKinds(lines)
    for (const [at, line] of lines.entries()) {
      if (kinds[at] !== "code") continue
      // 줄 끝 설명 주석은 명령이 아니다
      const text = line
        .trim()
        .replace(/^\$\s+/, "")
        .replace(/\s+#\s.*$/, "")
      if (text && !text.startsWith("#") && TEST_WORD.test(text)) add(out, text, file)
    }
  }
}

// YAML 한 줄 값에서 줄 끝 주석을 뗀다. 따옴표 안의 # 은 값이다
function uncomment(text: string): string {
  const quoted = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')\s*(?:#.*)?$/.exec(text)
  return quoted ? quoted[1] : text.replace(/(?:^|\s+)#.*$/, "")
}

// YAML 한 줄 값의 따옴표를 벗긴다. 따옴표가 없으면 그대로다
function unquote(text: string): string {
  if (/^'.*'$/.test(text)) return text.slice(1, -1).replaceAll("''", "'")
  if (!/^".*"$/.test(text)) return text
  try {
    return String(JSON.parse(text))
  } catch {
    return text.slice(1, -1)
  }
}

// 워크플로의 job 이름(체크 이름 후보)과 run 단계의 명령
export function readWorkflow(file: string, text: string): { flow: Workflow; runs: string[] } {
  const lines = text.split(/\r?\n/)
  const jobs: string[] = []
  const runs: string[] = []
  let inJobs = false
  // job id 와 그 아래 키의 들여쓰기. 파일마다 달라 처음 나온 줄에서 정한다
  let idIndent: number | null = null
  let keyIndent: number | null = null
  let job: { id: string; name: string | null } | null = null
  // 행렬 값으로 이름이 정해지는 job 은 체크 이름을 미리 알 수 없어 id 를 낸다
  const flush = () => {
    if (job) jobs.push(job.name && !job.name.includes("${{") ? job.name : job.id)
    job = null
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^jobs:\s*(?:#.*)?$/.test(line)) {
      inJobs = true
      continue
    }
    // 맨 앞 칸의 주석은 jobs 를 끝내지 않는다
    if (/^\s*(?:#.*)?$/.test(line)) continue
    if (/^\S/.test(line)) {
      flush()
      inJobs = false
      continue
    }
    if (!inJobs) continue
    const depth = line.search(/\S/)
    idIndent ??= depth
    const id = depth === idIndent ? /^\s*([\w-]+):(?:\s+[&!]\S+)*\s*(?:#.*)?$/.exec(line) : null
    if (id) {
      flush()
      job = { id: id[1], name: null }
      keyIndent = null
      continue
    }
    if (depth > idIndent) keyIndent ??= depth
    const name = depth === keyIndent ? /^\s*name:\s*(.+?)\s*$/.exec(line) : null
    if (name && job) job.name = unquote(uncomment(name[1]))
    const step = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(line)
    if (!step) continue
    const head = uncomment(step[2].trim())
    if (head && !/^[|>][-+\d]*$/.test(head)) {
      runs.push(unquote(head))
      continue
    }
    const indent = step[1].length
    const body: string[] = []
    for (let j = i + 1; j < lines.length && (lines[j].trim() === "" || lines[j].search(/\S/) > indent); j++) if (lines[j].trim() && !lines[j].trim().startsWith("#")) body.push(lines[j].trim())
    if (head) runs.push(...body)
    // 값을 다음 줄에 적은 명령은 여러 줄이어도 한 값이다. defaults 의 run: 아래는 설정이라 명령이 아니다
    else if (body.length > 0 && !/^(?:shell|working-directory):/.test(body[0])) runs.push(unquote(body.map(uncomment).join(" ")))
  }
  flush()
  const review = /review/i.test(file) || jobs.some((j) => /review/i.test(j)) || /claude-code-action|coderabbit/i.test(text)
  return { flow: { file, jobs, review }, runs }
}

// GitHub 저장소 규칙의 필수 체크. 요금제 제한은 따로 돌려준다
export function readRuleChecks(top: string, host: string, slug: string, base: string): ChecksLookup {
  const path = `repos/${slug}/rules/branches/${base}`
  const done = run([ghBin(), "api", "--hostname", host, path, "--jq", RULES_JQ], { cwd: top, timeoutMs: 30_000 })
  if (done.code === 0) {
    try {
      return { kind: "found", names: parseNames(done.stdout.trim()), base }
    } catch (e) {
      return { kind: "failed", error: `gh api ${path} 의 출력을 읽지 못했다: ${(e as Error).message}` }
    }
  }
  if (rulesPlanLimited(done.stderr)) return { kind: "plan-limited", base }
  return { kind: "failed", error: `gh api ${path} 가 종료 코드 ${done.code} 로 끝났다: ${(done.stderr || done.stdout).trim().split("\n")[0]}` }
}

// 저장소 파일의 자리. 설정에 오류가 있어도 제안을 내야 해서 검사 없이 읽은 값으로 정한다
export function specCommonPath(repo: string): string {
  const raw = readConfigFile(repo).value
  return commonFile(repo, (isObject(raw) && isObject(raw.finish) ? { finish: raw.finish } : {}) as Config)
}

// 두 파일의 지금 지문. 제안과 적용이 같은 규칙으로 잰다
export function stateOf(repo: string): { config: string; spec: string } {
  const read = (file: string) => {
    try {
      return readFileSync(file, "utf8")
    } catch {
      return null
    }
  }
  return { config: fingerprint(read(pathOf("config", repo))), spec: fingerprint(read(specCommonPath(repo))) }
}

export function gatherEvidence(dir: string): Evidence {
  const shown = git(dir, ["rev-parse", "--show-toplevel"])
  if (shown.code !== 0) throw new Error(`Git 저장소가 아니다: ${dir}`)
  const top = shown.stdout.trim()
  const repo = mainCheckout(top)
  const read = readConfigFile(repo)
  const config = read.error ? { exists: true, error: read.error } : { exists: read.exists, raw: read.exists ? read.value : {} }
  const files = trackedFiles(top)
  const commands: Source[] = []
  guideCommands(top, files, commands)
  manifestCommands(top, files, commands)
  const workflows: Workflow[] = []
  for (const file of files.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f))) {
    const { flow, runs } = readWorkflow(file, readText(top, file) ?? "")
    workflows.push(flow)
    for (const line of runs) if (TEST_WORD.test(line) && !/\$\{\{/.test(line)) add(commands, line, file)
  }
  const originBase = defaultBase(top)
  const finish = isObject(config.raw) && isObject(config.raw.finish) ? config.raw.finish : {}
  const base = originBase ?? (typeof finish.base_branch === "string" ? finish.base_branch : null)
  const url = git(top, ["remote", "get-url", "origin"]).stdout.trim()
  const parsed = url ? parseRemote(url) : null
  let checks: ChecksLookup
  if (!parsed) checks = { kind: "failed", error: "origin 원격 주소를 읽지 못했다" }
  else if (!base) checks = { kind: "failed", error: "기준 브랜치를 몰라 규칙을 조회하지 못했다" }
  else {
    const host = typeof finish.gh_host === "string" && finish.gh_host ? finish.gh_host : parsed.host.includes(".") ? parsed.host : repoIdentity(top) ? "github.com" : parsed.host
    checks = readRuleChecks(top, host, parsed.repo, base)
  }
  const worker = isObject(config.raw) && isObject(config.raw.worker) ? config.raw.worker : {}
  const common = isObject(worker.common) ? worker.common : {}
  const spec = { state: commonState(readMaybe(specCommonPath(repo))), command: typeof common.verify_command === "string" ? common.verify_command : null, format: common.format_command !== undefined }
  return { workdir: top, repo, orchRoot: orchDir(repo), config, originBase, checks, workflows, commands, spec, state: stateOf(repo) }
}
