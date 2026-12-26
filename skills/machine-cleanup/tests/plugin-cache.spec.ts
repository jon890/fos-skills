// survey_plugin_cache 와 delete_plugin_cache 의 명령 경계 테스트. 임시 홈의 플러그인 캐시만 쓰고, ps 는 가짜다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { pruneOldVersions, type PruneOptions } from "../scripts/delete_plugin_cache.ts"
import { sessionStarts } from "../scripts/lib/plugin_cache.ts"
import { Sandbox, withUndeletable, withUnstatable, write } from "./helpers.ts"
import { withHost } from "./host.ts"

const OLD = Date.now() / 1000 - 7 * 86400

function setup() {
  const box = new Sandbox()
  const plugins = join(box.home, ".claude", "plugins")
  const cache = join(plugins, "cache")
  mkdirSync(cache, { recursive: true })
  // Orca 프로필 두 개가 같은 plugins 폴더를 가리키는 링크다
  for (const id of ["p1", "p2"]) {
    const home = join(box.home, "Library", "Application Support", "orca", "claude-profiles", id, "home")
    mkdirSync(home, { recursive: true })
    symlinkSync(plugins, join(home, "plugins"))
  }
  const real = realpathSync(cache)
  // 버전 폴더 하나. 파일 크기는 bytes 이고 파일과 폴더의 수정 시각은 일주일 전이다
  const version = (key: string, bytes = 100) => {
    const file = write(join(cache, key, "file.bin"), "x".repeat(bytes))
    utimesSync(file, OLD, OLD)
    utimesSync(join(cache, key), OLD, OLD)
    return join(real, key)
  }
  const record = (entries: Record<string, string>) => {
    const pluginsMap: Record<string, object[]> = {}
    for (const [id, ver] of Object.entries(entries)) {
      const [name, mkt] = id.split("@")
      pluginsMap[id] = [{ scope: "user", installPath: join(box.home, "Library/Application Support/orca/claude-profiles/p1/home/plugins/cache", mkt, name, ver), version: ver }]
    }
    write(join(plugins, "installed_plugins.json"), JSON.stringify({ version: 2, plugins: pluginsMap }))
  }
  const ps = box.fake("ps", [{ stdout: "" }])
  const running = (lines: string[]) => ps.setRules([{ stdout: lines.map((l) => `${l}\n`).join("") }])
  const out = join(box.root, "cache.json")
  const survey = (args: string[] = []) => box.run("survey_plugin_cache", ["--json-out", out, ...args])
  const items = (): any[] => JSON.parse(readFileSync(out, "utf8")).items
  const del = (args: string[] = [], input = out) => box.run("delete_plugin_cache", [input, ...args])
  return { box, plugins, cache, real, version, record, running, ps, out, survey, items, del }
}

describe("survey_plugin_cache", () => {
  test("프로필 링크로 같은 캐시를 가리키면 한 번만 세고, 설치 기록 버전과 실행 중 버전을 빼고 나머지를 후보로 쓴다", () => {
    const { real, version, record, running, survey, items } = setup()
    version("mkt/tool/1.0.0")
    version("mkt/tool/1.1.0")
    version("mkt/tool/1.2.0")
    record({ "tool@mkt": "1.2.0" })
    running(["  101 node /x/orca/claude-profiles/p2/home/plugins/cache/mkt/tool/1.1.0/hooks/run.js"])
    const done = survey()
    assert.equal(done.code, 0, done.stderr)
    assert.ok(done.stdout.includes("(링크 2개가 같은 곳을 가리킴, 크기는 한 번만 셌다)"), done.stdout)
    assert.ok(done.stdout.includes("설치 기록: 1.2.0  실행 중(PID 수): 1.1.0(1)"), done.stdout)
    assert.deepEqual(
      items().map((i) => i.path),
      [join(real, "mkt/tool/1.0.0")],
    )
    assert.equal(items()[0].size_bytes, 100)
  })

  test("캐시가 plugins/cache 가 없는 실제 경로를 가리키는 링크이면 그 실제 경로로 실행 중인 버전도 남긴다", () => {
    const { box, version, record, running, survey, items } = setup()
    const shared = join(box.root, "shared-cache")
    mkdirSync(shared)
    const cacheLink = join(box.home, ".claude", "plugins", "cache")
    rmSync(cacheLink, { recursive: true })
    symlinkSync(shared, cacheLink)
    version("mkt/tool/1.0.0")
    version("mkt/tool/2.0.0")
    record({ "tool@mkt": "2.0.0" })
    running([`  9 node ${realpathSync(shared)}/mkt/tool/1.0.0/run.js`])
    const done = survey()
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(items(), [])
  })

  test("설치 기록의 installPath 가 plugins/cache 가 없는 캐시 실제 경로이고 version 이 없어도 그 설치본을 남긴다", () => {
    const { box, plugins, version, survey, items } = setup()
    const shared = join(box.root, "shared-cache")
    mkdirSync(shared)
    const cacheLink = join(plugins, "cache")
    rmSync(cacheLink, { recursive: true })
    symlinkSync(shared, cacheLink)
    version("mkt/tool/1.0.0")
    write(join(plugins, "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "tool@mkt": [{ scope: "user", installPath: `${realpathSync(shared)}/mkt/tool/1.0.0` }] } }))
    const done = survey()
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(items(), [])
  })

  test("설치 기록이 없는 플러그인은 버전 폴더가 모두 후보이고 그 사실을 표시한다", () => {
    const { version, record, survey, items } = setup()
    version("mkt/gone/0.1.0")
    record({})
    const done = survey()
    assert.equal(done.code, 0, done.stderr)
    assert.ok(done.stdout.includes("(설치 기록이 없어 플러그인의 버전 폴더가 모두 후보다)"), done.stdout)
    assert.equal(items().length, 1)
  })

  test("링크 버전은 후보에 넣지 않고, 실행 중 프로세스가 링크 이름을 쓰면 링크가 가리키는 폴더도 남긴다", () => {
    const { cache, version, record, running, survey, items } = setup()
    version("mkt/tool/2.0.0")
    version("mkt/tool/3.0.0")
    symlinkSync("2.0.0", join(cache, "mkt/tool/1.9.0"))
    record({ "tool@mkt": "3.0.0" })
    running(["  7 node /h/.claude/plugins/cache/mkt/tool/1.9.0/x.js"])
    const done = survey()
    assert.equal(done.code, 0, done.stderr)
    assert.ok(done.stdout.includes("2개, 링크 1개"), done.stdout)
    assert.deepEqual(items(), [])
  })

  test("실패한 설치의 임시 폴더는 오래됐으면 후보이고, 최근에 바뀌었으면 설치 중일 수 있어 뺀다", () => {
    const { cache, real, version, record, survey, items } = setup()
    version("mkt/tool/1.0.0")
    version("mkt/tool/0.9.0.tmp~aaaa")
    write(join(cache, "mkt/tool/1.1.0.tmp~bbbb", "file.bin"), "new")
    record({ "tool@mkt": "1.0.0" })
    const done = survey()
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(
      items().map((i) => [i.path, i.kind]),
      [[join(real, "mkt/tool/0.9.0.tmp~aaaa"), "tmp"]],
    )
    assert.ok(done.stdout.includes("(임시 폴더 1개 포함)"), done.stdout)
  })

  test("방금 만든 빈 임시 폴더는 파일 시각이 없어도 설치 중일 수 있어 뺀다", () => {
    const { cache, version, record, survey, items } = setup()
    version("mkt/tool/1.0.0")
    mkdirSync(join(cache, "mkt/tool/1.1.0.tmp~cccc"))
    record({ "tool@mkt": "1.0.0" })
    const done = survey()
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(items(), [])
  })

  test("설치 기록을 읽지 못하면 종료 코드 1 이고 후보 파일을 쓰지 않는다", () => {
    const { plugins, version, survey, out } = setup()
    version("mkt/tool/1.0.0")
    write(join(plugins, "installed_plugins.json"), "{broken")
    const done = survey()
    assert.equal(done.code, 1)
    assert.ok(done.stderr.includes("쓰는 버전을 확인하지 못해 정리 후보를 만들지 않았다"), done.stderr)
    assert.ok(!existsSync(out))
  })

  test("ps 가 실패하면 종료 코드 1 이고 후보 파일을 쓰지 않는다", () => {
    const { version, record, ps, survey, out } = setup()
    version("mkt/tool/1.0.0")
    record({})
    ps.setRules([{ code: 1, stderr: "boom" }])
    const done = survey()
    assert.equal(done.code, 1)
    assert.ok(!existsSync(out))
  })
})

describe("delete_plugin_cache", () => {
  test("dry-run 은 지우지 않고 삭제 예정만 보인다", () => {
    const { version, record, survey, del } = setup()
    const old = version("mkt/tool/1.0.0")
    version("mkt/tool/2.0.0")
    record({ "tool@mkt": "2.0.0" })
    assert.equal(survey().code, 0)
    const done = del()
    assert.equal(done.code, 0, done.stderr)
    assert.ok(done.stdout.startsWith("## dry-run (변경 없음, 실제 삭제는 --apply)\n"), done.stdout)
    assert.ok(done.stdout.includes(`[삭제 예정]`) && done.stdout.includes(old), done.stdout)
    assert.ok(existsSync(old))
  })

  test("--apply 는 조사 목록의 폴더만 지우고, 조사 뒤 생긴 버전 폴더는 남긴다", () => {
    const { version, record, survey, del } = setup()
    const old = version("mkt/tool/1.0.0")
    const kept = version("mkt/tool/2.0.0")
    record({ "tool@mkt": "2.0.0" })
    assert.equal(survey().code, 0)
    const late = version("mkt/tool/0.5.0")
    const done = del(["--apply"])
    assert.equal(done.code, 0, done.stderr)
    assert.ok(!existsSync(old))
    assert.ok(existsSync(kept) && existsSync(late))
    assert.ok(done.stdout.includes("\n## 합계\n   1개"), done.stdout)
  })

  test("조사 뒤 그 버전을 쓰는 프로세스가 새로 생기면 지우지 않고 남긴다", () => {
    const { version, record, running, survey, del } = setup()
    const old = version("mkt/tool/1.0.0")
    record({})
    assert.equal(survey().code, 0)
    running(["  55 claude --plugin-dir /h/.claude/plugins/cache/mkt/tool/1.0.0"])
    const done = del(["--apply"])
    assert.equal(done.code, 0, done.stderr)
    assert.ok(existsSync(old))
    assert.ok(done.stdout.includes("[유지]") && done.stdout.includes("지금 설치 기록이 가리키거나 실행 중 프로세스가 쓴다"), done.stdout)
  })

  test("조사 뒤 설치 기록이 그 버전을 가리키면 지우지 않고 남긴다", () => {
    const { version, record, survey, del } = setup()
    const old = version("mkt/tool/1.0.0")
    record({})
    assert.equal(survey().code, 0)
    record({ "tool@mkt": "1.0.0" })
    assert.equal(del(["--apply"]).code, 0)
    assert.ok(existsSync(old))
  })

  test("조사 뒤 오래된 임시 폴더에 설치가 다시 쓰기 시작하면 지우지 않고 남긴다", () => {
    const { cache, version, record, survey, del, items } = setup()
    version("mkt/tool/1.0.0")
    const tmp = version("mkt/tool/1.1.0.tmp~dddd")
    record({ "tool@mkt": "1.0.0" })
    assert.equal(survey().code, 0)
    assert.equal(items().length, 1)
    write(join(cache, "mkt/tool/1.1.0.tmp~dddd", "file.bin"), "fresh")
    const done = del(["--apply"])
    assert.equal(done.code, 0, done.stderr)
    assert.ok(existsSync(tmp))
    assert.ok(done.stdout.includes("임시 폴더가 최근에 바뀌어 설치 중일 수 있다"), done.stdout)
  })

  test("같은 이름으로 다시 만들어진 폴더는 조사 때와 달라 남긴다", () => {
    const { version, record, survey, del } = setup()
    const old = version("mkt/tool/1.0.0")
    record({})
    assert.equal(survey().code, 0)
    rmSync(old, { recursive: true })
    version("mkt/tool/1.0.0")
    const done = del(["--apply"])
    assert.equal(done.code, 0, done.stderr)
    assert.ok(existsSync(old))
    assert.ok(done.stdout.includes("조사 때와 다른 폴더다"), done.stdout)
  })

  test("목록의 경로를 캐시 밖으로 바꾸면 지우지 않는다", () => {
    const { box, version, record, survey, del, items, out } = setup()
    version("mkt/tool/1.0.0")
    record({})
    assert.equal(survey().code, 0)
    const outside = write(join(box.root, "outside", "keep.txt"), "k")
    const [item] = items()
    write(out, JSON.stringify({ items: [{ ...item, path: join(box.root, "outside") }] }))
    const done = del(["--apply"])
    assert.equal(done.code, 0, done.stderr)
    assert.ok(existsSync(outside))
    assert.ok(done.stdout.includes("캐시의 <마켓>/<플러그인>/<이름> 을 가리키지 않는다"), done.stdout)
  })

  test("지우기 직전에 ps 가 실패하면 아무것도 지우지 않고 종료 코드 1 이다", () => {
    const { version, record, ps, survey, del } = setup()
    const old = version("mkt/tool/1.0.0")
    record({})
    assert.equal(survey().code, 0)
    ps.setRules([{ code: 1 }])
    const done = del(["--apply"])
    assert.equal(done.code, 1)
    assert.ok(existsSync(old))
    assert.ok(done.stderr.includes("아무것도 지우지 않았다"), done.stderr)
  })

  test("조사 파일 형식이 아니면 종료 코드 2 다", () => {
    const { box, del } = setup()
    const bad = write(join(box.root, "bad.json"), JSON.stringify({ items: [{ path: 1 }] }))
    const done = del([], bad)
    assert.equal(done.code, 2)
    assert.ok(done.stderr.includes("형식이 아니다"), done.stderr)
    assert.equal(box.run("delete_plugin_cache").code, 2)
  })

  test("값 하나만 꼴이 틀려도 앞의 폴더까지 지우지 않는다", () => {
    const { version, record, survey, del, items, out } = setup()
    const old = version("mkt/tool/1.0.0")
    record({})
    assert.equal(survey().code, 0)
    const [item] = items()
    // JSON 의 1e999 는 유한한 수가 아니다
    const wrong = ["path", "cache", "marketplace", "plugin", "name", "dev", "ino", "birthtime_ns"]
      .map((key) => [key, "1"])
      .concat([
        ["size_bytes", '"x"'],
        ["size_bytes", "1e999"],
      ])
    for (const [key, value] of wrong) {
      write(out, JSON.stringify({ items: [item, { ...item, [key]: "@" }] }).replace('"@"', value))
      const done = del(["--apply"])
      assert.equal(done.code, 2, `${key}=${value}: ${done.stdout}`)
      assert.ok(existsSync(old), `${key}=${value}`)
    }
  })

  test("찾은 캐시가 아닌 곳, 폴더 이름이 아닌 값, dev 나 ino 하나만 다른 폴더는 지우지 않는다", () => {
    const { box, cache, real, version, record, survey, del, items, out } = setup()
    const old = version("mkt/tool/1.0.0")
    record({})
    assert.equal(survey().code, 0)
    const [item] = items()
    // 같은 폴더를 다른 캐시 경로로 준다. 식별 값은 모두 맞다
    const other = join(box.root, "other")
    symlinkSync(real, other)
    for (const [change, why] of [
      [{ cache: other, path: join(other, "mkt/tool/1.0.0") }, "지금 이 맥의 플러그인 캐시가 아니다"],
      [{ marketplace: "mkt/tool", plugin: "1.0.0", name: ".", path: `${real}/mkt/tool/1.0.0/.` }, "을 가리키지 않는다"],
      [{ plugin: "tool/1.0.0", name: "..", path: `${real}/mkt/tool/1.0.0/..` }, "을 가리키지 않는다"],
      [{ dev: "1" }, "조사 때와 다른 폴더다"],
      [{ ino: "1" }, "조사 때와 다른 폴더다"],
    ] as const) {
      write(out, JSON.stringify({ items: [{ ...item, ...change }] }))
      const done = del(["--apply"])
      assert.equal(done.code, 0, done.stderr)
      assert.ok(done.stdout.includes("[유지]") && done.stdout.includes(why), done.stdout)
      assert.ok(existsSync(join(cache, "mkt/tool/1.0.0/file.bin")), JSON.stringify(change))
    }
    assert.ok(existsSync(old))
  })

  test("조사 뒤 플러그인 폴더가 캐시 밖을 가리키는 링크로 바뀌면 지우지 않는다", () => {
    const { box, real, version, record, survey, del } = setup()
    version("mkt/tool/1.0.0")
    record({})
    assert.equal(survey().code, 0)
    // 폴더를 옮겨 dev, ino, 생성 시각은 그대로다
    const moved = join(box.root, "moved")
    renameSync(join(real, "mkt/tool"), moved)
    symlinkSync(moved, join(real, "mkt/tool"))
    const done = del(["--apply"])
    assert.ok(done.stdout.includes("링크이거나 링크를 거친 경로다"), done.stdout)
    assert.ok(existsSync(join(moved, "1.0.0/file.bin")))
  })

  test("권한이 없어 읽지 못한 폴더는 없다고 하지 않고, 남기며 1 로 끝난다", () => {
    const { version, record, survey, del } = setup()
    const locked = version("mkt/tool/1.0.0")
    record({})
    assert.equal(survey().code, 0)
    const done = withUnstatable(locked, () => del(["--apply"]))
    assert.ok(done.stdout.includes(`${locked}  확인하지 못함: [Errno 13] Permission denied\n`), done.stdout)
    assert.equal(done.code, 1, done.stderr)
    assert.ok(existsSync(locked))
  })

  test("이미 없는 폴더는 남긴 것으로, 지우지 못한 폴더는 실패로 세어 1 로 끝나고 오래된 임시 폴더까지 계속 지운다", () => {
    const { version, record, survey, del } = setup()
    const [gone, stuck] = [version("mkt/tool/1.0.0"), version("mkt/tool/1.1.0", 1024)]
    const removed = [version("mkt/tool/1.2.0", 1024), version("mkt/tool/1.3.0.tmp~aaaa", 1024)]
    record({})
    assert.equal(survey().code, 0)
    rmSync(gone, { recursive: true })
    const done = withUndeletable(stuck, () => del(["--apply"]))
    assert.equal(done.code, 1, done.stderr)
    assert.ok(done.stdout.startsWith("## 실행\n") && done.stdout.includes(`${gone}  이미 없다\n`), done.stdout)
    assert.ok(done.stdout.endsWith("\n## 합계\n   2개     2.0KB  삭제\n   1개     1.0KB  실패\n   1개    100.0B  유지\n"), done.stdout)
    assert.ok(existsSync(stuck) && !removed.some((path) => existsSync(path)))
  })
})

describe("pruneOldVersions", () => {
  const NOW = Date.now() / 1000

  function prune() {
    const s = setup()
    const retired = join(s.box.root, "state", "retired.json")
    const run = (options: Partial<PruneOptions> = {}) =>
      pruneOldVersions([s.plugins], { marketplace: "mkt", plugin: "tool", allRoots: [], readPs: () => "", sessions: () => [], now: NOW, retiredFile: retired, ...options })
    return { ...s, retired, run }
  }

  test("고른 마켓과 플러그인의 버전 폴더만 지우고 임시 폴더와 설치 기록 버전은 남긴다", () => {
    const s = prune()
    const old = s.version("mkt/tool/1.0.0")
    const kept = [s.version("mkt/tool/2.0.0"), s.version("mkt/other/1.0.0"), s.version("mkt2/tool/1.0.0"), s.version("mkt/tool/1.1.0.tmp~aaaa")]
    s.record({ "tool@mkt": "2.0.0" })
    assert.deepEqual(s.run({ retiredFile: undefined }), { removed: 1, bytes: 100, failed: 0 })
    assert.ok(!existsSync(old) && kept.every((path) => existsSync(path)))
  })

  test("다른 설정 폴더의 설치 기록이 가리키는 버전도 남긴다", () => {
    const s = prune()
    const old = s.version("mkt/tool/1.0.0")
    s.record({})
    const elsewhere = join(s.box.root, "profile", "plugins")
    write(join(elsewhere, "installed_plugins.json"), JSON.stringify({ plugins: { "tool@mkt": [{ version: "1.0.0" }] } }))
    assert.deepEqual(s.run({ allRoots: [elsewhere] }), { removed: 0, bytes: 0, failed: 0 })
    assert.ok(existsSync(old))
    // 갱신한 폴더의 설치 기록은 allRoots 에 없어도 읽는다
    s.record({ "tool@mkt": "1.0.0" })
    assert.equal(s.run({ allRoots: [] }).removed, 0)
    assert.ok(existsSync(old))
  })

  // 플러그인 자동 갱신은 이 꼴로 부른다. 쓰는 버전을 넘기지 않고 이 컴퓨터에서 찾게 한다
  test("설정 폴더, 프로세스, 세션을 넘기지 않으면 직접 찾아 쓰는 버전을 남기고, ps 가 실패하면 지우지 않는다", () => {
    const s = prune()
    const versions = ["1.0.0", "1.1.0", "1.2.0"].map((v) => s.version(`mkt/tool/${v}`))
    const [old, used, elsewhere] = versions
    s.record({})
    let [commands, sessions] = [`  101 node ${used}/run.js\n`, "  102 01:00 claude\n"]
    let failing = ""
    s.box.builtin("ps", ({ args }) => (args.at(-1)!.includes(failing || "없음") ? { code: 1 } : { stdout: args.at(-1)!.includes("etime=") ? sessions : commands }))
    const env = s.box.env({ CLAUDE_CONFIG_DIR: join(s.box.root, "profile") })
    write(join(s.box.root, "profile/plugins/installed_plugins.json"), JSON.stringify({ plugins: { "tool@mkt": [{ version: "1.2.0" }] } }))
    const run = () => withHost(() => pruneOldVersions([s.plugins], { marketplace: "mkt", plugin: "tool", retiredFile: s.retired }), { env }).value
    // 1분 전에 뜬 세션이 방금 빠진 버전을 읽고 있을 수 있다
    assert.equal(run().removed, 0)
    sessions = ""
    for (failing of ["command=", "etime="]) assert.throws(run, /ps/)
    assert.ok(versions.every((path) => existsSync(path)))
    failing = ""
    assert.equal(run().removed, 1)
    assert.deepEqual(
      [old, used, elsewhere].map((path) => existsSync(path)),
      [false, true, true],
    )
    commands = ""
    assert.equal(run().removed, 1)
    assert.ok(!existsSync(used) && existsSync(elsewhere))
  })

  test("지우지 못한 폴더는 failed 로, 재확인에서 남긴 폴더는 어느 쪽으로도 세지 않는다", () => {
    const s = prune()
    const [stuck, changed, old] = [s.version("mkt/tool/1.0.0"), s.version("mkt/tool/1.1.0"), s.version("mkt/tool/1.2.0")]
    s.record({})
    const remove = (path: string) => {
      if (path === stuck) {
        // 앞의 폴더를 지우는 사이에 뒤의 폴더가 다시 만들어진다
        renameSync(changed, join(s.box.root, "before"))
        s.version("mkt/tool/1.1.0")
        throw Object.assign(new Error("EPERM"), { code: "EPERM" })
      }
      rmSync(path, { recursive: true })
    }
    assert.deepEqual(s.run({ remove }), { removed: 1, bytes: 100, failed: 1 })
    assert.ok(existsSync(stuck) && existsSync(changed) && !existsSync(old))
  })

  test("빠진 시각 기록이 없거나 깨졌거나 숫자가 아니면 지금 빠진 것으로 보고 남긴다", () => {
    const s = prune()
    const old = s.version("mkt/tool/1.0.0")
    s.record({})
    // 세션이 하루 전부터 떠 있다. 그보다 먼저 빠진 기록이 있어야 지운다
    const sessions = () => [NOW - 86400]
    const body = (at: string) => `{${JSON.stringify(old)}: ${at}}`
    for (const text of [null, "{broken", "null", "1", `[${body("1")}]`, body('"1"'), body("null"), body("-1e999")]) {
      if (text !== null) write(s.retired, text)
      assert.equal(s.run({ sessions }).removed, 0, String(text))
      assert.ok(existsSync(old), String(text))
      assert.deepEqual(JSON.parse(readFileSync(s.retired, "utf8")), { [old]: NOW }, String(text))
    }
    write(s.retired, body("1"))
    assert.equal(s.run({ sessions }).removed, 1)
  })
})

test("설치 경로(claude/versions/<버전>)로 뜬 세션의 시작 시각도 읽는다", () => {
  assert.deepEqual(sessionStarts("  11  01:00 /Users/x/.local/share/claude/versions/2.1.358\n  12  02:00 /opt/other/versions/2.1.358\n", 1000), [940])
})
