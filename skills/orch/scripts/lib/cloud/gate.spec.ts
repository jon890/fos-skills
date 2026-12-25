import assert from "node:assert/strict"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { accountList, CLOUD_ACCOUNT } from "../../../tests/fixtures/cloud-accounts.ts"
import { cloudRow, cloudSpec, cloudWorld, type CloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { test } from "../../../tests/helpers/lock-test.ts"
import { linkedWorktree } from "../../../tests/helpers/repo-git.ts"
import { real, saveText } from "../fs.ts"
import { fixedRecommend, lintSpecs } from "../../spec/spec-lint.ts"
import { readSpecFrontmatter } from "../spec/spec-frontmatter.ts"
import {
  cloudEnabled,
  cloudOnlyProblem,
  cloudOrderNotices,
  cloudRepo,
  cloudTarget,
  cloudVerdict,
  countActive,
  featureDocs,
  noteActive,
  roomLeft,
  syncActive,
  untrackedClouds,
  withCloudLock,
} from "./gate.ts"
import { cloudFile, editCloudRecords, endCloud, updateCloudRecord } from "./records.ts"

const OPUS = "claude-opus-5-6"
let world: CloudWorld
beforeEach(() => {
  world = cloudWorld()
})
afterEach(() => world.close())

const verdict = (model = OPUS) => world.run(() => cloudVerdict(world.repo, model, world.now))
const reason = (model = OPUS) => {
  const got = verdict(model)
  return got.ok ? "" : got.reason
}
const limits = (values: Partial<Parameters<typeof accountList>[1]>) => {
  world.accounts = accountList(join(world.root, "account"), { now: world.now, ...values })
}
const policy = () => writeFileSync(join(world.root, "policy.json"), JSON.stringify({ version: 1, role: "personal", owner: "octo", peers: [{ id: "p", names: ["p"], addresses: ["p"] }], repos: [] }))
const add = (repo: string, ...rows: ReturnType<typeof cloudRow>[]) => editCloudRecords(repo, (all) => void all.push(...rows))
const lines = () => readdirSync(join(world.root, "machine/cloud/active")).length

test("켠 공개 저장소에 계정 여유와 자리가 있으면 시작할 수 있다", () => {
  const got = verdict()
  assert.ok(got.ok)
  assert.deepEqual([got.slug, got.base, got.account.id, got.settings.max], ["octo/app", "main", CLOUD_ACCOUNT, 2])
  assert.deepEqual(world.refused, [])
})

test("설정이 없거나 틀린 저장소는 꺼진 것으로 보고 GitHub 와 Orca 를 부르지 않는다", () => {
  for (const config of [{}, { cloud: { enabled: false } }, { cloud: { enabled: "yes" } }]) {
    world.config(config)
    assert.equal(cloudEnabled(world.repo), false)
    assert.match(reason(), /cloud\.enabled 가 꺼져/)
  }
  assert.deepEqual(world.github.calls, [])
  assert.deepEqual(world.refused, [])
})

test("클라우드용 계정을 정하지 않았거나 Orca 에 없으면 시작하지 않는다", () => {
  world.machine({})
  assert.match(reason(), /cloud\.account 가 없다/)
  world.machine({ cloud: { account: "gone" } })
  assert.match(reason(), /찾지 못했다/)
  world.machine({ cloud: { account: CLOUD_ACCOUNT, max: 0 } })
  assert.match(reason(), /cloud\.max/)
})

test("회사 저장소이거나 공개 여부를 확인하지 못한 저장소는 시작하지 않는다", () => {
  const blocked = (expected: RegExp) => {
    const got = world.run(() => cloudRepo(world.repo))
    assert.ok(!got.ok)
    assert.match(got.reason, expected)
  }
  policy()
  world.facts = { visibility: "private", private: true, owner: { login: "company", type: "Organization" }, default_branch: "main" }
  blocked(/비공개 저장소/)
  world.facts = null
  blocked(/공개 여부를 읽지 못했다/)
  world.facts = { visibility: "public", owner: { login: "octo" } }
  blocked(/기본 브랜치/)
  world.remote = "git@github.example.com:octo/app.git"
  blocked(/github\.com/)
  world.remote = null
  blocked(/github\.com/)
})

test("비공개여도 머신 정책의 owner 가 가진 저장소는 시작할 수 있다", () => {
  policy()
  world.facts = { visibility: "private", private: true, owner: { login: "octo", type: "User" }, default_branch: "main" }
  assert.equal(world.run(() => cloudRepo(world.repo)).ok, true)
})

test("대상 저장소는 --repo 로, 없으면 띄운 폴더로 정하고 워크트리, 링크, 상대 경로는 같은 저장소로 본다", () => {
  const other = world.addRepo("other")
  const tree = join(world.root, "tree")
  linkedWorktree(world.repo, tree)
  const link = join(world.root, "link")
  symlinkSync(world.repo, link)
  mkdirSync(join(world.repo, "src"))
  const target = (args: string[], cwd = other) => world.run(() => cloudTarget(world.repo, { args, cwd }))
  for (const args of [["--repo", world.repo], [`--repo=${tree}`], ["--rep", link], ["--repo", "../repo"]]) assert.deepEqual(target(args), { ok: true }, args.join(" "))
  for (const cwd of [world.repo, tree, link, join(world.repo, "src")]) assert.deepEqual(target([], cwd), { ok: true }, cwd)
  for (const [args, cwd] of [
    [["--repo", other], world.repo],
    [["--repo", "../other"], world.repo],
    [["--rep", other], world.repo],
    [[], other],
    // -- 뒤는 worker 에게 넘기는 인자다
    [["--", "--repo", world.repo], other],
  ] as const) {
    const got = target([...args], cwd)
    assert.ok(!got.ok)
    assert.match(got.reason, /대기 목록을 가진 저장소.*달라 맥에서만/)
    assert.match(got.fix!, /`cloud` 줄을 지운다/)
  }
})

test("대상 저장소를 Orca 에 등록된 이름으로 준 요청도 확인하고, 확인하지 못하면 거절하되 기다리면 풀릴 수 있는 이유로 본다", () => {
  const other = world.addRepo("other")
  const target = (args: string[], cwd = world.repo) => world.run(() => cloudTarget(world.repo, { args, cwd }))
  const unknown = (got: ReturnType<typeof target>) => {
    assert.ok(!got.ok)
    assert.match(got.reason, /대상 저장소를 확인하지 못했다/)
    assert.equal(got.fix, undefined)
  }
  unknown(target(["--repo", "other"]))
  unknown(target([], world.root))
  unknown(target([], join(world.root, "gone")))
  const repos = [{ path: other }, { path: world.repo, displayName: "app" }]
  world.extra = (argv) => (basename(argv[0]) === "orca" && argv.includes("repo") ? { code: 0, stdout: JSON.stringify({ ok: true, result: { repos } }), stderr: "", timedOut: false } : null)
  assert.deepEqual(target(["--repo", "app"]), { ok: true })
  const got = target(["--repo", "other"])
  assert.ok(!got.ok)
  assert.match(got.reason, /달라 맥에서만/)
})

test("5시간 한도나 그 모델의 주간 한도를 다 쓰면 시작하지 않는다", () => {
  limits({ session: 100 })
  assert.match(reason(), /5시간 한도를 다 썼다/)
  limits({ fable: 100 })
  assert.match(reason("claude-fable-5-2"), /fable 주간 한도를 다 썼다/)
  assert.equal(reason(), "", "다른 모델은 그 한도와 상관없다")
})

test("주간 사용량이 기준과 같으면 시작하고, 넘으면 시작하지 않는다", () => {
  limits({ weekly: 80 })
  assert.equal(reason(), "")
  limits({ weekly: 81 })
  assert.match(reason(), /주간 사용량 81% 가 기준 80%/)
  world.machine({ cloud: { account: CLOUD_ACCOUNT, weekly_limit: 90 } })
  assert.equal(reason(), "")
})

test("쉬는 계정의 하루 안에 읽은 값은 쓰고, 그 값이 기준을 넘었으면 시작하지 않는다", () => {
  limits({ updatedAt: world.now - 23 * 3600_000, weekly: 80 })
  assert.equal(reason(), "")
  limits({ updatedAt: world.now - 23 * 3600_000, weekly: 81 })
  assert.match(reason(), /주간 사용량 81% 가 기준 80%/)
})

test("쉬는 계정의 주간 초기화 시각이 지났으면 지난 주기의 사용률로 막지 않는다", () => {
  limits({ updatedAt: world.now - 3_600_000, resetsAt: world.now - 60_000, weekly: 100, session: 100 })
  assert.equal(reason(), "")
})

test("한도를 읽지 못하거나 하루보다 오래됐으면 시작하지 않는다", () => {
  limits({ updatedAt: world.now - 25 * 3600_000 })
  assert.match(reason(), /사용량을 읽지 못했다/)
  limits({ status: "error" })
  assert.match(reason(), /사용량을 읽지 못했다/)
  world.accounts = null
  assert.match(reason(), /찾지 못했다/)
})

// Orca 가 다시 켜져 쉬는 계정의 값을 잊은 응답
const forgotten = () => {
  const list = accountList(join(world.root, "account"), { now: world.now })
  list.rateLimits.inactiveClaudeAccounts = []
  world.accounts = list
  return list
}
const HOUR = 3_600_000
const MENU = /사용량 메뉴를 열고, 컴퓨터가 이 맥이 아니면 이 맥을 고른 뒤, Claude 줄을 펼친다/

test("Orca 가 다시 켜져 계정의 값을 잊으면 마지막에 읽은 값으로 시작하고 읽은 시각을 알린다", () => {
  const fresh = verdict()
  assert.ok(fresh.ok)
  assert.equal(fresh.limitsNote, null, "Orca 가 준 값으로 판단하면 알리지 않는다")
  forgotten()
  const got = verdict()
  assert.ok(got.ok)
  assert.match(got.limitsNote!, /2027-01-15 17:00\(KST\)에 읽은 값/)
})

test("기억한 값이 기준을 넘었거나 한도를 다 썼으면 읽은 시각과 함께 거절한다", () => {
  limits({ weekly: 81 })
  reason()
  forgotten()
  assert.match(reason(), /81% 가 기준 80% 를 넘었다\. .*\(KST\)에 읽은 값/)
  limits({ session: 100, updatedAt: world.now + 1 })
  world.now += 1
  reason()
  forgotten()
  assert.match(reason(), /5시간 한도를 다 썼다\. .*\(KST\)에 읽은 값/)
})

test("기억한 값이 없거나 하루가 지났으면 거절하고 다시 읽게 할 방법을 알린다", () => {
  forgotten()
  assert.match(reason(), /사용량을 읽지 못했다/)
  assert.match(reason(), MENU)
  limits({ resetsAt: world.now + 48 * HOUR })
  assert.equal(reason(), "")
  forgotten()
  world.now += 24 * HOUR
  assert.equal(reason(), "", "꼭 하루까지는 쓴다")
  world.now += 1
  assert.match(reason(), MENU)
})

test("별도 인증 환경 변수 때문에 막혔으면 사용량 메뉴를 열라고 안내하지 않는다", () => {
  assert.equal(reason(), "")
  forgotten()
  process.env.ANTHROPIC_API_KEY = "fake"
  assert.match(reason(), /별도 인증 환경 변수/)
  assert.doesNotMatch(reason(), MENU)
})

test("클라우드용 계정을 바꾸면 앞 계정에서 기억한 값을 쓰지 않는다", () => {
  assert.equal(reason(), "")
  const list = forgotten()
  list.claude.accounts.push({ id: "other-account", home: join(world.root, "other"), authMethod: "subscription-oauth" })
  world.machine({ cloud: { account: "other-account" } })
  assert.match(reason(), MENU)
})

test("기억한 주간 창의 초기화 시각이 지났으면 지난 주기의 사용률로 막지 않는다", () => {
  limits({ weekly: 100, session: 100, resetsAt: world.now + HOUR })
  assert.match(reason(), /한도를 다 썼다/)
  forgotten()
  assert.match(reason(), /한도를 다 썼다/)
  world.now += 2 * HOUR
  assert.equal(reason(), "")
})

test("Orca 가 한도를 넘은 새 값이나 읽기 실패를 주면 기억한 값으로 통과시키지 않는다", () => {
  assert.equal(reason(), "")
  limits({ weekly: 100 })
  assert.match(reason(), /주간 한도를 다 썼다$/)
  limits({ weekly: 10, updatedAt: world.now + 1 })
  world.now += 1
  assert.equal(reason(), "")
  limits({ status: "error" })
  assert.match(reason(), /읽지 못한 상태다/)
  // 활성 계정을 읽다 실패하면 값을 준 계정 없이 읽으려던 계정만 남는다
  const list = forgotten()
  Object.assign(list.rateLimits.claude, { status: "error", usageMetadata: { attemptedAccount: { accountId: CLOUD_ACCOUNT, runtime: "host", wslDistro: null } } })
  assert.match(reason(), /사용량을 읽지 못했다/)
  // 목록에는 있고 값만 빈 계정도 Orca 가 아는 계정이다
  Object.assign(forgotten().rateLimits, { inactiveClaudeAccounts: [{ accountId: CLOUD_ACCOUNT, rateLimits: null }] })
  assert.match(reason(), /사용량을 읽지 못했다/)
  Object.assign(forgotten(), { rateLimits: null })
  assert.match(reason(), /사용량을 읽지 못했다/)
})

test("맥의 모든 저장소에서 도는 작업을 함께 세고 상한이면 시작하지 않는다", async () => {
  const other = world.addRepo("other")
  add(world.repo, cloudRow("a", world.repo, { state: "running" }), cloudRow("old", world.repo, { state: "ended" }))
  add(other, cloudRow("b", other, { state: "overdue" }), cloudRow("open", other, { state: "pr-open" }))
  await withCloudLock(() => {
    noteActive(world.repo)
    noteActive(other)
    noteActive(other)
  })
  assert.deepEqual(countActive(), { ok: true, count: 2 })
  assert.match(reason(), /동시 수 2\/2/)
  updateCloudRecord(other, "b", (row) => endCloud(row, "끝", 1))
  assert.equal(reason(), "")
})

test("다른 저장소의 기록을 읽지 못하면 경로를 적고 막고, 없어진 저장소는 0 으로 세고 줄을 지운다", async () => {
  const other = world.addRepo("other")
  await withCloudLock(() => noteActive(other))
  saveText(cloudFile(other), "{")
  const blocked = roomLeft({ account: "a", max: 2, waitingMax: 12, weeklyLimit: 80, deadlineMin: 60 })
  assert.ok(!blocked.ok)
  assert.ok(blocked.reason.includes(join(other, ".orch")))
  rmSync(other, { recursive: true })
  assert.deepEqual(countActive(), { ok: true, count: 0 })
  assert.equal(lines(), 0)
})

test("맥 전체 자리의 줄은 모르는 칸이 있어도 세고, 하나라도 읽지 못하면 그 파일을 적고 막는다", async () => {
  const other = world.addRepo("other")
  add(other, cloudRow("a", other, { state: "running" }))
  await withCloudLock(() => {})
  const dir = join(world.root, "machine/cloud/active")
  writeFileSync(join(dir, "one.json"), JSON.stringify({ root: join(other, ".orch"), someday: 1 }))
  writeFileSync(join(dir, "note.txt"), "{")
  assert.deepEqual(countActive(), { ok: true, count: 1 })
  const found = () => world.run(() => untrackedClouds(world.repo)).places.map((place) => [place.repo, place.rows.map((row) => row.id)])
  assert.deepEqual(found(), [[real(other), ["a"]]])
  const file = join(dir, "two.json")
  for (const broken of ["", "{", "null", "[]", '"root"', "{}", '{"root":1}']) {
    writeFileSync(file, broken)
    assert.deepEqual(countActive(), { ok: false, reason: `다른 저장소의 클라우드 작업 자리를 읽지 못했다: ${file}` }, broken)
    assert.deepEqual(found(), [[real(other), ["a"]]], `목록은 읽지 못한 줄만 뺀다: ${broken}`)
    assert.equal(readFileSync(file, "utf8"), broken, "읽지 못한 줄은 지우지 않는다")
  }
})

test("루프는 셀 기록이 있으면 자기 줄을 다시 적고, 없으면 지운다", async () => {
  await syncActive(world.repo)
  assert.equal(existsSync(join(world.root, "machine/cloud")), false, "클라우드를 쓰지 않는 저장소는 폴더도 만들지 않는다")
  add(world.repo, cloudRow("a", world.repo, { state: "running" }))
  await syncActive(world.repo)
  assert.equal(lines(), 1)
  updateCloudRecord(world.repo, "a", (row) => endCloud(row, "끝", 1))
  await syncActive(world.repo)
  assert.equal(lines(), 0)
})

const MINUTE = 60_000
// minutes 분 전에 시작해 신호를 기다리는 세션
const signal = (id: string, repo: string, minutes: number, edit: Parameters<typeof cloudRow>[2] = {}) =>
  cloudRow(id, repo, { state: "running", startSignal: true, launchedAt: world.now - minutes * MINUTE, ...edit })
const wide = () => world.machine({ cloud: { account: CLOUD_ACCOUNT, max: 9 } })

test("시작을 확인하지 못한 세션이 다른 저장소까지 합쳐 둘이면 새 시작을 미루고, 하나만 남으면 풀린다", async () => {
  wide()
  const other = world.addRepo("other")
  add(world.repo, cloudRow("ok", world.repo, { state: "running", startSignal: true, startSeenAt: 1, launchedAt: 1 }))
  add(other, signal("b", other, 10), signal("c", other, 10))
  await withCloudLock(() => {
    noteActive(world.repo)
    noteActive(other)
  })
  assert.match(reason(), /시작을 확인하지 못한 클라우드 세션이 2개 있다\. 그동안의 상한은 시작을 확인한 1개다/)
  updateCloudRecord(other, "b", (row) => void (row.startSeenAt = world.now))
  assert.equal(reason(), "")
  add(other, signal("d", other, 10))
  assert.match(reason(), /2개 있다.*2개다/)
  updateCloudRecord(other, "c", (row) => endCloud(row, "끝", 1))
  assert.equal(reason(), "")
})

test("시도를 다 쓴 세션, 옛 기록, 루프가 멈춰 오래 남은 세션은 새 시작을 막지 않는다", async () => {
  wide()
  add(
    world.repo,
    signal("used", world.repo, 60, { retry: { count: 3, at: world.now, result: "글을 보냈다" } }),
    cloudRow("old", world.repo, { state: "running", launchedAt: world.now - 60 * MINUTE }),
    signal("stale", world.repo, 180),
  )
  await withCloudLock(() => noteActive(world.repo))
  assert.equal(reason(), "")
  add(world.repo, signal("trying", world.repo, 60, { retry: { count: 2, at: world.now, result: "글을 보냈다" } }), signal("late", world.repo, 20))
  assert.match(reason(), /2개 있다/)
})

test("첫 신호를 기다리는 세션은 의심하지 않지만, cloud.waiting_max 만큼 쌓이면 다음 시작을 미룬다", async () => {
  world.machine({ cloud: { account: CLOUD_ACCOUNT, max: 9, waiting_max: 4 } })
  add(world.repo, signal("a", world.repo, 9), signal("b", world.repo, 1), cloudRow("c", world.repo))
  await withCloudLock(() => noteActive(world.repo))
  assert.equal(reason(), "")
  add(world.repo, signal("d", world.repo, 0))
  assert.match(reason(), /시작 확인을 기다리는 클라우드 세션이 4개다/)
  wide()
  assert.equal(reason(), "", "적지 않으면 기본값까지 쌓는다")
  world.machine({ cloud: { account: CLOUD_ACCOUNT, max: 9, waiting_max: 4 } })
  updateCloudRecord(world.repo, "a", (row) => void (row.startSeenAt = world.now))
  assert.equal(reason(), "")
})

// origin/main 에 있는 문서. null 이면 origin/main 을 읽지 못한다
function onMain(files: Record<string, string> | null) {
  const answer = (stdout: string, code = 0) => ({ code, stdout, stderr: "", timedOut: false })
  world.extra = (argv) => {
    if (argv.includes("origin/main^{commit}")) return files === null ? answer("", 1) : answer("c0\n")
    const asked = argv.at(-1)!.startsWith("origin/main:") ? argv.at(-1)!.slice("origin/main:".length) : null
    if (asked === null) return null
    const text = files?.[asked]
    if (text === undefined) return answer("", 128)
    return answer(argv.includes("cat-file") ? "blob\n" : text)
  }
}
const metaOf = (loop: string) => {
  const spec = readSpecFrontmatter(readFileSync(cloudSpec(world.repo, "a", { lines: ["cloud: only", `loop: ${loop}`] }), "utf8"))
  assert.ok(spec.format === "frontmatter")
  return spec.meta
}
const SPEC = "docs/features/pay/spec.md"
const DESIGN = "docs/features/pay/design.md"
const CONFIRMED = "# 결제\n\n확인: 2026-12-24\n\n## 목표\n\n- 결제한다.\n"
const docsOf = (spec = SPEC) => world.run(() => featureDocs(world.repo, "main", metaOf(`{ spec: ${JSON.stringify(spec)}, stages: implementation 2/3 }`)))

test("구현 단계의 스펙과 설계를 기준 브랜치에서 찾고, 설계 문서가 없으면 스펙의 기술 설계 절을 쓴다", () => {
  onMain({ [SPEC]: CONFIRMED, [DESIGN]: "# 설계\n" })
  assert.deepEqual(docsOf(), { ok: true, docs: { spec: SPEC, design: DESIGN } })
  assert.deepEqual(docsOf(`./${SPEC}`), { ok: true, docs: { spec: SPEC, design: DESIGN } })
  onMain({ [SPEC]: `${CONFIRMED}\n## 기술 설계\n\n- 큐에 넣는다.\n` })
  assert.deepEqual(docsOf(), { ok: true, docs: { spec: SPEC, design: SPEC } })
})

test("작업 폴더에만 있는 문서, 확인 줄이 없는 스펙, 저장소 밖의 경로는 이유와 고칠 방법을 함께 준다", () => {
  mkdirSync(join(world.repo, "docs/features/pay"), { recursive: true })
  writeFileSync(join(world.repo, SPEC), CONFIRMED)
  writeFileSync(join(world.repo, DESIGN), "# 설계\n")
  const blocked = (expected: RegExp, spec?: string) => {
    const got = docsOf(spec)
    assert.ok(!got.ok)
    assert.match(got.reason, expected)
    assert.ok(got.fix)
  }
  onMain({})
  blocked(/spec\.md` 이 origin\/main 에 없다/)
  onMain({ [SPEC]: CONFIRMED })
  blocked(/기술 설계 `docs\/features\/pay\/design\.md` 가 origin\/main 에 없고/)
  for (const text of ["# 결제\n\n## 목표\n\n확인: 2026-12-24\n", CONFIRMED.replace("12-24", "13-40")]) {
    onMain({ [SPEC]: text, [DESIGN]: "# 설계\n" })
    blocked(/`확인: YYYY-MM-DD` 줄이 없다/)
  }
  for (const spec of [join(world.repo, SPEC), `~/app/${SPEC}`, `docs/../../${SPEC}`]) blocked(/저장소 안의 경로가 아니다/, spec)
})

test("기준 브랜치를 읽지 못한 것은 기다리면 풀릴 수 있는 이유로 보고, 작은 작업은 git 을 부르지 않는다", () => {
  onMain(null)
  const got = docsOf()
  assert.ok(!got.ok)
  assert.equal(got.fix, undefined)
  world.extra = null
  assert.deepEqual(
    world.run(() => featureDocs(world.repo, "main", metaOf("{ none: 작은 변경 }"))),
    { ok: true, docs: null },
  )
  assert.deepEqual(world.refused, [])
})

test("클라우드에서만 시작하는 구현 지시서는 문서가 기준 브랜치에 없으면 대기 목록에 넣기 전에 이유를 준다", () => {
  const problem = () => world.run(() => cloudOnlyProblem(world.repo, metaOf(`{ spec: ${SPEC}, stages: implementation }`)))
  onMain({ [SPEC]: CONFIRMED })
  assert.match(problem() ?? "", /기술 설계 .* 없다\. 기술 설계를 main 에 머지/)
  onMain({ [SPEC]: CONFIRMED, [DESIGN]: "# 설계\n" })
  assert.equal(problem(), null)
})

// 할 일 절에 적은 글에서 나온 경고
function orders(task: string, lines: string[] = []) {
  const document = readSpecFrontmatter(readFileSync(cloudSpec(world.repo, "a", { lines: ["cloud: true", ...lines] }), "utf8"))
  assert.ok(document.format === "frontmatter")
  return cloudOrderNotices(document.meta, `## 배경\n\n- PR 둘로 나눈다.\n\n## 할 일\n\n${task}\n\n## 완료 기준\n\n- PR 을 둘로 나눈다.`.split("\n"), "main")
}

test("할 일이 PR 여럿을 시키면 지시서를 나누라고 한 번 알린다", () => {
  for (const task of [
    "- PR 둘로 나눈다.",
    "1. PR 을 두 개로 나눠 연다.",
    "- **PR 2개로 나눈다.** 앞의 것은 문서다.",
    "- 항목마다 PR 을 따로 연다",
    "- 고친다. PR 을 세 개 만든다.\n- PR 둘로 나눈다.",
  ]) {
    const found = orders(task)
    assert.equal(found.length, 1, task)
    assert.equal(found[0].line, 7, task)
    assert.match(found[0].text, /PR 하나만 연다.*지시서를 PR 마다 나눈다/)
  }
})

test("할 일이 다른 시작 브랜치를 시키면 pr_base 를 적으라고 한 번 알린다", () => {
  for (const task of [
    "- 다른 PR 의 브랜치에서 시작한다.",
    "- #123 의 브랜치에서 시작한다",
    "- PR 1778 브랜치에서 시작하고 이어서 고친다",
    "- `feat/x` 브랜치에서 시작한다.",
    "- origin/release/1 에서 분기한다.",
    "- `develop` 브랜치에서 시작한다.",
  ]) {
    const found = orders(task)
    assert.equal(found.length, 1, task)
    assert.match(found[0].text, /기본 브랜치 main 에서 시작한다.*`pr_base` 에 적는다/)
  }
})

test("한 PR 을 시키거나 배경, 인용, 동작 설명, 코드 예시에 나온 표현은 알리지 않는다", () => {
  for (const task of [
    "- 한 줄을 고친다.",
    "- PR 하나로 끝낸다.",
    "- PR 을 둘로 나누지 않는다.",
    "- 앞 작업을 PR 둘로 나눈 이유를 문서에 적는다.",
    '- 작업 지시가 "PR 둘로 나눈다" 나 "다른 PR 의 브랜치에서 시작한다" 고 적으면 경고한다.',
    "- `PR 둘로 나눈다` 를 찾는다.",
    "- 설계는 PR 둘로 나눈다고 적었다.",
    "- `pr_base` 를 적으면 `release/1` 브랜치에서 시작한다.",
    "- 지금은 다른 PR 의 브랜치에서 시작한다. 이것을 고친다.",
    "- main 에서 시작한다.",
    "- `main` 브랜치에서 시작한다.",
    "- `origin/main` 에서 분기한다.",
    "- `feat/a` 브랜치에서 시작한다.",
    "- 기본 브랜치에서 시작한다.",
    "- `src/run/` 에서 시작한다.",
    "> PR 둘로 나눈다.",
    "```\nPR 둘로 나눈다.\n```",
  ])
    assert.deepEqual(orders(task), [], task)
})

test("pr_base 를 적었거나 클라우드 표시가 없으면 알리지 않는다", () => {
  const task = "- PR 둘로 나눈다.\n- `feat/x` 브랜치에서 시작한다."
  assert.equal(orders(task).length, 2)
  assert.deepEqual(orders(task, ["pr_base: feat/x"]), [])
  const plain = readSpecFrontmatter(readFileSync(cloudSpec(world.repo, "b", { lines: [] }), "utf8"))
  assert.ok(plain.format === "frontmatter")
  assert.deepEqual(cloudOrderNotices(plain.meta, ["## 할 일", task], "main"), [])
})

test("지시서 검사는 첫 절과 어긋나는 지시를 그 줄의 경고로 내고 막지 않으며, 클라우드를 끈 저장소에서는 보지 않는다", () => {
  world.extra = (argv) => (argv.includes("ls-files") ? { code: 0, stdout: "src/a/x.ts\0", stderr: "", timedOut: false } : null)
  const spec = cloudSpec(world.repo, "a", { lines: ["cloud: true", "merge: { verification: 결제 경로 }"], body: "- PR 둘로 나눈다.\n" })
  const found = () => world.run(() => lintSpecs({ repo: world.repo, specs: [spec], recommend: fixedRecommend(null) })).filter((row) => row.kind === "클라우드")
  const line = readFileSync(spec, "utf8").split("\n").indexOf("- PR 둘로 나눈다.") + 1
  assert.deepEqual(
    found().map((row) => [row.blocking, row.line]),
    [[false, line]],
  )
  world.config({})
  assert.deepEqual(found(), [])
})
