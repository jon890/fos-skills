// 설정 키 검사표(core/config-schema.ts)의 키 목록, 키별 값 판정, 짝 규칙, 구조 문제, 경로 판정을 본다.
// 읽는 쪽은 키 정의 표의 같은 꼴로 읽는다. 표 밖에서 따로 거절하는 읽는 쪽만 config-schema-readers.spec.ts 가 본다.
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, test } from "node:test"
import { SECTIONS } from "./config.ts"
import { CONFIG_KEYS } from "./config-keys.ts"
import type { Section } from "./config.ts"
import { KEYS, PAIRS, RESTART_KEYS, TIMER_MAX_SEC, knownPath, problems } from "./config-schema.ts"
import type { Problem } from "./config-schema.ts"
import { SAMPLES as SHARED_SAMPLES } from "../../tests/fixtures/config-samples.ts"
import { BOT_SETTING } from "../../tests/fixtures/codex-review.ts"

const SAMPLES = {
  ...SHARED_SAMPLES,
  migrations: { ...SHARED_SAMPLES.migrations, out_of_order: { good: [true, false], bad: ["true", 1, null] } },
  routing: {
    ...SHARED_SAMPLES.routing,
    challengers: { good: [null, [], { design: true }], bad: [] },
    pins: {
      good: [{}, { "ui-design": { agent: " codex ", model: " gpt-6.3-astra ", effort: " high " } }],
      bad: [
        null,
        [],
        "",
        { "": { agent: "codex", model: "gpt-6.3-astra", effort: "high" } },
        { "no-such-row": { agent: "codex", model: "gpt-6.3-astra", effort: "high" } },
        { "ui-design": null },
        { "ui-design": {} },
        { "ui-design": { agent: " ", model: "gpt-6.3-astra", effort: "high" } },
        { "ui-design": { agent: "codex", model: "", effort: "high" } },
        { "ui-design": { agent: "codex", model: "gpt-6.3-astra" } },
        { "ui-design": { agent: "codex", model: "gpt-6.3-astra", effort: "" } },
        { "ui-design": { agent: "codex", model: "gpt-6.3-astra", effort: null } },
        { "ui-design": { agent: "gemini", model: "gpt-6.3-astra", effort: "high" } },
        { "ui-design": { agent: "codex", model: "gpt-6.3-astra", effort: "maxx" } },
        { "ui-design": { agent: "codex", model: "gpt-6.3-astra", effort: "high", extra: 1 } },
      ],
    },
  },
}

// 절마다 키 정의 표(core/config-keys.ts)의 키. 검사표의 키가 이 목록과 같아야 한다
const READER_KEYS = Object.fromEntries(SECTIONS.map((name) => [name, Object.keys(CONFIG_KEYS[name])])) as Record<Section, readonly string[]>

const under = (problem: Problem, section: string, key: string) => problem.path === `${section}.${key}` || problem.path.startsWith(`${section}.${key}.`) || problem.path.startsWith(`${section}.${key}[`)

const valueProblems = (section: string, key: string, value: unknown) =>
  problems({ [section]: { [key]: value } }).filter((problem) => under(problem, section, key) && (problem.kind === "value" || problem.kind === "unknown"))

test("봇 리뷰 요청 문구는 한 줄이고 기다리는 시간은 양수다", () => {
  const review = { pass: "PASS", block: "BLOCK", trusted_bots: [{ ...BOT_SETTING, request_comment: "@codex review" }] }
  for (const key of ["request_after_sec", "gate_request_after_sec"]) {
    assert.equal(knownPath(["queue", "auto_review", key]), "known")
    assert.deepEqual(valueProblems("queue", "auto_review", { ...review, [key]: 180 }), [])
    for (const value of [0, -1, "180", null]) {
      assert.ok(valueProblems("queue", "auto_review", { ...review, [key]: value })[0]?.reason.includes(key))
    }
  }
  for (const request_comment of ["", "a\nb", null]) {
    const invalid = { ...review, trusted_bots: [{ ...BOT_SETTING, request_comment }] }
    assert.match(valueProblems("queue", "auto_review", invalid)[0]?.reason ?? "", /request_comment/)
  }
})

describe("키 목록 대조", () => {
  test("검사표의 절은 SECTIONS 와 같다", () => {
    assert.deepEqual(Object.keys(KEYS).sort(), [...SECTIONS].sort())
  })

  for (const name of SECTIONS) {
    test(`${name} 절의 키가 지금 키 목록과 같다`, () => {
      assert.deepEqual(Object.keys(KEYS[name]).sort(), [...READER_KEYS[name]].sort())
    })
  }

  test("표본 표가 모든 키를 담고 모르는 키는 담지 않는다", () => {
    for (const name of SECTIONS) assert.deepEqual(Object.keys(SAMPLES[name] ?? {}).sort(), Object.keys(KEYS[name]).sort(), name)
    assert.deepEqual(Object.keys(SAMPLES).sort(), [...SECTIONS].sort())
  })
})

describe("키별 표본", () => {
  const legacyKeys = ["routing.usage_boost", "routing.challengers", "queue.skipped_is_missing", "queue.hold_check", "pipeline.ready_slots", "worker.prefer_provider"]
  for (const [section, keys] of Object.entries(SAMPLES)) {
    for (const [key, sample] of Object.entries(keys)) {
      test(`${section}.${key}`, () => {
        assert.ok(sample.good.length > 0)
        assert.ok(sample.bad.length > 0 || legacyKeys.includes(`${section}.${key}`))
        for (const value of sample.good) assert.deepEqual(valueProblems(section, key, value), [], `good ${JSON.stringify(value)}`)
        for (const value of sample.bad) {
          const found = valueProblems(section, key, value).filter((problem) => problem.kind === "value")
          assert.ok(found.length >= 1, `bad ${JSON.stringify(value)} 가 거절되지 않았다`)
        }
      })
    }
  }

  test("경계 값: 타이머 상한, 0, 빈 목록", () => {
    assert.equal(TIMER_MAX_SEC, 2147483)
    assert.deepEqual(valueProblems("pipeline", "tick_sec", 2147483), [])
    assert.equal(valueProblems("pipeline", "tick_sec", 2147484).length, 1)
    assert.deepEqual(valueProblems("finish", "worker_done_timeout", 0), [])
    assert.equal(valueProblems("finish", "merge_timeout", 0).length, 1)
    assert.deepEqual(valueProblems("finish", "run", null), [])
    assert.equal(valueProblems("finish", "specs_dir", null).length, 1)
    assert.deepEqual(valueProblems("queue", "required", "A,,B"), [])
    assert.deepEqual(valueProblems("queue", "allow_no_checks", true), [])
    assert.deepEqual(valueProblems("queue", "allow_no_checks", false), [])
    assert.equal(valueProblems("queue", "allow_no_checks", "true").length, 1)
  })

  test("옛 리뷰 문구 판정 키는 설정 오류가 아니다(orch-doctor 가 LEGACY-REVIEW-KEY 로 알린다)", () => {
    assert.deepEqual(problems({ queue: { auto_review: { pass: "a", block: "b", require: ["thread-resolved"], fallback: { check: "x" } } } }), [])
  })

  test("zod 가 낸 이유는 한국어이고 영어 기본 문구가 없다", () => {
    // pipeline.tick_sec 의 -1 은 키 정의 표의 꼴이 먼저 막고, 꼴을 통과한 상한 초과는 zod 가 막는다
    const found = problems({ pipeline: { tick_sec: -1, digest_sec: TIMER_MAX_SEC + 1, enabled: "x" }, hooks: { timeouts: { tick: "x" } }, queue: { poll_min_sec: 1.5 } })
    assert.ok(found.length >= 5)
    for (const problem of found) assert.doesNotMatch(problem.reason, /Invalid|Too small|Too big|expected/i, problem.reason)
    assert.ok(found.some((problem) => problem.path === "pipeline.tick_sec" && problem.reason === "양수여야 한다"))
    assert.ok(found.some((problem) => problem.path === "pipeline.digest_sec" && /너무 큽니다/.test(problem.reason)))
  })

  test("hooks.timeouts 의 모르는 이벤트 이름은 키마다 unknown 문제 하나다", () => {
    const found = problems({ hooks: { timeouts: { foo: 1, bar: 2, tick: 3 } } })
    assert.deepEqual(
      found.map((problem) => [problem.path, problem.kind]),
      [
        ["hooks.timeouts.foo", "unknown"],
        ["hooks.timeouts.bar", "unknown"],
      ],
    )
  })
})

// 명령별 꼴을 따로 둔 키는 공통 꼴과 명령별 꼴이 함께 거절해도 오류가 한 줄이고, 공통 꼴의 이유를 낸다
describe("명령별 꼴을 둔 키의 오류는 한 줄이다", () => {
  const cases: { section: Section; key: string; value: unknown; reason: string }[] = [
    { section: "queue", key: "required", value: [], reason: "비지 않은 문자열이나 비지 않은 문자열만 든 비지 않은 목록이어야 한다" },
    { section: "queue", key: "docs_glob", value: 1, reason: "비지 않은 문자열이나 문자열 목록이어야 한다" },
    { section: "queue", key: "up_to_date_when", value: 1, reason: "비지 않은 문자열이어야 한다" },
    { section: "queue", key: "shared_paths", value: [1], reason: "비지 않은 문자열이나 문자열 목록이어야 한다" },
    { section: "queue", key: "unit_prefix", value: 1, reason: "비지 않은 문자열이어야 한다" },
    { section: "cleanup", key: "handoff_days", value: "abc", reason: "0 이상의 수나 그렇게 읽히는 문자열이어야 한다" },
    { section: "cleanup", key: "queue_days", value: "abc", reason: "0 이상의 수나 그렇게 읽히는 문자열이어야 한다" },
    { section: "cleanup", key: "folder_days", value: "abc", reason: "0 이상의 수나 그렇게 읽히는 문자열이어야 한다" },
  ]
  for (const { section, key, value, reason } of cases) {
    test(`${section}.${key} 에 ${JSON.stringify(value)} 를 넣으면 공통 꼴의 이유 한 줄만 나온다`, () => {
      assert.deepEqual(problems({ [section]: { [key]: value } }), [{ path: `${section}.${key}`, reason, kind: "value" }])
    })
  }

  test("명령별 꼴만 거절하는 값은 그 꼴의 이유가 그대로 나온다", () => {
    assert.deepEqual(problems({ queue: { up_to_date_when: "x" } }), [{ path: "queue.up_to_date_when", reason: "always, overlap, risky 중 하나여야 한다", kind: "value" }])
  })
})

describe("짝 규칙", () => {
  const rules: { name: string; section: Section; bad: Record<string, unknown>; good: Record<string, unknown>; path: string }[] = [
    { name: "contracts 한쪽만", section: "contracts", bad: { merge_command: "make" }, good: { merge_command: "make", paths: "a" }, path: "contracts.merge_command" },
    { name: "finish 배포 한쪽만", section: "finish", bad: { deploy_workflow: "deploy.yml" }, good: { deploy_workflow: "deploy.yml", deploy_branch: "main" }, path: "finish.deploy_workflow" },
    { name: "finish complete 와 intermediate", section: "finish", bad: { complete: true, intermediate: true }, good: { complete: true, intermediate: false }, path: "finish.complete" },
    {
      name: "queue overlap 과 require_up_to_date",
      section: "queue",
      bad: { up_to_date_when: "overlap" },
      good: { up_to_date_when: "overlap", require_up_to_date: true },
      path: "queue.up_to_date_when",
    },
    {
      name: "queue risky 와 verification_carry_over",
      section: "queue",
      bad: { up_to_date_when: "risky", require_up_to_date: true, verification_carry_over: { enabled: false } },
      good: { up_to_date_when: "risky", require_up_to_date: true, verification_carry_over: { enabled: true, reverify_paths: "src/auth" } },
      path: "queue.up_to_date_when",
    },
    {
      name: "queue shared_paths 는 overlap 일 때만",
      section: "queue",
      bad: { shared_paths: "^a/" },
      good: { shared_paths: "^a/", up_to_date_when: "overlap", require_up_to_date: true },
      path: "queue.shared_paths",
    },
    {
      name: "queue shared_groups 는 overlap 일 때만",
      section: "queue",
      bad: { shared_groups: { m: "^a/" } },
      good: { shared_groups: { m: "^a/" }, up_to_date_when: "overlap", require_up_to_date: true },
      path: "queue.shared_groups",
    },
    {
      name: "queue update_docs_on_overlap 에 docs_glob",
      section: "queue",
      bad: { update_docs_on_overlap: true },
      good: { update_docs_on_overlap: true, docs_glob: "docs/**" },
      path: "queue.update_docs_on_overlap",
    },
    { name: "queue poll_min_sec 가 poll_max_sec 이하", section: "queue", bad: { poll_min_sec: 400 }, good: { poll_min_sec: 10, poll_max_sec: 20 }, path: "queue.poll_min_sec" },
    { name: "test_times min_samples 가 samples 이하", section: "test_times", bad: { min_samples: 6 }, good: { samples: 10, min_samples: 6 }, path: "test_times.samples" },
    { name: "remote 는 host 와 commands 를 함께 둔다", section: "remote", bad: { when: "busy" }, good: { host: "homeserver", commands: ["run-tests"] }, path: "remote.host" },
  ]
  test("모든 짝 규칙이 PAIRS 에 있고 사례가 하나씩 있다", () => {
    assert.equal(Object.values(PAIRS).flat().length, rules.length)
  })
  for (const rule of rules) {
    test(rule.name, () => {
      const bad = problems({ [rule.section]: rule.bad })
      assert.deepEqual(
        bad.map((problem) => [problem.path, problem.kind]),
        [[rule.path, "pair"]],
        JSON.stringify(bad),
      )
      assert.deepEqual(problems({ [rule.section]: rule.good }), [])
    })
  }

  test("같은 절의 오타 키나 다른 키의 틀린 값이 있어도 짝 규칙 문제가 나온다", () => {
    const found = problems({ queue: { poll_min_sec: 400, poll_max_sec: 300, poll_min_secs: 1, method: "fast" } })
    assert.deepEqual(found.map((problem) => `${problem.kind} ${problem.path}`).sort(), ["pair queue.poll_min_sec", "unknown queue.poll_min_secs", "value queue.method"])
  })

  test("규칙의 키가 자기 검사에서 틀렸으면 그 규칙은 건너뛴다", () => {
    const found = problems({ queue: { poll_min_sec: "x", poll_max_sec: 3 } })
    assert.deepEqual(
      found.map((problem) => `${problem.kind} ${problem.path}`),
      ["value queue.poll_min_sec"],
    )
  })
})

describe("구조와 옛 칸", () => {
  test("최상위가 배열이면 config.json 문제 하나", () => {
    assert.deepEqual(problems([]), [{ path: "config.json", reason: "최상위는 객체여야 한다", kind: "structure" }])
  })

  test("모르는 절", () => {
    const found = problems({ queu: {} })
    assert.equal(found.length, 1)
    assert.equal(found[0].path, "queu")
    assert.equal(found[0].kind, "unknown")
    assert.match(found[0].reason, /^모르는 절이다\. finish, cleanup, .* 중 하나다$/)
  })

  test("지운 inbox 절은 모르는 절 대신 unset 안내를 내고, unset 을 막지 않게 kind 는 unknown 이다", () => {
    assert.deepEqual(problems({ inbox: { enabled: false } }), [{ path: "inbox", reason: "알림함 스킬을 지워 읽는 곳이 없는 절이다. orch config unset inbox 로 지운다", kind: "unknown" }])
  })

  test("객체가 아닌 절", () => {
    assert.deepEqual(problems({ queue: [] }), [{ path: "queue", reason: "절은 객체여야 한다", kind: "structure" }])
  })

  test("옛 칸은 removed 문제 하나이고 모르는 키로도 세지 않는다", () => {
    const found = problems({ queue: { before: "x" } })
    assert.equal(found.length, 1)
    assert.deepEqual([found[0].path, found[0].kind], ["queue.before", "removed"])
    assert.match(found[0].reason, /orch doctor migrate-hooks --apply/)
  })

  test("문제가 없는 설정과 빈 설정은 문제가 없다", () => {
    assert.deepEqual(problems({}), [])
    assert.deepEqual(problems({ queue: { method: "squash" }, pipeline: { tick_sec: 60 } }), [])
  })

  test("모든 키와 규칙이 서로 독립으로 돈다", () => {
    const found = problems({ queue: { method: "x", poll_min_sec: 0 }, pipeline: { tick_sec: 0 }, queu: {} })
    assert.deepEqual(found.map((problem) => problem.path).sort(), ["pipeline.tick_sec", "queu", "queue.method", "queue.poll_min_sec"])
  })
})

describe("knownPath", () => {
  const cases: [string, "known" | "unknown" | "removed"][] = [
    ["queue.auto_review.pass", "known"],
    ["queue.auto_review.prass", "unknown"],
    ["hooks.timeouts.after-queue", "known"],
    ["hooks.timeouts.foo", "unknown"],
    ["hooks.timeouts.__proto__", "unknown"],
    ["queue.required.0", "unknown"],
    ["migrations.dirs.anything", "known"],
    ["queue.before", "removed"],
    ["queu.x", "unknown"],
    ["queue", "known"],
    ["queue.method", "known"],
    ["queue.method.x", "unknown"],
    ["pipeline.stall_ticks.error", "known"],
    ["pipeline.stall_ticks.other", "unknown"],
    ["inbox.dooray.channel", "unknown"],
    ["finish.complete_cmd", "removed"],
    ["adr.dirs.core", "known"],
    ["nothing", "unknown"],
  ]
  for (const [path, expected] of cases) test(`${path} → ${expected}`, () => assert.equal(knownPath(path.split(".")), expected))
})

test("루프를 다시 띄워야 반영되는 키", () => {
  assert.deepEqual([...RESTART_KEYS], ["board.task", "pipeline.tick_sec", "pipeline.slow_sec", "finish.run", "finish.specs_dir"])
})

test("config-schema.ts 를 가져오는 파일은 doctor, config, init 명령의 모듈뿐이다(정적 import 와 동적 import 모두)", () => {
  const scripts = join(dirname(fileURLToPath(import.meta.url)), "../../scripts")
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? walk(join(dir, entry.name)) : entry.name.endsWith(".ts") && !entry.name.endsWith(".spec.ts") ? [join(dir, entry.name)] : [],
    )
  // from '…', import('…'), new URL('…', import.meta.url) 의 경로 문자열에 config-schema 가 든 파일
  const pattern = /(?:\bfrom\s*|\bimport\s*\(\s*|\bnew\s+URL\s*\(\s*)(['"`])[^'"`\n]*config-schema(?:\.ts)?\1/
  const importers = walk(scripts)
    .filter((file) => pattern.test(readFileSync(file, "utf8")))
    .map((file) => relative(scripts, file).split(sep).join("/"))
    .sort()
  // config/orch-config.ts 는 다음 PR 이 만든다. core/init.ts 와 lib/setup/init-apply.ts 는 orch init(init/orch-init.ts)이 동적으로만 읽는다
  assert.deepEqual(
    importers.filter((file) => file !== "config/orch-config.ts"),
    ["core/init.ts", "doctor/orch-doctor.ts", "lib/setup/config-reference.ts", "lib/setup/init-apply.ts"],
  )
  const initModules = /(?:\bfrom\s*)(['"`])[^'"`\n]*(?:core\/init|init-apply|init-evidence)(?:\.ts)?\1/
  assert.deepEqual(
    walk(scripts)
      .filter((file) => initModules.test(readFileSync(file, "utf8")))
      .map((file) => relative(scripts, file).split(sep).join("/"))
      .sort(),
    ["lib/setup/init-apply.ts", "lib/setup/init-evidence.ts"],
    "orch init 의 모듈은 서로만 정적으로 읽고 명령은 동적으로 읽는다",
  )
})

test("리뷰 제공자는 생략할 수 있고 계약에 있는 값만 받는다", () => {
  assert.deepEqual(valueProblems("routing", "review_sources", [{ author: "legacy" }, { author: "bot", provider: "grok" }]), [])
  assert.ok(valueProblems("routing", "review_sources", [{ author: "bot", provider: "account-name" }]).length)
})
