// nohup, timeout 같은 실행 도구로 감싼 명령을 대기열이 안쪽 명령과 같게 분류하는지 본다. 도구를 벗기는 규칙은 core/shell-args.ts 의 layers 다.

import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { compileHeavy } from "../core/heavy.ts"
import { classify, needOf, weightOf } from "./heavy-slot.ts"

// 도움말(orch slot heavy --help)이 권하는 대로 명령 맨 앞에 맞춘 정규식이다
const GRADLEW = "^(\\S*/)?gradlew(\\s|$)"
const LISTED = { exclusive: [GRADLEW], weights: { [GRADLEW]: 3 }, memory_gb: { [GRADLEW]: 4 }, light: ["^(cd|echo|ls)(\\s|$)", "^(\\S*/)?gradlew --stop$"] }
// heavy.require_slot 이 있으면 명령을 더 잘게 나누므로 두 저장소를 모두 본다
const REPOS = [LISTED, { ...LISTED, require_slot: [GRADLEW] }].map((body) => compileHeavy(body))

const judge = (argv: string[], heavy = REPOS[0]) => [classify(argv, heavy), weightOf(argv, heavy, 4).weight, needOf(argv, heavy)]
const HEAVY = ["exclusive", 3, 4]
const PLAIN = ["normal", 1, undefined]

const FRONTS = [
  ["timeout", "600"],
  ["stdbuf", "-oL"],
  ["nice", "-n", "5"],
  ["ionice", "-c", "3"],
  ["/usr/bin/time", "-o", "t.txt"],
  ["env", "A=x y"],
  ["env", "CHECK=/bin/bash -n"],
  ["nohup", "setsid", "-w", "timeout", "-k", "5", "10m"],
]

describe("실행 도구로 감싼 명령", () => {
  test("맨 앞에 맞춘 정규식으로도 안쪽 명령과 같은 분류, 무게, 메모리 값이 된다", () => {
    for (const heavy of REPOS)
      for (const inner of [
        ["./gradlew", "test"],
        ["bash", "-c", "cd backend && ./gradlew test"],
        ["bash", "-c", "./gradlew test"],
      ]) {
        assert.deepEqual(judge(inner, heavy), HEAVY)
        for (const front of FRONTS) assert.deepEqual(judge([...front, ...inner], heavy), HEAVY, [...front, ...inner].join(" "))
      }
  })

  test("`bash -c` 의 글 안에서 감싸도 같다", () => {
    for (const heavy of REPOS)
      for (const text of [
        "timeout 600 ./gradlew test",
        "cd web && timeout 600 ./gradlew test",
        "cd web && timeout -k 5 $T ./gradlew test",
        "/usr/bin/time -o t.txt ./gradlew test | tail",
        "(cd web; nohup nice -n 5 ./gradlew test)",
        "(nice ./gradlew test)",
        'env NODE_OPTIONS="--a --b" ./gradlew test',
        "nice bash -x ./gradlew test",
      ])
        for (const front of [[], ["nice"]]) assert.deepEqual(judge([...front, "bash", "-c", text], heavy), HEAVY, text)
  })

  test("`bash -lc` 의 글에서도 감싸지 않은 명령과 같다", () => {
    // heavy.require_slot 이 없는 저장소는 이런 셸의 글을 꺼내지 않아 첫 명령은 감싸지 않아도 보통 명령이다
    for (const front of ["", "nice "]) {
      const both = (text: string) => REPOS.map((heavy) => judge(["bash", "-lc", text], heavy))
      assert.deepEqual(both(`cd web && ${front}./gradlew test`), [HEAVY, HEAVY])
      assert.deepEqual(both(`${front}./gradlew test`), [PLAIN, HEAVY])
    }
  })

  test("정규식에는 원문을 댄다. 감싸지 않은 조각과 같다", () => {
    const heavy = compileHeavy({ exclusive: ['^\\./gradlew test --tests "a b"$'] })
    for (const front of ["", "nice "]) assert.equal(classify(["bash", "-c", `${front}./gradlew test --tests "a b"`], heavy), "exclusive")
  })

  test("도구를 넣어 적은 설정은 계속 맞고, 여러 값에 맞으면 가장 큰 값이다", () => {
    const heavy = compileHeavy({ exclusive: ["^timeout 600 \\./gradlew"], weights: { "^timeout ": 4, [GRADLEW]: 2 }, memory_gb: { "^timeout ": 1, [GRADLEW]: 3 } })
    assert.deepEqual(judge(["timeout", "600", "./gradlew", "test"], heavy), ["exclusive", 4, 3])
    assert.deepEqual(judge(["bash", "-c", "timeout 600 ./gradlew test"], heavy), ["exclusive", 4, 3])
    assert.deepEqual(judge(["./gradlew", "test"], heavy), ["normal", 2, 3])
  })

  test("안쪽 명령이 light 여도 감싼 명령은 가벼워지지 않는다", () => {
    for (const heavy of REPOS) {
      assert.equal(classify(["ls"], heavy), "light")
      for (const front of FRONTS) assert.equal(classify([...front, "ls"], heavy), "normal", front.join(" "))
      assert.equal(classify(["bash", "-c", "nice ls"], heavy), "normal")
    }
    const wrapped = compileHeavy({ exclusive: ["^timeout "], light: ["^ls"] })
    assert.equal(classify(["timeout", "5", "ls"], wrapped), "exclusive")
  })

  test("도구를 light 에 적었어도 안쪽이 exclusive 나 normal 에 맞으면 그 분류다", () => {
    const heavy = compileHeavy({ exclusive: [GRADLEW], normal: ["^pnpm build"], light: ["^nice "] })
    assert.equal(classify(["nice", "./gradlew", "test"], heavy), "exclusive")
    assert.equal(classify(["nice", "pnpm", "build"], heavy), "normal")
    assert.equal(classify(["nice", "ls"], heavy), "light")
  })

  test("무거운 명령이 실행되지 않는 인자, 따옴표 안의 글, `bash -n` 의 파일이면 무겁게 보지 않는다", () => {
    for (const argv of [
      ["grep", "-rn", "nohup", "./gradlew"],
      ["/usr/bin/time", "-o", "./gradlew", "make"],
      ["timeout", "600", "make", "./gradlew"],
      ["bash", "-c", "git commit -m 'nice ./gradlew test'"],
      ["git", "commit", "-m", "a; nice ./gradlew test"],
      ["bash", "-c", 'env MSG="run ./gradlew test" make'],
      ["bash", "-c", "/usr/bin/time -f '%e ./gradlew test' make"],
      ["bash", "-c", "cd web && sh -n ./gradlew"],
      ["bash", "-n", "./gradlew"],
      ["nice", "bash", "-x", "-nv", "./gradlew"],
      ["bash", "-no", "pipefail", "./gradlew"],
    ])
      for (const heavy of REPOS) assert.deepEqual(judge(argv, heavy), PLAIN, argv.join(" "))
  })

  test("셸의 `-n` 옵션만 문법 검사로 본다. `--norc`, 파일 뒤의 `-n`, 공백이 든 변수 값은 실행을 막지 않는다", () => {
    for (const heavy of REPOS) {
      for (const argv of [
        ["bash", "--norc", "./gradlew"],
        ["bash", "./gradlew", "-n"],
        ["env", "A=x y", "./gradlew", "test"],
      ])
        assert.deepEqual(judge(argv, heavy), HEAVY, argv.join(" "))
      for (const argv of [
        ["bash", "-xn", "./gradlew"],
        ["bash", "-n", "nohup", "./gradlew"],
      ])
        assert.deepEqual(judge(argv, heavy), PLAIN, argv.join(" "))
    }
  })
})
