// 분배 판단(core/distribute.ts)을 표로 본다. 파일과 네트워크 없이 값만 넣는다.
// 스펙: docs/features/orch/instance-distribution/spec.md 의 REQ1(대기 시간), REQ2(순서와 상한), REQ3(설정), REQ4(넘길 수 없는 기능), REQ7(다시 보내기), REQ18(사람 없는 인스턴스).
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import {
  candidates,
  DEFAULT_INSTANCE_MAX,
  DEFAULT_WAIT_MIN,
  dueFeatures,
  eligibility,
  machineDistribute,
  machineDistributeProblems,
  pickInstance,
  repoDistribute,
  RETRY_MS,
  retryAction,
  specLocalRefs,
  summaryHead,
  summaryText,
  type Facts,
  type Instance,
  type WaitRow,
  type Waiting,
} from "./distribute.ts"

const MIN = 60_000
const NOW = 1_800_000_000_000

const row = (id: string, minutesAgo: number, extra: Partial<WaitRow> = {}): WaitRow => ({
  id,
  command: "launch",
  args: ["--spec", `${id}.md`],
  registeredAt: NOW - minutesAgo * MIN,
  item: "feat-a",
  ...extra,
})

const waiting = (rows: WaitRow[], item: string | null = "feat-a"): Waiting => ({ item, rows, registeredAt: Math.min(...rows.map((r) => r.registeredAt)) })
const FREE: Facts = { working: false, dirty: false, received: [], holder: "self", handoff: null }
const inst = (id: string, max = 2): Instance => ({ id, max })

describe("분배 설정", () => {
  test("머신 설정의 distribute 절은 인스턴스 목록과 대기 분을 검사한다", () => {
    assert.deepEqual(machineDistributeProblems({ instances: [{ id: "env-b", max: 3, unattended: true }], wait_min: 5 }), [])
    const cases: Array<[unknown, RegExp]> = [
      ["x", /distribute: 객체여야 한다/],
      [{ instances: "env-b" }, /distribute\.instances: 배열이어야 한다/],
      [{ instances: [{ max: 1 }] }, /instances\[0\]: id/],
      [{ instances: [{ id: "a" }, { id: "a" }] }, /같은 id\(a\)가 두 번/],
      [{ instances: [{ id: "a", max: 0 }] }, /instances\[0\]\.max: 양의 정수/],
      [{ instances: [{ id: "a", unattended: "yes" }] }, /unattended: true 나 false/],
      [{ instances: [{ id: "a", limit: 1 }] }, /instances\[0\]\.limit: 모르는 키/],
      [{ wait_min: 0 }, /wait_min: 양의 정수/],
      [{ wait: 1 }, /distribute\.wait: 모르는 키/],
    ]
    for (const [body, reason] of cases) assert.match(machineDistributeProblems(body).join("\n"), reason, JSON.stringify(body))
  })

  test("사람 없는 인스턴스 표시(unattended)는 옛 설정을 깨지 않게 받기만 하고 읽은 값에는 남기지 않는다", () => {
    assert.deepEqual(machineDistributeProblems({ instances: [{ id: "env-h", unattended: true }] }), [])
    assert.deepEqual(machineDistribute({ instances: [{ id: "env-h", unattended: true }] }).instances, [{ id: "env-h", max: DEFAULT_INSTANCE_MAX }])
  })

  test("머신 설정에 적지 않은 값은 인스턴스 상한 2, 대기 10분이고 절이 없으면 인스턴스가 없다", () => {
    assert.deepEqual(machineDistribute(undefined), { instances: [], waitMin: DEFAULT_WAIT_MIN })
    assert.deepEqual(machineDistribute({ instances: [{ id: "env-b" }, { id: "env-h", max: 1, unattended: true }], wait_min: 3 }), {
      instances: [
        { id: "env-b", max: DEFAULT_INSTANCE_MAX },
        { id: "env-h", max: 1 },
      ],
      waitMin: 3,
    })
    assert.equal(DEFAULT_INSTANCE_MAX, 2)
    assert.equal(DEFAULT_WAIT_MIN, 10)
  })

  test("저장소 설정은 켜야만 분배하고 틀린 절은 꺼진 것으로 읽는다", () => {
    assert.deepEqual(repoDistribute(undefined), { value: { enabled: false, instances: null }, problems: [] })
    assert.deepEqual(repoDistribute({}).value, { enabled: false, instances: null })
    assert.deepEqual(repoDistribute({ enabled: true, instances: ["env-h", "env-b"] }).value, { enabled: true, instances: ["env-h", "env-b"] })
    for (const body of ["on", { enabled: "true" }, { enabled: true, instances: ["a", "a"] }, { enabled: true, instances: "a" }]) {
      const read = repoDistribute(body)
      assert.equal(read.value.enabled, false, JSON.stringify(body))
      assert.ok(read.problems.length > 0, JSON.stringify(body))
    }
  })

  test("후보는 저장소가 고른 순서, 없으면 머신 설정 순서이고 경계가 허용하고 등록한 상대만 남는다", () => {
    const machine = [inst("env-b"), inst("env-h"), inst("env-x")]
    const all = { allowed: ["env-b", "env-h", "env-x"], registered: ["env-b", "env-h", "env-x"] }
    assert.deepEqual(
      candidates({ machine, picked: null, ...all }).list.map((r) => r.id),
      ["env-b", "env-h", "env-x"],
      "머신 설정 순서",
    )
    assert.deepEqual(
      candidates({ machine, picked: ["env-h", "env-b"], ...all }).list.map((r) => r.id),
      ["env-h", "env-b"],
      "저장소 설정 순서",
    )
    const cut = candidates({ machine, picked: ["env-b", "env-h", "env-x", "env-none"], allowed: ["env-b", "env-x"], registered: ["env-b", "env-h"] })
    assert.deepEqual(
      cut.list.map((r) => r.id),
      ["env-b"],
    )
    assert.deepEqual(
      cut.dropped.map((r) => `${r.id} ${r.why}`),
      ["env-h 머신 정책이 이 저장소에 허용한 상대가 아니다", "env-x 저장소 경계 설정에 등록한 상대가 아니다", "env-none 머신 설정 distribute.instances 에 없다"],
    )
  })
})

describe("기다린 기능 고르기", () => {
  test("등록한 지 10분이 되기 직전에는 넘기지 않고 10분이 되면 넘길 기능으로 본다", () => {
    const rows = [row("w1", 0)]
    rows[0].registeredAt = NOW - 10 * MIN + 1
    assert.deepEqual(dueFeatures(rows, NOW, 10), [])
    rows[0].registeredAt = NOW - 10 * MIN
    assert.deepEqual(
      dueFeatures(rows, NOW, 10).map((w) => w.item),
      ["feat-a"],
    )
  })

  test("같은 기능의 띄우기는 하나로 묶고 가장 이른 등록 시각으로 본다. 결과가 붙었거나 선점된 항목은 뺀다", () => {
    const rows = [
      row("late", 2, { item: "feat-b" }),
      row("b-old", 30, { item: "feat-b" }),
      row("a", 20),
      row("done", 50, { item: "feat-c", outcome: { kind: "x", text: "y" } }),
      row("claimed", 50, { item: "feat-d", claimedAt: NOW }),
      row("free", 40, { item: undefined }),
    ]
    const due = dueFeatures(rows, NOW, 10)
    assert.deepEqual(
      due.map((w) => `${w.item ?? "-"}:${w.rows.map((r) => r.id).join("+")}`),
      ["-:free", "feat-b:late+b-old", "feat-a:a"],
      "등록 순서. 보드 항목이 없는 띄우기는 한 줄짜리 묶음이다",
    )
  })

  test("열린 PR 상한에 걸린 작업이 있는 기능은 넘기지 않고, 다른 이유로 기다리는 기능은 그대로 넘긴다", () => {
    const rows = [row("held", 30, { prHold: "열린 PR 3개, 상한 3개" }), row("same", 30), row("busy", 20, { item: "feat-b" })]
    assert.deepEqual(
      dueFeatures(rows, NOW, 10).map((w) => w.item),
      ["feat-b"],
    )
    delete rows[0].prHold
    assert.deepEqual(
      dueFeatures(rows, NOW, 10).map((w) => w.item),
      ["feat-a", "feat-b"],
      "상한이 풀리면 넘긴다",
    )
  })

  test("후속 지시가 갔는지 몰라 붙잡은 작업이 있는 기능은 넘기지 않고, 다시 시도를 기다리는 기능은 그대로 넘긴다", () => {
    const rows = [
      row("held", 30, { held: { at: NOW, reason: "모른다" } }),
      row("same", 30),
      Object.assign(row("busy", 20, { item: "feat-b" }), { retry: { count: 1, at: NOW + 60 * MIN, reason: "네트워크" } }),
    ]
    assert.deepEqual(
      dueFeatures(rows, NOW, 10).map((w) => w.item),
      ["feat-b"],
    )
  })

  const refusals: Array<[string, Waiting, Facts, string | null]> = [
    ["넘길 수 있는 새 띄우기", waiting([row("w", 20)]), FREE, null],
    ["보드 항목을 찾지 못한 띄우기", waiting([row("w", 20, { item: undefined })], null), FREE, "no-item"],
    ["이어 띄우기(resume)", waiting([row("w", 20, { command: "resume" })]), FREE, "not-new"],
    ["터미널을 다시 쓰는 띄우기", waiting([row("w", 20, { reuseTerminal: "term_1" })]), FREE, "not-new"],
    ["터미널을 바꿔 쓰는 띄우기", waiting([row("w", 20, { replaceTerminal: "term_1" })]), FREE, "not-new"],
    ["앞 dispatch 를 잇는 띄우기", waiting([row("w", 20, { args: ["--spec", "a.md", "--retry-of", "ctx_1"] })]), FREE, "not-new"],
    ["묶음에 이어 띄우기가 하나라도 있다", waiting([row("w", 20), row("r", 15, { resumeDispatch: "ctx_1" })]), FREE, "not-new"],
    ["끝나지 않은 인계가 있다", waiting([row("w", 20)]), { ...FREE, handoff: "ho-1" }, "handoff"],
    ["이 맥에서 일하는 worker 가 있다", waiting([row("w", 20)]), { ...FREE, working: true }, "working"],
    ["워크트리에 커밋하지 않은 변경이 있다", waiting([row("w", 20)]), { ...FREE, dirty: true }, "dirty"],
    ["다른 인스턴스에서 넘겨받은 기능", waiting([row("w", 20)]), { ...FREE, received: [{ returned: false, at: NOW - 60 * MIN }] }, "received"],
    ["사용자가 가져온 기능(되돌아오기 전에 등록한 띄우기)", waiting([row("w", 20)]), { ...FREE, received: [{ returned: true, at: NOW - 5 * MIN }] }, "received"],
    ["사용자가 가져온 기능은 되돌아온 뒤 등록한 띄우기도 다시 넘기지 않는다", waiting([row("w", 20)]), { ...FREE, received: [{ returned: true, at: NOW - 30 * MIN }] }, "received"],
    ["이슈를 다른 인스턴스가 맡았다", waiting([row("w", 20)]), { ...FREE, holder: "other" }, "not-ours"],
    ["이슈가 아직 없는 기능", waiting([row("w", 20)]), { ...FREE, holder: "none" }, null],
  ]
  for (const [name, input, facts, reason] of refusals) {
    test(`넘길 수 있는 기능인지: ${name} → ${reason ?? "넘긴다"}`, () => {
      assert.equal(eligibility(input, facts)?.reason ?? null, reason)
    })
  }
})

describe("인스턴스 고르기", () => {
  test("순서대로 보고 상한이 남은 첫 인스턴스를 고른다", () => {
    const list = [inst("env-b", 2), inst("env-h", 1)]
    const id = (counts: Record<string, number>) => {
      const got = pickInstance(list, counts)
      return "instance" in got ? got.instance.id : got.reason
    }
    assert.equal(id({}), "env-b")
    assert.equal(id({ "env-b": 1 }), "env-b", "상한 2 가운데 하나가 남았다")
    assert.equal(id({ "env-b": 2 }), "env-h", "첫 인스턴스가 차면 다음을 본다")
    assert.equal(id({ "env-b": 2, "env-h": 1 }), "full", "모두 차면 넘기지 않는다")
    assert.equal(id({ "env-b": 5, "env-h": 0 }), "env-h", "상한을 넘은 수도 찬 것으로 본다")
  })

  test("후보가 없으면 no-candidate, 모두 찼으면 인스턴스마다 수와 상한을 적는다", () => {
    const none = pickInstance([], {})
    assert.equal("reason" in none && none.reason, "no-candidate")
    const full = pickInstance([inst("env-b", 1)], { "env-b": 1 })
    assert.match("text" in full ? full.text : "", /env-b 1\/1/)
  })

  test("사람 없는 인스턴스도 단계와 관계없이 상한만으로 고르고 needs-decision 이유는 없다", () => {
    // 머신 설정에 unattended 를 적은 인스턴스도 읽으면 같은 꼴이다. 단계 조건이 없으므로 첫 인스턴스부터 상한만 본다
    const list = machineDistribute({
      instances: [
        { id: "env-h", max: 2, unattended: true },
        { id: "env-b", max: 2 },
      ],
    }).instances
    const id = (counts: Record<string, number>) => {
      const got = pickInstance(list, counts)
      return "instance" in got ? got.instance.id : got.reason
    }
    assert.equal(id({}), "env-h", "사람 없는 인스턴스가 첫 순서면 그대로 고른다")
    assert.equal(id({ "env-h": 2 }), "env-b")
    assert.equal(id({ "env-b": 2, "env-h": 2 }), "full", "모두 차면 full 이고 needs-decision 은 없다")
  })
})

describe("지시서가 가리키는 로컬 파일", () => {
  test("본문의 절대 경로와 홈 경로 가운데 이 맥에만 있는 것만 처음 나온 순서로 내고, 프론트매터와 URL 은 보지 않는다", () => {
    const local = new Set(["/home/me/.orch/handoff/a.md", "~/notes/b.md"])
    const text = [
      "---",
      'common: "/home/me/.orch/handoff/a.md"',
      "---",
      "근거는 /home/me/.orch/handoff/a.md 와 `~/notes/b.md`, 그리고 /home/me/.orch/handoff/a.md. 이다.",
      "링크 https://example.com/home/me/.orch/handoff/a.md 와 명령 /fos-skills:foreman, 시스템 경로 /bin/sh 는 아니다.",
    ].join("\n")
    const asked: string[] = []
    const found = specLocalRefs(text, (path) => {
      asked.push(path)
      return local.has(path)
    })
    assert.deepEqual(found, ["/home/me/.orch/handoff/a.md", "~/notes/b.md"])
    assert.equal(
      asked.some((path) => path.includes("example.com")),
      false,
      "URL 안의 경로는 묻지 않는다",
    )
  })

  test("저장소 상대 경로도 경로로 보고 판정에 넘긴다", () => {
    const text = "계획은 .orch/data/feat-a/plan/plan.md 에, 설명은 skills/orch/SKILL.md 에 있다. 링크 https://example.com/a/b 는 아니다."
    const asked: string[] = []
    const found = specLocalRefs(text, (path) => {
      asked.push(path)
      return path.startsWith(".orch/")
    })
    assert.deepEqual(found, [".orch/data/feat-a/plan/plan.md"])
    assert.deepEqual(asked, [".orch/data/feat-a/plan/plan.md", "skills/orch/SKILL.md"], "URL 은 묻지 않는다")
  })

  test("가리키는 로컬 파일이 없으면 빈 목록이다", () => {
    assert.deepEqual(
      specLocalRefs("저장소 안의 skills/orch/SKILL.md 만 가리킨다.", () => false),
      [],
    )
  })
})

describe("인계 요약과 다시 보내기", () => {
  test("요약은 고정 문장 뒤에 목표 문장을 붙이고 500자에서 자른다", () => {
    const head = summaryHead(12, "implementation 2/3")
    assert.equal(head, "자동 인계: 이 맥 대기 12분. 다음 단계 implementation 2/3.")
    assert.equal(summaryHead(10, null), "자동 인계: 이 맥 대기 10분. 다음 단계 미정.")
    assert.equal(summaryText(head, null, 500), head)
    assert.equal(summaryText(head, "목표 첫 문장이다.\n둘째 문장이다.", 500), `${head} 목표 첫 문장이다. 둘째 문장이다.`)
    assert.equal([...summaryText(head, "가".repeat(600), 500)].length, 500)
  })

  const base = { auto: true, done: false, recordedAt: NOW, retriedAt: null, noticedAt: null }
  const retries: Array<[string, Parameters<typeof retryAction>[0], number, ReturnType<typeof retryAction>]> = [
    ["보낸 지 30분이 되기 직전", base, NOW + RETRY_MS - 1, null],
    ["보낸 지 30분", base, NOW + RETRY_MS, "resend"],
    ["다시 보낸 지 30분이 되기 직전", { ...base, retriedAt: NOW + RETRY_MS }, NOW + 2 * RETRY_MS - 1, null],
    ["다시 보낸 지 30분", { ...base, retriedAt: NOW + RETRY_MS }, NOW + 2 * RETRY_MS, "notice"],
    ["이미 알린 인계", { ...base, retriedAt: NOW + RETRY_MS, noticedAt: NOW + 2 * RETRY_MS }, NOW + 10 * RETRY_MS, null],
    ["회신을 받은 인계", { ...base, done: true }, NOW + 10 * RETRY_MS, null],
    ["사람이 직접 보낸 인계", { ...base, auto: false }, NOW + 10 * RETRY_MS, null],
  ]
  for (const [name, record, now, action] of retries) {
    test(`회신이 없는 인계의 다음 행동: ${name} → ${action ?? "기다린다"}`, () => {
      assert.equal(retryAction(record, now), action)
    })
  }
})

describe("지시서의 이 맥 경로 찾기: 붙은 글", () => {
  const refs = (text: string, ...local: string[]) => specLocalRefs(text, (path) => local.includes(path))

  test("조사, 줄 번호, 낫표가 붙은 경로와 한글 폴더로 시작하는 경로를 찾는다", () => {
    const plan = ".orch/data/feat-a/plan.md"
    for (const text of [`${plan}를 읽는다`, `${plan}에 적은 순서`, `${plan}:12 를 본다`, `${plan}:12-20을 본다`, `「${plan}」를 본다`, `『${plan}』`]) assert.deepEqual(refs(text, plan), [plan], text)
    assert.deepEqual(refs("메모/비공개.md 를 읽는다", "메모/비공개.md"), ["메모/비공개.md"])
    assert.deepEqual(refs(".orch/data/메모/정리에를 본다", ".orch/data/메모/정리에를"), [".orch/data/메모/정리에를"], "이름이 그대로 있으면 자르지 않는다")
    assert.deepEqual(refs(`「docs/c.md」와「${plan}」를 본다`, plan), [plan], "낫표로 붙여 쓴 둘째 경로")
    assert.deepEqual(refs(`「메모/나.md」·「${plan}」`, plan, "메모/나.md"), ["메모/나.md", plan])
    assert.deepEqual(refs(`${plan}「설명」`, plan), [plan])
    assert.deepEqual(refs("notes/「계획」.md 를 본다", "notes/「계획」.md"), ["notes/「계획」.md"], "낫표가 이름에 든 파일")
    assert.deepEqual(refs(`메모/나.md 와 ${plan}`, plan, "메모/나.md"), ["메모/나.md", plan], "처음 나온 순서")
    assert.deepEqual(refs("https://example.com/메모/나.md", "메모/나.md", "/메모/나.md"), [])
  })
})
