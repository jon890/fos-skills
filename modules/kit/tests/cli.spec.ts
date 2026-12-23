// 명령줄 인자를 옛 Python 의 argparse 와 같은 뜻으로 읽는지 본다.

import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { parseCli, type Spec, UsageError } from "../cli.ts"

const SPEC = {
  options: [
    { name: "audit", value: false },
    { name: "staged", value: true },
    { name: "tasks-dir", value: true },
    { name: "skill", value: true, required: true, choices: ["spec", "technical-design"] },
  ],
  positionals: [{ name: "plan", nargs: "?" as const }],
}

const usage = (argv: string[]) => {
  try {
    parseCli(argv, SPEC)
    return null
  } catch (error) {
    if (error instanceof UsageError) return error.message
    throw error
  }
}

test("parseCli 는 argparse 의 옵션 해석을 따른다", () => {
  const ok = (argv: string[]) => parseCli(argv, SPEC)
  assert.deepEqual(ok(["--skill", "spec", "x"]).positionals, { plan: "x" })
  assert.deepEqual(ok(["x", "--skill=spec", "--aud"]).options, { skill: "spec", audit: true })
  assert.deepEqual(ok(["--skill", "spec", "--tasks-dir", "-5"]).options["tasks-dir"], "-5")
  assert.equal(ok(["--skill", "spec", "--", "-x"]).positionals.plan, "-x")
  assert.equal(ok(["--skill", "spec", "- x"]).positionals.plan, "- x")
  assert.equal(ok(["--skill", "spec", "--skill", "technical-design"]).options.skill, "technical-design")
  assert.equal(ok(["-h"]).help, true)
  assert.equal(ok(["--he"]).help, true)
  // 옵션 앞에서 비어 있던 위치 인자는 뒤 덩어리를 기다린다
  assert.equal(ok(["--audit", "x", "--skill", "spec"]).positionals.plan, "x")
  assert.match(usage(["--skill", "spec", "a", "--audit", "b"]) ?? "", /unrecognized arguments: b/)
  assert.match(usage(["--skill", "spec", "a", "b"]) ?? "", /unrecognized arguments: b/)
  assert.match(usage(["--skill", "spec", "--nope"]) ?? "", /unrecognized arguments: --nope/)
  assert.match(usage(["--skill", "spec", "-x"]) ?? "", /unrecognized arguments: -x/)
  assert.match(usage(["--skill"]) ?? "", /expected one argument/)
  assert.match(usage(["--skill", "spec", "--tasks-dir", "-x"]) ?? "", /expected one argument/)
  assert.match(usage(["--skill", "spec", "--audit=1"]) ?? "", /ignored explicit argument '1'/)
  assert.match(usage(["x"]) ?? "", /required: --skill/)
  assert.match(usage(["--skill", "unknown"]) ?? "", /invalid choice/)
  assert.match(usage(["--skill", "spec", "--s"]) ?? "", /ambiguous option: --s could match --staged, --skill/)
  // 값 자리의 `--` 는 값이 아니다
  assert.match(usage(["--skill", "--", "x"]) ?? "", /expected one argument/)
  assert.match(usage(["-hx"]) ?? "", /ignored explicit argument 'x'/)
})

describe("append, int, help 끄기", () => {
  const spec = {
    help: false,
    options: [
      { name: "skill", value: true, append: true },
      { name: "n", value: true, int: true },
      { name: "flag", value: false },
    ],
    positionals: [],
  }

  test("append 옵션은 값을 모두 모으고 접두로 줄여 쓸 수 있다", () => {
    assert.deepEqual(parseCli(["--sk", "a", "--skill=b", "--skill", "c"], spec).options.skill, ["a", "b", "c"])
  })

  test("int 옵션은 정수가 아니면 사용법 오류다", () => {
    assert.throws(() => parseCli(["--n", "x"], spec), new UsageError("argument --n: invalid int value: 'x'"))
    assert.equal(parseCli(["--n", " 7"], spec).options.n, " 7")
  })

  test("append 와 int 를 함께 쓰면 준 값마다 정수인지 본다", () => {
    const both: Spec = { options: [{ name: "n", value: true, append: true, int: true }], positionals: [] }
    assert.deepEqual(parseCli(["--n", "1", "--n", "2"], both).options.n, ["1", "2"])
    assert.throws(() => parseCli(["--n", "1", "--n", "x"], both), new UsageError("argument --n: invalid int value: 'x'"))
  })

  test("check 가 돌려준 문장은 사용법 오류가 된다", () => {
    const checked: Spec = { options: [{ name: "n", value: true, check: (text) => (text === "0" ? "0 은 안 된다" : null) }], positionals: [] }
    assert.equal(parseCli(["--n", "1"], checked).options.n, "1")
    assert.throws(() => parseCli(["--n", "0"], checked), new UsageError("argument --n: 0 은 안 된다"))
  })

  test("help 를 끄면 -h 는 모르는 옵션이다", () => {
    assert.throws(() => parseCli(["-h"], spec), UsageError)
    assert.throws(() => parseCli(["--help"], spec), UsageError)
    assert.equal(parseCli(["-h"], { ...spec, help: true }).help, true)
  })
})

describe("cli: nargs=+ 와 extend", () => {
  const spec: Spec = {
    options: [
      { name: "only", value: true, plus: true, choices: ["a", "b"] },
      { name: "kind", value: true, plus: true, extend: true, choices: ["x", "y"] },
      { name: "n", value: true, int: true },
      { name: "f", value: true, float: true },
      { name: "flag", value: false },
    ],
    positionals: [{ name: "file", nargs: 1 }],
  }
  const parse = (...argv: string[]) => parseCli(argv, spec)

  test("뒤따르는 낱말을 모두 먹고 옵션과 -- 에서 끊는다", () => {
    assert.deepEqual(parse("F", "--only", "a", "b").options.only, ["a", "b"])
    assert.deepEqual(parse("F", "--only", "a", "--flag").options.only, ["a"])
    assert.equal(parse("--only", "a", "--", "F").positionals.file, "F")
  })

  test("거듭 주면 plus 는 마지막, extend 는 이어 붙인다", () => {
    assert.deepEqual(parse("F", "--only", "a", "--only", "b").options.only, ["b"])
    assert.deepEqual(parse("F", "--kind", "x", "--kind", "y", "x").options.kind, ["x", "y", "x"])
  })

  test("=값은 값 하나다", () => {
    assert.deepEqual(parse("F", "--only=a").options.only, ["a"])
    assert.throws(() => parse("F", "--only=a", "b"), UsageError)
  })

  test("값 누락과 잘못된 값은 사용법 오류다", () => {
    for (const argv of [
      ["F", "--only"],
      ["F", "--only", "--flag"],
      ["--only", "a", "F"],
      ["F", "--only", "a", "z"],
      ["F", "--n", "1.5"],
      ["F", "--f", "x"],
      ["F", "--n", "--", "1"],
      ["F", "--kind", "x", "--", "y"],
    ])
      assert.throws(() => parse(...argv), UsageError, argv.join(" "))
    assert.throws(() => parse("F", "--only"), /expected at least one argument/)
    assert.throws(() => parse("F", "--only", "z"), /invalid choice: 'z' \(choose from 'a', 'b'\)/)
    assert.throws(() => parse("F", "--f", "x"), /invalid float value: 'x'/)
  })

  test("음수와 공백이 든 값은 위치 인자 꼴이라 값으로 먹는다", () => {
    assert.equal(parse("F", "--n", "-5").options.n, "-5")
    assert.equal(parse("F", "--f", "-1.5").options.f, "-1.5")
    assert.throws(() => parse("F", "--f", "-inf"), UsageError)
  })
})
