// 분배 설정(머신 정책, 저장소 선택, 머신 설정의 분배 절)과 띄운 세션의 경계를 본다. 준비 도구는 distribute-tick-world.ts 에 있다.

import assert from "node:assert/strict"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { distributeLines } from "../../doctor/orch-doctor.ts"
import type { StepContext, StepState } from "../../loop/steps/context.ts"
import { distributeStep } from "../../loop/steps/distribute.ts"
import { B, gitA, onMac, reserve, SLUG, world, tick, waits, enqueue, box, kinds } from "../../../tests/helpers/distribute-tick-world.ts"
import type { Mac, World } from "../../../tests/helpers/distribute-tick-world.ts"

describe("분배 설정과 경계", () => {
  test("머신 정책이 이 저장소에 허용하지 않았거나 등록하지 않은 인스턴스는 후보에서 빼고 인계를 부르지 않는다", async () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: "env-z" }] } }))
    enqueue(w.a, "w1", "feat-a")
    const done = await tick(w.a, 15)
    assert.deepEqual(kinds(done), ["DISTRIBUTE-CONFIG", "DISTRIBUTE-HELD"])
    assert.match(done.notices[0].text, /env-z: 머신 정책이 이 저장소에 허용한 상대가 아니다/)
    assert.match(done.notices[1].text, /^feat-a no-candidate /)
    assert.equal(box(w).length, 0)
    assert.deepEqual((await tick(w.a, 16)).notices, [], "같은 설정 문제는 한 번만 알린다")
  })

  test("doctor 는 분배를 켠 저장소의 후보에서 빠진 인스턴스를 알리고, 분배를 끈 저장소에서는 아무것도 내지 않는다", async () => {
    const w = world()
    const lines = (mac: Mac) => onMac(mac, () => distributeLines(mac.repo))
    assert.deepEqual(await lines(w.a), [])
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id }, { id: "env-z" }] } }))
    assert.deepEqual(await lines(w.a), ["DISTRIBUTE-INSTANCE-SKIPPED env-z 머신 정책이 이 저장소에 허용한 상대가 아니다"])
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { wait_min: 0 } }))
    assert.match((await lines(w.a))[0], /^DISTRIBUTE-CONFIG 머신 설정의 distribute 절이 틀려/)
    assert.deepEqual(await lines(w.b), [], "분배를 켜지 않은 저장소")
  })

  test("저장소가 고른 인스턴스가 머신 설정에 없으면 후보에서 뺀다", async () => {
    const w = world()
    writeFileSync(join(w.a.repo, ".orch", "config.json"), JSON.stringify({ distribute: { enabled: true, instances: ["env-none"] } }))
    enqueue(w.a, "w1", "feat-a")
    const done = await tick(w.a, 15)
    assert.match(done.notices[0].text, /env-none: 머신 설정 distribute\.instances 에 없다/)
    assert.equal(box(w).length, 0)
  })

  test("머신 설정의 분배 절이 틀리면 분배만 하지 않고 이유를 한 번 알린다", async () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ capacity: { worker_max: 4 }, distribute: { instances: "env-b" } }))
    enqueue(w.a, "w1", "feat-a")
    const done = await tick(w.a, 15)
    assert.deepEqual(kinds(done), ["DISTRIBUTE-CONFIG"])
    assert.match(done.notices[0].text, /머신 설정의 distribute 절이 틀려 분배하지 않는다.*distribute\.instances: 배열이어야 한다/)
    assert.deepEqual((await tick(w.a, 16)).notices, [])
    assert.equal(waits(w.a).length, 1)
  })

  const broken: Array<[string, (w: World) => void, RegExp]> = [
    ["저장소 설정의 분배 절이 틀리면", (w) => writeFileSync(join(w.a.repo, ".orch", "config.json"), JSON.stringify({ distribute: { enabled: "예" } })), /^저장소 설정이 틀려 분배하지 않는다/],
    ["머신 정책을 읽지 못하면", (w) => rmSync(w.a.env.ORCH_MULTI_MAC_POLICY!), /^머신 정책을 읽지 못해 분배하지 않는다/],
    ["저장소 경계 설정이 없으면", (w) => rmSync(join(w.a.repo, ".orch", "peer-boundary.json")), /^저장소 경계 설정을 읽지 못해 분배하지 않는다/],
    ["origin 이 GitHub 저장소가 아니면", (w) => void gitA(w, w.a.repo, "remote", "set-url", "origin", "git@example.com:jon890/fos-skills.git"), /^origin 이 GitHub 저장소가 아니라/],
  ]
  for (const [name, arrange, expected] of broken)
    test(`${name} 넘기지 않고 이유를 한 번 알린다`, async () => {
      const w = world()
      enqueue(w.a, "w1", "feat-a")
      // 끝나지 않은 줄이 있어 질문 전달 틱도 돈다
      await reserve(w.a, w.a.repo, "feat-b", 2)
      arrange(w)
      const done = await tick(w.a, 15)
      assert.deepEqual(kinds(done), ["DISTRIBUTE-CONFIG"], JSON.stringify(done.notices))
      assert.match(done.notices[0].text, expected)
      assert.deepEqual((await tick(w.a, 16)).notices, [])
      assert.deepEqual([box(w).length, waits(w.a).length], [0, 1])
    })

  test("머신 정책에 이 인스턴스의 id 가 없으면 틱을 멈추지 않고 넘기지 않으며 이유를 알린다", async () => {
    const w = world()
    const file = w.a.env.ORCH_MULTI_MAC_POLICY!
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), self: undefined }))
    enqueue(w.a, "w1", "feat-a")
    const done = await tick(w.a, 15)
    assert.deepEqual(kinds(done), ["DISTRIBUTE-CONFIG"])
    assert.match(done.notices[0].text, /^머신 정책에 self 칸/)
    assert.deepEqual([box(w).length, waits(w.a).length], [0, 1])
  })

  test("머신 정책에 이 인스턴스의 id 가 없다는 이유는 그대로면 다시 알리지 않고, 고친 뒤 다시 깨지거나 다른 설정 문제가 끼어들었으면 다시 알린다", async () => {
    const w = world()
    const file = w.a.env.ORCH_MULTI_MAC_POLICY!
    const whole = readFileSync(file, "utf8")
    const noSelf = JSON.stringify({ ...JSON.parse(whole), self: undefined })
    const steps: Array<[string, string, string[]]> = [
      ["깨졌다", noSelf, ["self"]],
      ["그대로다", noSelf, []],
      ["그대로다", noSelf, []],
      ["고쳤다", whole, []],
      ["다시 깨졌다", noSelf, ["self"]],
      ["정책을 읽지 못한다", "깨진 정책", ["읽지 못해"]],
      ["정책은 읽지만 self 가 없다", noSelf, ["self"]],
      ["그대로다", noSelf, []],
    ]
    for (const [minute, [name, policy, want]] of steps.entries()) {
      writeFileSync(file, policy)
      const { notices } = await tick(w.a, minute)
      assert.deepEqual(
        notices.map((n) => [n.kind, /self 칸|읽지 못해/.exec(n.text)?.[0].replace(" 칸", "")]),
        want.map((text) => ["DISTRIBUTE-CONFIG", text]),
        `${minute}분 ${name}`,
      )
    }
  })

  test("후보에서 뺀 인스턴스가 바뀌어도 그대로인 self 이유는 다시 알리지 않는다", async () => {
    const w = world()
    const file = w.a.env.ORCH_MULTI_MAC_POLICY!
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), self: undefined }))
    const told = []
    for (const [minute, ids] of [["env-y"], ["env-y"], ["env-z"], [B.id]].entries()) {
      writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: ids.map((id) => ({ id })) } }))
      told.push((await tick(w.a, minute)).notices.map((n) => /env-[yz]|self/.exec(n.text)?.[0]))
    }
    assert.deepEqual(told, [["env-y", "self"], [], ["env-z"], []])
  })

  // 분배 단계를 틱마다 부르고, 틱마다 주 Run 에 간 설정 문제를 돌려준다. sends 가 거짓인 틱은 전송이 실패한다
  async function delivered(w: World, rows: Array<{ sends: boolean; offline?: boolean; arrange?: () => void }>): Promise<string[][]> {
    const [[bin, inner]] = [...w.a.orca]
    let sends = true
    let got: string[] = []
    w.a.orca.set(bin, (args, env) => {
      // 주 Run 에 가는 것만 받는다. 상대에게 가는 인계는 우편함이 받는다
      if (args[1] !== "send" || !args.includes("run:run_main")) return inner(args, env)
      if (!sends) return { code: 1, stdout: "", stderr: "send offline", timedOut: false }
      got.push(/기록하지 못했다|self 칸|읽지 못해|env-[yz]/.exec(args[args.indexOf("--body") + 1])?.[0] ?? "모르는 글")
      return { code: 0, stdout: JSON.stringify({ ok: true, result: { message: { id: "notice" } } }), stderr: "", timedOut: false }
    })
    const told = []
    // 루프 부모가 단계의 errors 를 다음 틱에 넘기는 것과 같다
    const previous: Record<string, string | null> = {}
    for (const row of rows) {
      row.arrange?.()
      sends = row.sends
      got = []
      const ctx = { repo: w.a.repo, primary: "run_main", previous: { ...previous } } as unknown as StepContext
      const { errors } = await onMac(w.a, () => distributeStep(ctx, {} as StepState, { relay: async () => [], offline: row.offline ?? false }))
      Object.assign(previous, errors)
      told.push(got)
    }
    return told
  }
  const breakPolicy = (w: World, text?: string) => {
    const file = w.a.env.ORCH_MULTI_MAC_POLICY!
    writeFileSync(file, text ?? JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), self: undefined }))
  }

  test("설정 문제를 알리지 못한 틱은 다음 틱에 다시 알리고, 알린 뒤에는 같은 이유를 다시 알리지 않는다", async () => {
    const w = world()
    breakPolicy(w)
    assert.deepEqual(await delivered(w, [{ sends: false }, { sends: true }, { sends: true }, { sends: true }]), [[], ["self 칸"], [], []], "인계를 보낼 수 없는 이유")
    const other = world()
    writeFileSync(other.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: "env-z" }] } }))
    assert.deepEqual(await delivered(other, [{ sends: false }, { sends: true }, { sends: true }]), [[], ["env-z"], []], "분배 설정 문제")
  })

  test("설정 문제를 계속 알리지 못하면 갈 때까지 틱마다 다시 보내고, 그 사이 이유가 바뀌면 지금 이유를 알린다", async () => {
    const w = world()
    breakPolicy(w)
    assert.deepEqual(await delivered(w, [{ sends: false }, { sends: false }, { sends: false }, { sends: true }, { sends: true }]), [[], [], [], ["self 칸"], []])
    const other = world()
    breakPolicy(other)
    const rows = [{ sends: false }, { sends: true, arrange: () => breakPolicy(other, "깨진 정책") }, { sends: true }]
    assert.deepEqual(await delivered(other, rows), [[], ["읽지 못해"], []])
  })

  test("알린 설정 문제를 기록하지 못하면 다시 보내지 않고 기록하지 못한 것을 알리며, 풀린 뒤 다시 생기면 다시 알린다", async () => {
    const w = world()
    const file = w.a.env.ORCH_MULTI_MAC_POLICY!
    const whole = readFileSync(file, "utf8")
    // 기록 파일 자리에 폴더가 있어 쓰지 못한다
    const memo = join(w.a.repo, ".orch", "store", "board", "distribute.json")
    mkdirSync(memo, { recursive: true })
    breakPolicy(w)
    const sends = true
    const got = await delivered(w, [
      { sends },
      { sends },
      { sends },
      { sends },
      { sends, arrange: () => writeFileSync(file, whole) },
      { sends, arrange: () => breakPolicy(w) },
      { sends, arrange: () => rmSync(memo, { recursive: true }) },
      { sends },
    ])
    assert.deepEqual(
      got.map((texts) => texts.filter((text) => text === "self 칸").length),
      [1, 0, 0, 0, 0, 1, 0, 0],
    )
    assert.equal(
      got
        .slice(0, 4)
        .flat()
        .filter((text) => text === "기록하지 못했다").length,
      1,
    )
    assert.match(readFileSync(memo, "utf8"), /self 칸/)
  })

  test("앞 문제가 적힌 기록에 쓰지 못하게 되어도 바뀐 문제를 한 번 알리고, 풀렸다가 다시 생기면 다시 알린다", async () => {
    const w = world()
    const set = (id: string) => writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id }] } }))
    const board = join(w.a.repo, ".orch", "store", "board")
    mkdirSync(board, { recursive: true })
    const memo = join(board, "distribute.json")
    // 읽기는 되고 쓰기만 실패하게 임시 파일 자리를 폴더로 막는다
    const blocked = `${memo}.${process.pid}.tmp`
    const sends = true
    const got = await delivered(w, [
      { sends, arrange: () => set("env-y") },
      {
        sends,
        arrange: () => {
          mkdirSync(join(blocked, "x"), { recursive: true })
          set("env-z")
        },
      },
      { sends },
      { sends, offline: true },
      { sends },
      { sends, arrange: () => set(B.id) },
      { sends, arrange: () => set("env-z") },
      { sends, arrange: () => rmSync(blocked, { recursive: true }) },
      { sends },
    ])
    assert.deepEqual(
      got.map((texts) => texts.filter((text) => text.startsWith("env-")).join()),
      ["env-y", "env-z", "", "", "", "", "env-z", "", ""],
    )
    // offline 틱이 끼어도 쓰기 실패는 이어진 것으로 세어 세 번째 실패에 바로 알린다. 첫 실패는 모아 보내는 줄에 든다
    assert.deepEqual(
      got.slice(1, 5).map((texts) => texts.filter((text) => text === "기록하지 못했다").length),
      [0, 0, 0, 1],
    )
    assert.match(readFileSync(memo, "utf8"), /env-z/)
  })

  test("기록에 쓰지 못하는 동안 두 설정 문제가 함께 풀렸다가 다시 생기면 기록에 없던 문제를 다시 알린다", async () => {
    const w = world()
    const set = (id: string) => writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id }] } }))
    const policy = w.a.env.ORCH_MULTI_MAC_POLICY!
    const whole = readFileSync(policy, "utf8")
    const board = join(w.a.repo, ".orch", "store", "board")
    mkdirSync(board, { recursive: true })
    const sends = true
    const got = await delivered(w, [
      { sends, arrange: () => set("env-y") },
      {
        sends,
        arrange: () => {
          mkdirSync(join(board, `distribute.json.${process.pid}.tmp`, "x"), { recursive: true })
          breakPolicy(w)
        },
      },
      {
        sends,
        arrange: () => {
          set(B.id)
          writeFileSync(policy, whole)
        },
      },
      {
        sends,
        arrange: () => {
          set("env-y")
          breakPolicy(w)
        },
      },
    ])
    assert.deepEqual(
      got.map((texts) => texts.filter((text) => text === "self 칸").length),
      [0, 1, 0, 1],
    )
  })

  for (const [name, text, damage] of [
    ["머신 정책의 self", "self 칸", (w: World) => breakPolicy(w)],
    ["후보에서 뺀 인스턴스", "env-z", (w: World) => writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id }, { id: "env-z" }] } }))],
  ] as const) {
    // 문제를 알려 기록에 적은 뒤, 고친 틱에만 기록에 쓰지 못한다
    const fixedWhileBlocked = async (w: World, after: Array<{ sends: boolean; arrange?: () => void }>) => {
      const files = [w.a.env.ORCH_MULTI_MAC_POLICY!, w.a.machineConfig].map((file) => [file, readFileSync(file, "utf8")])
      const board = join(w.a.repo, ".orch", "store", "board")
      mkdirSync(board, { recursive: true })
      const blocked = join(board, `distribute.json.${process.pid}.tmp`)
      const fix = () => {
        mkdirSync(join(blocked, "x"), { recursive: true })
        for (const [file, whole] of files) writeFileSync(file, whole)
        enqueue(w.a, "w1", "feat-a", -15)
      }
      const unblock = () => rmSync(blocked, { recursive: true })
      return {
        got: await delivered(w, [
          { sends: true, arrange: () => damage(w) },
          { sends: true, arrange: fix },
          ...after.map((row, i) => (i === 0 ? { ...row, arrange: () => (unblock(), row.arrange?.()) } : row)),
        ]),
      }
    }

    test(`${name} 문제를 고친 틱에 기록을 비우지 못해도 기다리던 기능을 넘긴다`, async () => {
      const w = world()
      await fixedWhileBlocked(w, [])
      assert.deepEqual([box(w).length, waits(w.a).length], [1, 0])
    })

    test(`${name} 문제를 고친 틱에만 기록을 비우지 못했어도 다시 생기면 다시 알린다`, async () => {
      const w = world()
      const { got } = await fixedWhileBlocked(w, [{ sends: true, arrange: () => damage(w) }, { sends: true }])
      assert.deepEqual(
        got.map((texts) => texts.filter((one) => one === text).length),
        [1, 0, 1, 0],
      )
    })
  }

  test("알린 문제를 기록하지 못하는 동안 이유가 바뀌면 바뀐 이유를 알린다", async () => {
    const w = world()
    mkdirSync(join(w.a.repo, ".orch", "store", "board", "distribute.json"), { recursive: true })
    const set = (id: string) => writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id }] } }))
    const sends = true
    const got = await delivered(w, [{ sends, arrange: () => set("env-y") }, { sends, arrange: () => set("env-z") }, { sends }])
    assert.deepEqual(
      got.map((texts) => texts.filter((text) => text !== "기록하지 못했다")),
      [["env-y"], ["env-z"], []],
    )
  })

  test("설정 문제가 다른 문제로 바뀌면 새로 알리고, 풀리면 조용히 넘어가며, 같은 문제가 다시 생기면 다시 알린다", async () => {
    const w = world()
    const set = (distribute: unknown) => writeFileSync(join(w.a.repo, ".orch", "config.json"), JSON.stringify({ distribute }))
    const told = []
    for (const [minute, value] of [{ enabled: "예" }, { enabled: true, instances: "env-b" }, { enabled: true }, { enabled: "예" }].entries()) {
      set(value)
      told.push(kinds(await tick(w.a, minute)))
    }
    assert.deepEqual(told, [["DISTRIBUTE-CONFIG"], ["DISTRIBUTE-CONFIG"], [], ["DISTRIBUTE-CONFIG"]])
  })

  test("상대가 여럿이면 후보마다 그 상대의 주소로 경계를 확인해, 다른 상대가 막혀도 허용된 상대로 넘긴다", async () => {
    const w = world()
    const C = { id: "env-c", environment: "mac-c", coordinator: "term_cccc" }
    const policy = JSON.parse(readFileSync(w.a.env.ORCH_MULTI_MAC_POLICY!, "utf8")) as { peers: object[]; repos: object[] }
    policy.peers.unshift({ id: C.id, names: [C.environment], addresses: ["100.64.0.10"] })
    // 머신 정책이 허용한 C 의 코디네이터는 저장소에 등록한 것과 다르다
    policy.repos.unshift({ repo: SLUG, peer: C.id, coordinators: ["term_other"] })
    writeFileSync(w.a.env.ORCH_MULTI_MAC_POLICY!, JSON.stringify(policy))
    const file = join(w.a.repo, ".orch", "peer-boundary.json")
    writeFileSync(file, JSON.stringify({ version: 1, peers: [C, ...(JSON.parse(readFileSync(file, "utf8")) as { peers: object[] }).peers] }))
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: C.id }, { id: B.id }] } }))
    enqueue(w.a, "w1", "feat-a")
    const done = await tick(w.a, 15)
    assert.deepEqual(kinds(done), ["DISTRIBUTE-CONFIG", "DISTRIBUTED"])
    assert.match(done.notices[0].text, /후보에서 뺀 인스턴스가 있다\. env-c: /)
    assert.doesNotMatch(done.notices[0].text, /env-b: /)
    assert.deepEqual(
      box(w).map((m) => m.to),
      [B.environment],
    )
  })

  test("검증한 에이전트 세션이 띄우지 않은 루프는 상대에게 보내지 못하고 이유를 알린다", async () => {
    const w = world()
    enqueue(w.a, "w1", "feat-a")
    const env = { ...w.a.env }
    delete env.CLAUDECODE
    const done = await tick({ ...w.a, env }, 15)
    assert.equal(done.notices[0].kind, "DISTRIBUTE-CONFIG")
    assert.match(done.notices[0].text, /정식 경계를 확인한 에이전트/)
    assert.equal(box(w).length, 0)
    assert.equal(waits(w.a).length, 1)
  })
})
