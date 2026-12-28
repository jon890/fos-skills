// 출근한 동안 지시서를 어디서 시작할지의 판정과, 회사 저장소가 어떤 표시로도 클라우드로 가지 않는지를 본다. 대기 목록에서의 동작은 loop/steps/launch-queue-work.spec.ts 가 본다.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { CLOUD_ACCOUNT } from "../../../tests/fixtures/cloud-accounts.ts"
import { cloudSpec, cloudWorld, type CloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { test } from "../../../tests/helpers/lock-test.ts"
import { moveFolder, moveFolderBack } from "../../../tests/helpers/moved-folder.ts"
import { main as configCommand } from "../../config/orch-config.ts"
import { changeWorkMode } from "../machine/work-mode.ts"
import type { RunResult } from "../proc.ts"
import { remoteAnswer, sshAnswer } from "../../../tests/helpers/ssh-answer.ts"
import { ownMark } from "../spec/common-document.ts"
import { readSpecFrontmatter, specMeta, verificationChoiceNotice } from "../spec/spec-frontmatter.ts"
import { cloudEnabled, cloudOnlyProblem, cloudRepo, cloudVerdict, codexEnabled, codexVerdict } from "./gate.ts"
import { cloudOff, cloudRefusal } from "./records.ts"
import { macOnly, sendRefusal, workPlace } from "./work-place.ts"

const HOUR = 3_600_000
const answer = (stdout = "", code = 0): RunResult => ({ code, stdout, stderr: "", timedOut: false })

let world: CloudWorld
let remotes: Record<string, string> | null

beforeEach(() => {
  world = cloudWorld()
  remotes = { origin: "git@github.com:octo/app.git" }
  world.extra = (argv) => {
    const other = sshAnswer(argv)
    if (other) return other
    if (argv.includes("remote")) return remotes === null ? answer("", 128) : remoteAnswer(argv, remotes)
    return argv.includes("symbolic-ref") ? answer("origin/main\n") : null
  }
  machine()
  common([])
})
afterEach(() => world.close())

const machine = (work: unknown = { hosts: ["git.example.com"] }) =>
  world.machine({ cloud: { account: CLOUD_ACCOUNT, codex: { repos: { "octo/app": { env: "env_1", account: "system-default" } } } }, work })

const turnOn = () => changeWorkMode(() => ({ mode: { at: world.now, until: world.now + HOUR, repo: world.repo }, result: null }))
const company = () => void (remotes = { origin: "https://github.com/octo/app.git", upstream: "https://git.example.com/team/app.git" })

const place = (lines: string[] = [], body = "") => {
  const file = cloudSpec(world.repo, "a", { lines, body })
  return world.run(() => workPlace(world.repo, file, readSpecFrontmatter(readFileSync(file, "utf8")), world.now))
}

const reasonOf = (found: ReturnType<typeof place>) => (found && !found.cloud ? found.reason : JSON.stringify(found))

test("켜져 있는 동안 cloud 칸이 없는 지시서는 클라우드다. 켜지 않았거나 시각이 지났거나 목록이 비면 판정하지 않는다", () => {
  assert.equal(place(), null, "켜지 않았다")
  turnOn()
  const found = place()
  assert.deepEqual(found && found.cloud && [found.at, found.auto], [world.now, true])
  machine({})
  assert.equal(place(), null, "회사 저장소를 알 수 없다")
  machine()
  world.now += HOUR
  assert.equal(place(), null, "꺼질 시각이 지났다")
})

test("맥에서만 되는 일과, 맡길 수 없는 지시서는 막지 않고 이유와 함께 맥으로 보낸다", () => {
  turnOn()
  assert.match(reasonOf(place(["cloud: false"])), /cloud: false/)
  assert.match(reasonOf(place(["permissions: [ push ]"])), /pr-create 가 없다/)
  assert.match(reasonOf(place(["reserve: { requests: [ { kind: adr, module: docs, name: new-rule } ] }"])), /번호 예약/)
  assert.match(reasonOf(place([], "- `~/.config/app.json` 을 읽어 비교한다.\n")), /클라우드 세션에 없는 경로 ~\/\.config\/app\.json 가 있어/)
  assert.match(reasonOf(place([], "- `.orch/notes.md` 를 읽어 비교한다.\n")), /없는 경로 \.orch\/notes\.md 가 있어/)
  assert.match(reasonOf(place([], `- 참고:${world.repo}/.orch/data/x.json\n`)), /없는 경로 \.orch\/data\/x\.json/)
  assert.match(reasonOf(place([], "- PR 을 둘로 나눈다.\n")), /PR 여럿/)
  assert.equal(place([], "- 브라우저에서 보이는 글을 고친다. 로컬 DB 이름을 문서에 적는다.\n")?.cloud, true, "낱말로 짐작하지 않는다")
  const explicit = place(["cloud: true"])
  assert.deepEqual(explicit && explicit.cloud && explicit.auto, false)
})

// 처음 읽을 문서를 설정으로 정하고 저장소의 규칙을 더 적은 공통 지시서
const common = (rules: string[], readFirst?: string) => {
  world.config({ cloud: { enabled: true }, ...(readFirst ? { worker: { common: { read_first: readFirst } } } : {}) })
  writeFileSync(join(world.repo, "spec-common.md"), [ownMark(), "", "# 공통", "", "## 이 저장소의 규칙", "", ...rules, ""].join("\n"))
}

const enableCodex = () => {
  const file = join(world.repo, ".orch/config.json")
  const config = JSON.parse(readFileSync(file, "utf8"))
  writeFileSync(file, JSON.stringify({ ...config, cloud: { enabled: true, codex: { enabled: true } } }))
}

const CODEX = "worker: { agent: codex, model: gpt-5.5, effort: medium, row: small-fix, reason: 작은 변경 }"

test("설정이 먼저 읽을 문서에 홈 폴더의 것을 더한 저장소의 보통 작업도 클라우드로 간다. 사람이 적은 규칙이 가리키면 맥이다", () => {
  const readFirst = "`AGENTS.md`, `README.md`, `~/.claude/references/a.md`"
  common([`- 검사 방법은 \`${world.repo}/docs/checks.md\` 를 따른다.`], readFirst)
  enableCodex()
  turnOn()
  for (const lines of [[], [CODEX]]) assert.equal(place(lines)?.cloud, true, reasonOf(place(lines)))
  for (const rule of ["- 먼저 `AGENTS.md`, `~/.claude/references/a.md` 를 읽는다.", `- 검증은 \`${world.repo}/.orch/overlay.md\` 를 따른다.`]) {
    common([rule], readFirst)
    assert.match(reasonOf(place()), /클라우드 세션에 없는 경로/)
  }
})

test("보낼 글에 홈 폴더의 경로가 남으면 지시서의 어느 칸이나 공통 지시서에서 왔든 맥으로 보낸다", () => {
  turnOn()
  common(["- 검사는 `~/tools/check.sh` 로 한다."])
  enableCodex()
  for (const lines of [[], [CODEX]]) assert.match(reasonOf(place(lines)), /없는 경로 ~\/tools\/check\.sh 가 있어/, String(lines))
  common([])
  assert.match(reasonOf(place(["merge: { draft: /Users/me/plan.md 를 먼저 본다 }"])), /\/Users\/me\/plan\.md/)
  assert.match(reasonOf(place(["common: spec-other.md"])), /공통 지시서: .*spec-other\.md/)
})

const metaOf = (file: string) => {
  const spec = readSpecFrontmatter(readFileSync(file, "utf8"))
  assert.ok(spec.format === "frontmatter")
  return spec.meta
}

test("고르는 데와 시작 직전의 확인은 원격을 읽지 않는다. 자리를 잡는 잠금 안과 틱마다 부른다", () => {
  turnOn()
  const file = cloudSpec(world.repo, "p", { lines: ["pr_base: release"] })
  const asked: string[] = []
  const answers = world.extra!
  world.extra = (argv, opts) => (asked.push(argv.join(" ")), answers(argv, opts))
  assert.equal(world.run(() => workPlace(world.repo, file, readSpecFrontmatter(readFileSync(file, "utf8")), world.now))?.cloud, true)
  assert.equal(
    world.run(() => sendRefusal(world.repo, file, { text: readFileSync(file, "utf8"), auto: true, meta: metaOf(file) }, world.now)),
    null,
  )
  assert.deepEqual(
    asked.filter((line) => /ls-remote|fetch/.test(line)),
    [],
  )
})

test("기다리는 사이 작업 폴더의 이름을 바꿨어도 옛 경로로 적힌 지시서를 읽는다", () => {
  mkdirSync(join(world.repo, ".orch/specs"), { recursive: true })
  const file = join(world.repo, ".orch/specs/a.md")
  const check = (text: string) =>
    world.run(() => [
      sendRefusal(world.repo, file, { text, auto: false, meta: { worker: { agent: "claude", model: "claude-opus-5-6", effort: "medium", row: "small-fix", reason: "작은 변경" } } }, world.now),
      macOnly(file),
    ])
  for (const [line, refusal, mac] of [
    ["cloud: only", null, false],
    ["cloud: false", "지시서에 cloud: false 가 있다", true],
  ] as const) {
    writeFileSync(file, readFileSync(cloudSpec(world.repo, "a", { lines: [line] })))
    const text = readFileSync(file, "utf8")
    moveFolder(world.repo)
    assert.deepEqual(check(text), [refusal, mac])
    moveFolderBack(world.repo)
  }
})

test("클라우드를 켜지 않은 저장소는 맥이고, Codex 클라우드를 켠 저장소의 Codex 지시서는 Codex 로 클라우드에서 시작한다", () => {
  turnOn()
  const codex = "worker: { agent: codex, model: gpt-5.5, effort: medium, row: small-fix, reason: 작은 변경 }"
  world.config({ cloud: { enabled: true, codex: { enabled: true } } })
  const own = place([codex])
  assert.deepEqual(own?.cloud && [own.auto, own.swap, own.advice], [true, undefined, undefined])
  const stage = ["loop: { spec: docs/features/pay/spec.md, stages: implementation 2/3 }", "permissions: [ push, pr-create, review-comment ]"]
  assert.equal(place([codex, ...stage])?.cloud, true, "구현 단계도 맡긴다")
  world.config({})
  assert.match(reasonOf(place()), /cloud\.enabled 가 꺼져/)
})

test("Codex 클라우드를 쓸 수 없는 저장소의 Codex 지시서는 일의 크기에 맞는 Claude 로 바꿔 클라우드에서 시작한다. 지시서 파일은 그대로다", () => {
  turnOn()
  const swapOf = (lines: string[], body = "") => {
    const found = place(lines, body)
    return found?.cloud ? found.swap && [found.swap.from.model, found.swap.to.model, found.swap.to.effort, found.swap.reason] : reasonOf(found)
  }
  const off = "이 저장소의 cloud.codex.enabled 가 꺼져 있다"
  assert.deepEqual(swapOf([CODEX]), ["gpt-5.5", "claude-sonnet-5-6", "high", `${off}. 할 일이 1개다`])
  assert.deepEqual(swapOf([CODEX], "- 고친다.\n".repeat(6)), ["gpt-5.5", "claude-opus-5-6", "high", `${off}. 할 일이 7개다`])
  assert.match(readFileSync(join(world.repo, "a.md"), "utf8"), /agent: codex, model: gpt-5\.5/)
  // Codex 에만 있는 제한은 바꿔 띄우는 Claude 에 적용하지 않는다
  assert.equal(place([CODEX, "merge: { draft: 다른 배포를 기다린다 }"])?.cloud, true)
  enableCodex()
  machine()
  assert.equal(swapOf([CODEX]), undefined, "Codex 클라우드를 쓸 수 있으면 바꾸지 않는다")
  world.machine({ cloud: { account: CLOUD_ACCOUNT }, work: { hosts: ["git.example.com"] } })
  assert.match(String(swapOf([CODEX])), /claude-sonnet-5-6,high,맥 설정 cloud\.codex\.repos 에/)
})

test("리뷰 지시서, 사용자가 에이전트를 정한 지시서, cloud: false 는 Claude 로 바꾸지 않고 맥에 둔다", () => {
  turnOn()
  assert.match(reasonOf(place([CODEX.replace("small-fix", "review")])), /cloud\.codex\.enabled 가 꺼져 있다\. 리뷰와 검증은/)
  assert.match(reasonOf(place([CODEX.replace(" }", ", outside: 사용자가 정했다 }")])), /worker\.outside/)
  assert.equal(reasonOf(place([CODEX, "cloud: false"])), "지시서에 cloud: false 가 있다")
})

test("Claude 지시서의 모델은 바꾸지 않고 기준과 다를 때만 권장 모델을 붙인다. 모드가 꺼져 있으면 붙이지 않는다", () => {
  const worker = (model: string) => `worker: { agent: claude, model: ${model}, effort: high, row: small-fix, reason: 작은 변경, outside: 클라우드 }`
  assert.equal(place([worker("claude-opus-5-6")]), null)
  turnOn()
  for (const mark of [[], ["cloud: true"]]) {
    const other = place([worker("claude-opus-5-6"), ...mark])
    assert.match((other?.cloud && other.advice) || "", /권장 모델은 claude-sonnet-5-6 high/)
    assert.equal(other?.cloud && other.swap, undefined)
    const same = place([worker("claude-sonnet-5-6"), ...mark])
    assert.equal(same?.cloud && same.advice, undefined)
  }
})

test("회사 저장소는 클라우드 설정이 켜져 있고 지시서에 어떤 표시가 있어도 클라우드로 가지 않는다", async () => {
  world.config({ cloud: { enabled: true, codex: { enabled: true } } })
  company()
  // 출근 모드를 켜기 전과 켠 뒤가 같다
  for (const on of [false, true]) {
    if (on) turnOn()
    const [free, only] = [cloudSpec(world.repo, "t"), cloudSpec(world.repo, "o", { lines: ["cloud: only"] })]
    world.run(() => {
      const barred = /회사 저장소라 클라우드로 보내지 않는다/
      assert.deepEqual([cloudEnabled(world.repo), codexEnabled(world.repo)], [false, false])
      for (const verdict of [cloudRepo(world.repo), cloudVerdict(world.repo, "claude-opus-5-6", world.now), codexVerdict(world.repo, "gpt-5.5", world.now), { ok: false, ...cloudOff(world.repo) }])
        assert.match(!verdict.ok ? String(verdict.reason) : "막지 않았다", barred)
      assert.equal(cloudRefusal(world.repo, free), null, "cloud: true 는 거절하지 않고 맥에서 띄운다")
      assert.match(cloudRefusal(world.repo, only) ?? "", /cloud: only.*회사 저장소라.*`cloud` 줄을 지운다/)
      assert.match(cloudOnlyProblem(world.repo, specMeta(only)!) ?? "", barred)
    })
  }
  for (const lines of [[], ["cloud: true"], ["cloud: only"]]) assert.match(reasonOf(place(lines)), /회사 저장소라/, String(lines))
  assert.equal(world.github.calls.length, 0, "GitHub 에 묻기 전에 막는다")
})

test("원격이나 머신 설정을 읽지 못하면 회사 저장소일 수 있어 보내지 않는다. 목록이 비어 있으면 지금과 같다", () => {
  remotes = null
  assert.match(world.run(() => cloudOff(world.repo))?.reason ?? "", /개인 저장소라고 확인하지 못해/)
  machine({ hosts: "git.example.com" })
  assert.match(world.run(() => cloudOff(world.repo))?.reason ?? "", /머신 설정/)
  machine({})
  assert.equal(
    world.run(() => cloudOff(world.repo)),
    null,
  )
})

test("회사 저장소에서는 저장소 설정의 cloud.enabled 를 켜지 못한다", async (t) => {
  company()
  world.config({})
  const errors: string[] = []
  t.mock.method(process.stderr, "write", (text: string) => (errors.push(text), true))
  t.mock.method(console, "error", (text: string) => void errors.push(text))
  assert.notEqual(await world.run(async () => configCommand(["set", "cloud.enabled", "true", "--json", "--repo", world.repo])), 0)
  assert.match(errors.join(""), /켜지 않았다.*회사 저장소라/)
  assert.equal(readFileSync(join(world.repo, ".orch/config.json"), "utf8"), "{}")
})

test("cloud: false 는 지시서 형식에 맞고, 검증을 고르지 않았다는 경고를 내지 않는다", () => {
  const file = cloudSpec(world.repo, "f", { lines: ["cloud: false"] })
  assert.equal(specMeta(file)?.cloud, false)
  assert.equal(verificationChoiceNotice(specMeta(file)!), null)
  writeFileSync(file, readFileSync(file, "utf8").replace("cloud: false", "cloud: never"))
  assert.equal(readSpecFrontmatter(readFileSync(file, "utf8")).format, "invalid")
})
