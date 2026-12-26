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
        'cd backend && timeout -k 5 "$T" ./gradlew test',
        "/usr/bin/time -o 't 1.txt' ./gradlew test | tail",
        "(nice ./gradlew test)",
        "time (nice ./gradlew test)",
        "echo a; nohup \\\n  ./gradlew test",
        'nohup bash -c "nice ./gradlew test"',
      ])
        assert.deepEqual(judge(["bash", "-c", text], heavy), HEAVY, text)
  })

  test("도구의 옵션이나 값에 따옴표, 줄 이음, 명령 치환이 있어도 안쪽 명령을 찾는다", () => {
    for (const heavy of REPOS)
      for (const text of [
        "timeout \\\n 600 ./gradlew test",
        "cd backend && nice \\\n -n 5 ./gradlew test",
        '/usr/bin/time -f "%e|%M" ./gradlew test | tail',
        "/usr/bin/time -f '%e;%M' ./gradlew test",
        'env A="x && y" ./gradlew test',
        "timeout $(cat t.txt) ./gradlew test",
        "timeout $((60 * 10)) ./gradlew test",
        "echo don't; nice ./gradlew test",
        "env A=$'it\\'s; b' ./gradlew test",
        "timeout `cat t` ./gradlew test",
        'timeout "`cat t`" ./gradlew test',
        "timeout $(( (1+2) * 60 )) ./gradlew test",
        "timeout $(echo $(echo $(cat t))) ./gradlew test",
        "timeout ${T:-$(cat t | tail -1)} ./gradlew test",
        "timeout 600 2>err ./gradlew test",
        "nohup > out.txt 2>&1 ./gradlew test",
      ])
        assert.deepEqual(judge(["bash", "-c", text], heavy), HEAVY, text)
  })

  test("명령 치환과 안쪽 셸 호출의 글에서 감싼 명령도 찾는다", () => {
    for (const heavy of REPOS)
      for (const text of [
        'x=$(/usr/bin/time -f "%e|%M" ./gradlew test)',
        'x=$(cd b && /usr/bin/time -f "%e|%M" ./gradlew test)',
        "x=$(cd b && timeout \\\n 600 ./gradlew test)",
        "x=$(cd b && timeout $(cat t) ./gradlew test)",
        'echo "$(cd b && nice -n "$N" ./gradlew test)"',
        "echo `cd b && timeout $(cat t) ./gradlew test`",
        "(cd b; /usr/bin/time -f '%e;%M' ./gradlew test)",
        "bash -c \"cd b && /usr/bin/time -f '%e|%M' ./gradlew test\"",
        'bash -c "cd b && timeout $(cat t) ./gradlew test"',
        'cd b && bash -c "timeout \\\n 600 ./gradlew test"',
      ])
        assert.deepEqual(judge(["bash", "-c", text], heavy), HEAVY, text)
    // 주석의 따옴표가 뒤의 따옴표와 짝지어지지 않는다. 줄바꿈에서 나누는 것은 heavy.require_slot 이 있는 저장소뿐이다
    assert.deepEqual(judge(["bash", "-c", "# don't\ntimeout $(cat t) ./gradlew test\necho 'x'"], REPOS[1]), HEAVY)
  })

  test("도구로 감싼 셸 호출이 여러 겹이거나 짝이 없는 글자가 많아도 금방 끝난다", () => {
    const started = performance.now()
    assert.deepEqual(judge(["bash", "-c", `${"nice bash -c ".repeat(60)}./gradlew test`], REPOS[1]), HEAVY)
    assert.deepEqual(judge(["bash", "-c", `${'bash -c "$('.repeat(60)}nice ./gradlew test${')"'.repeat(60)}`], REPOS[1]), HEAVY)
    for (const mark of ["'", '"', "$(", "${", "`", "(", "\\"]) judge(["bash", "-c", `nice ${mark.repeat(20_001)}`], REPOS[1])
    const took = performance.now() - started
    assert.ok(took < 3_000, `${took}ms`)
  })

  test("옵션이 섞인 셸 호출의 글에서도 감싸지 않은 명령과 같다", () => {
    for (const shell of [
      ["bash", "-lc"],
      ["/bin/bash", "-c"],
      ["zsh", "-c"],
      ["bash", "-euo", "pipefail", "-c"],
    ])
      for (const heavy of REPOS) {
        const [plain, wrapped] = ["", "timeout 600 "].map((front) => judge([...shell, `cd b && ${front}./gradlew test`], heavy))
        assert.deepEqual([plain, wrapped], [HEAVY, HEAVY], shell.join(" "))
      }
    // heavy.require_slot 이 없는 저장소는 이런 셸의 글을 꺼내지 않으므로 첫 명령은 감싸지 않아도 보통 명령이다
    for (const front of ["", "nice "])
      assert.deepEqual(
        REPOS.map((heavy) => judge(["bash", "-lc", `${front}./gradlew test`], heavy)),
        [PLAIN, HEAVY],
        front,
      )
  })

  test("정규식에는 따옴표를 풀지 않은 원문을 댄다. 감싸지 않은 조각과 같다", () => {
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

  test("도구의 이름이나 무거운 명령이 다른 명령의 인자면 벗기지 않는다", () => {
    for (const argv of [
      ["grep", "-rn", "nohup", "./gradlew"],
      ["/usr/bin/time", "-o", "./gradlew", "make"],
      ["timeout", "600", "make", "./gradlew"],
      ["bash", "-c", "git commit -m 'nice ./gradlew test'"],
      ["bash", "-c", "grep nohup > ./gradlew test"],
      ["bash", "-c", "nice make # ./gradlew test"],
      ["git", "commit", "-m", "a; nice ./gradlew test"],
    ])
      for (const heavy of REPOS) assert.deepEqual(judge(argv, heavy), PLAIN, argv.join(" "))
  })
})
