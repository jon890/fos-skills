// server_delete.ts 가 승인한 것만, 지우기 직전에 다시 확인한 뒤 잠금 아래에서 지우는지 본다(스펙 REQ2, REQ3, REQ4).

import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { describe, test } from "node:test"
import { overlayMarkdown } from "./server-samples.ts"
import { Flow, ID, NOW } from "./server-helpers.ts"
import { keptReason, parseImageItem } from "../scripts/server_delete.ts"

const at = (sec: number) => new Date(sec * 1000).toISOString()
const item = (tag: string, c: string) => `${tag}=${ID(c)}`

// 이미지 둘과 휴지통 항목 하나가 후보로 나온 서버
async function ready(config?: Record<string, unknown>): Promise<Flow> {
  const f = new Flow()
  f.server.images = [
    { id: ID("a"), tags: ["app:0"] },
    { id: ID("b"), tags: ["app:2", "app:3"] },
  ]
  f.trash("it's old")
  f.server.files.set(`${f.server.home}/.npm/x`, "x")
  if (config) f.configs({ host: "web", ...config })
  if (config?.lock) f.server.files.set(String(config.lock), "")
  const r = await f.classify()
  assert.equal(r.code, 0, r.stdout)
  return f
}
const sessions = { agents: [], logs: [], log_age_days: 30, orphans: { created: 1, orphans: [] } }
const removed = (f: Flow): string[] => f.server.text("docker image rm")

describe("이미지", () => {
  test("dry-run 은 지울 목록만 보이고 잠금도 잡지 않는다", async () => {
    const f = await ready()
    f.server.opened.length = 0
    const r = await f.delete("images", item("app:0", "a"), item("app:2", "b"))
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /지울 것 app:0\n태그만 뗌 app:2: 이미지는 app:3 로 남음/)
    assert.deepEqual(removed(f), [])
    assert.ok(!f.server.opened.flat().join(" ").includes("flock"))
  })

  test("--apply 는 공통 잠금을 잡고 태그를 하나씩 지우며 강제 옵션과 prune 을 쓰지 않는다", async () => {
    const f = await ready()
    const r = await f.delete("images", "--apply", item("app:0", "a"))
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(removed(f), ["docker image rm app:0"])
    assert.match(f.server.opened.at(-1)!.at(-1)!, /flock -E 76 -w 300 .*\/.* timeout -k 10 900 sh/)
    assert.deepEqual(f.server.text("prune"), [])
  })

  test("설정에 lock 이 있으면 이미지 삭제는 그 잠금도 이어서 잡고, 휴지통은 공통 잠금만 잡는다(REQ3)", async () => {
    const f = await ready({ lock: "/srv/ops.lock" })
    await f.delete("images", "--apply", item("app:0", "a"))
    assert.match(f.server.opened.at(-1)!.at(-1)!, /flock -E 76 .* flock -E 75 -w 300 .*\/srv\/ops\.lock/)
    await f.delete("trash", "--apply", "it's old")
    assert.doesNotMatch(f.server.opened.at(-1)!.at(-1)!, /ops\.lock/)
  })

  test("다른 정리나 배포가 잠금을 쥐고 있으면 지우지 않고 76, 75 로 끝난다", async () => {
    const f = await ready({ lock: "/srv/ops.lock" })
    for (const code of [76, 75]) {
      f.server.lockRefuse = code
      const r = await f.delete("images", "--apply", item("app:0", "a"))
      assert.equal(r.code, code)
      assert.match(r.stderr, /아무것도 지우지 않았다/)
    }
    assert.deepEqual(removed(f), [])
  })

  test("조사 뒤 컨테이너가 쓰거나, 태그가 옮겨 갔거나, 새로 받았거나, 조회가 실패하면 남긴다", async () => {
    const cases: [(f: Flow) => void, RegExp][] = [
      [(f) => f.server.used.push(ID("a")), /남김 app:0: 컨테이너가 쓰는 중/],
      [(f) => (f.server.images[0].id = ID("c")), /남김 app:0: 조사 뒤 다른 이미지를 가리킨다/],
      [(f) => (f.server.images[0].lastTag = at(NOW - 60)), /남김 app:0: 받거나 만든 지 24시간이 안 됐다/],
      [(f) => f.server.events.push({ Action: "pull", time: NOW - 60, Actor: { ID: "app:0" } }), /남김 app:0: 받거나 만든 지 24시간이 안 됐다/],
      [(f) => (f.server.before = (a) => (a[1] === "events" ? { code: 1 } : null)), /남김 app:0: 그사이 새로 받았는지 확인하지 못함/],
      [(f) => (f.server.before = (a) => (a[1] === "ps" ? { code: 1 } : null)), /남김 app:0: 컨테이너가 쓰는 이미지를 읽지 못함/],
      [(f) => (f.server.before = (a) => (a[1] === "image" && a[2] === "inspect" ? { stdout: "\n" } : null)), /남김 app:0: 지금 이미지 정보를 읽지 못함/],
    ]
    for (const [change, reason] of cases) {
      const f = await ready()
      change(f)
      const r = await f.delete("images", "--apply", item("app:0", "a"))
      assert.match(r.stdout, reason)
      assert.deepEqual(removed(f), [])
    }
  })

  test("조사 뒤 docker 가 다른 서버의 엔진을 가리키면 거부한다", async () => {
    const f = await ready()
    f.server.dockerHost = "ssh://prod.example.com"
    const r = await f.delete("images", "--apply", item("app:0", "a"))
    assert.equal(r.code, 5)
    assert.deepEqual(removed(f), [])
  })

  test("설정이 가리키는 이미지를 지우기 직전에 다시 읽어, 배포가 바꿨으면 남기고 못 읽으면 거부한다(REQ3)", async () => {
    const f = new Flow()
    f.server.node = "24.0.0"
    f.server.images = [{ id: ID("a"), tags: ["app:0"] }]
    f.server.files.set("/srv/ops.lock", "x")
    f.configs({ host: "web", checkout: "/srv/app", lock: "/srv/ops.lock", configured_images: { compose: ["compose.yaml"] } })
    const refs =
      (...names: string[]) =>
      () => ({ stdout: JSON.stringify({ sessions, configured_refs: { refs: names, unresolved: [] } }) })
    f.script = refs("app:1")
    assert.equal((await f.classify()).code, 0)
    f.script = refs("app:0")
    assert.match((await f.delete("images", "--apply", item("app:0", "a"))).stdout, /남김 app:0: 지금 설정이 가리킨다/)
    assert.match(f.sent.at(-1)!, /--only-images/)
    f.script = () => ({ code: 1 })
    assert.equal((await f.delete("images", "--apply", item("app:0", "a"))).code, 5)
    assert.deepEqual(removed(f), [])
  })

  test("조사 때 있던 잠금 파일이 지울 때 없으면 24시간이 안 된 이미지를 남기고, 있으면 지운다(REQ3)", async () => {
    const flow = async () => {
      const f = new Flow()
      f.server.node = "24.0.0"
      f.server.images = [
        { id: ID("a"), tags: ["pulled:1"] },
        { id: ID("b"), tags: ["tagged:1"], lastTag: at(NOW - 60) },
        { id: ID("c"), tags: ["old:1"] },
      ]
      f.server.events = [{ Action: "pull", time: NOW - 60, Actor: { ID: "pulled:1" } }]
      f.server.files.set("/srv/ops.lock", "x")
      f.configs({ host: "web", checkout: "/srv/app", lock: "/srv/ops.lock", configured_images: { compose: ["compose.yaml"] } })
      f.script = () => ({ stdout: JSON.stringify({ sessions, configured_refs: { refs: ["app:1"], unresolved: [] } }) })
      assert.equal((await f.classify()).code, 0)
      return f
    }
    const items = [item("pulled:1", "a"), item("tagged:1", "b"), item("old:1", "c")]
    const gone = await flow()
    gone.server.files.delete("/srv/ops.lock")
    assert.match((await gone.delete("images", ...items)).stdout, /남김 pulled:1: .*24시간.*\n남김 tagged:1: .*24시간.*\n지울 것 old:1/, "dry-run 도 같은 답이다")
    const r = await gone.delete("images", "--apply", ...items)
    assert.match(r.stdout, /남김 pulled:1: .*24시간.*\n남김 tagged:1: .*24시간/)
    assert.deepEqual(removed(gone), ["docker image rm old:1"])
    assert.ok(!gone.server.files.has("/srv/ops.lock"))
    const held = await flow()
    await held.delete("images", "--apply", ...items)
    assert.equal(removed(held).length, 3)
  })

  test("앞 이미지를 지우는 동안 뒤 이미지를 컨테이너가 쓰게 되면 남긴다", async () => {
    const f = await ready()
    f.server.before = (a) => {
      if (a[2] === "rm") f.server.used.push(ID("b"))
      return null
    }
    const r = await f.delete("images", "--apply", item("app:0", "a"), item("app:2", "b"))
    assert.match(r.stdout, /지움 app:0\n남김 app:2: 컨테이너가 쓰는 중/)
  })

  test("지우는 중에 연결이 끊기면 결과를 모른다고 알리고 남은 항목을 지우지 않는다", async () => {
    const f = await ready()
    f.server.before = (a) => (a[2] === "rm" ? { drop: true } : null)
    const r = await f.delete("images", "--apply", item("app:0", "a"), item("app:2", "b"))
    assert.equal(r.code, 1)
    assert.match(r.stderr, /멈춤: app:0 를 지우는 중에 끊겨 결과를 모른다/)
    assert.equal(removed(f).length, 1)
  })

  test("승인 항목 꼴과 docker 의 거절 문구를 읽는다", () => {
    assert.deepEqual(parseImageItem(`localhost:5000/${item("a:1", "b")}`), ["localhost:5000/a:1", ID("b")])
    assert.deepEqual(parseImageItem(ID("b")), [ID("b"), ID("b")])
    for (const bad of ["a:1", `-f=${ID("b")}`, `=${ID("b")}`]) assert.equal(parseImageItem(bad), null, bad)
    assert.ok(keptReason("conflict: unable to delete abc (must be forced) - image is referenced in multiple repositories"))
    assert.ok(keptReason("conflict: unable to delete 2e (must be forced) - image is being used by stopped container 1f"))
    assert.equal(keptReason("Error response from daemon: no such image"), null)
  })
})

describe("휴지통과 캐시", () => {
  test("따옴표가 든 이름도 files 와 info 를 함께 지우고, 다른 파일은 두지 않은 채 남긴다", async () => {
    const f = await ready()
    f.server.files.set("/home/example-user/keep", "x")
    const r = await f.delete("trash", "--apply", "it's old")
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual([...f.server.files.keys()], ["/home/example-user/.npm/x", "/home/example-user/keep"])
  })

  test("조사 뒤 같은 이름의 다른 파일이 들어왔으면 남긴다", async () => {
    const f = await ready()
    f.trash("it's old", "2026-12-24T11:00:00")
    assert.match((await f.delete("trash", "--apply", "it's old")).stdout, /남김 it's old: 조사 뒤 같은 이름의 다른 파일/)
    assert.deepEqual(f.server.text("rm -rf"), [])
  })

  test("npm 캐시는 npm 명령으로만 지운다", async () => {
    const f = await ready()
    assert.equal((await f.delete("cache", "npm")).stdout, "돌릴 명령 npm cache clean --force\n")
    assert.deepEqual(f.server.text("npm cache"), [])
    assert.equal((await f.delete("cache", "--apply", "npm")).code, 0)
    assert.deepEqual(f.server.text("npm cache"), ["npm cache clean --force"])
  })
})

describe("실행 차단", () => {
  test("승인 파일에 없는 항목은 종류와 관계없이 거부한다", async () => {
    const f = await ready()
    const cases: [string, ...string[]][] = [
      ["images", item("nginx:1", "f")],
      ["images", item("app:0", "f")],
      ["images", "app:0"],
      ["trash", "../../x"],
      ["trash", "없던 것"],
      ["cache", "pnpm"],
      ["backup", "db"],
      ["worktrees", "--survey", f.file("git.json"), "/srv/wt"],
      ["hermes", "default:a"],
    ]
    for (const [kind, ...args] of cases) {
      const r = await f.delete(kind, "--apply", ...args)
      assert.equal(r.code, 5, `${kind} ${args.join(" ")}`)
      assert.match(r.stderr, /후보로 나오지 않은 항목이다/)
    }
    assert.deepEqual([removed(f), f.server.text("rm -rf"), f.sent], [[], [], []])
  })

  test("설정에 문제가 있던 서버의 승인 파일로는 dry-run 도 하지 않는다(REQ3)", async () => {
    const f = new Flow()
    f.trash("a")
    f.configs({ host: "web", back: 1 })
    await f.classify()
    const r = await f.delete("trash", "a")
    assert.equal(r.code, 5)
    assert.match(r.stderr, /조사에서 막혔다\(설정 파일\)/)
  })

  test("조사한 뒤 설정 파일을 고치거나 새로 등록하면 거부한다(REQ3)", async () => {
    const changed = await ready({ lock: "/srv/ops.lock" })
    writeFileSync(changed.file("config-0.md"), overlayMarkdown({ host: "web", owned_images: [{ pattern: "app*", owner: "x" }] }))
    const added = await ready()
    added.configs({ host: "web" })
    for (const f of [changed, added]) {
      const r = await f.delete("images", "--apply", item("app:0", "a"))
      assert.equal(r.code, 5)
      assert.match(r.stderr, /조사한 뒤 설정 파일이 바뀌었다/)
      assert.deepEqual(removed(f), [])
    }
  })

  test("다른 대상 파일로 만든 승인 파일이나, 접속한 서버와 사용자가 조사 때와 다르면 거부한다(REQ3)", async () => {
    const swapped = await ready()
    await swapped.target("--host", "other")
    const machine = await ready()
    machine.server.machineId = "m-2"
    const user = await ready()
    user.server.uid = 0
    for (const [f, reason] of [
      [swapped, /이 대상 파일로 조사한 것이 아니다/],
      [machine, /조사한 서버와 다른 서버에 접속했다/],
      [user, /다른 사용자로 접속했다/],
    ] as [Flow, RegExp][]) {
      const r = await f.delete("trash", "--apply", "it's old")
      assert.equal(r.code, 5)
      assert.match(r.stderr, reason)
      assert.deepEqual(f.server.text("rm -rf"), [])
    }
  })

  test("다른 서버의 조사 파일은 분류하지 않는다(REQ3)", async () => {
    const f = await ready()
    await f.target("--host", "other")
    const r = await f.run("server_classify", [f.file("survey.json"), "--target", f.file("target.json")])
    assert.equal(r.code, 2)
    assert.match(r.stderr, /이 대상 파일로 조사한 것이 아니다/)
  })

  test("브랜치 삭제는 분류가 쓴 파일이 아니면 거부한다", async () => {
    const plain = await ready()
    writeFileSync(plain.file("git.json"), '[{"repo":"/srv/app"}]\n')
    const r = await plain.delete("branches", "--survey", plain.file("git.json"), "--apply")
    assert.equal(r.code, 5)
    assert.match(r.stderr, /server_classify\.ts 가 쓴 파일과 다르다/)
  })
})

describe("서버로 스크립트를 보내는 삭제", () => {
  test("백업은 두 잠금을 잡고 remote_delete.ts 로, --keep 과 승인 파일을 함께 넘긴다", async () => {
    const f = new Flow()
    f.server.node = "24.0.0"
    f.server.files.set("/srv/ops.lock", "")
    f.configs({ host: "web", lock: "/srv/ops.lock", backup: { root: "/srv/backup" } })
    f.script = () => ({ stdout: JSON.stringify({ sessions, backups: { root: "/srv/backup", rows: [{ label: "db", rule: null, entries: [], size: 1, complete: true }] } }) })
    assert.equal((await f.classify()).code, 0)
    f.script = () => ({ stdout: "지움\n" })
    const r = await f.delete("backup", "--apply", "--keep", "3", "db")
    assert.equal(r.code, 0, r.stderr)
    const body = f.sent.at(-1)!
    assert.match(body, /flock -E 76 .* flock -E 75 .*ops\.lock.* env MACHINE_CLEANUP_LOCK_HELD=1 node .*remote_delete\.ts/)
    assert.match(body.replaceAll("'\\''", "'"), /'backup' '--config' 'input\/1-config\.json' '--keep' '3' '--clearance' 'input\/0-clearance\.json' '--apply' '--' 'db'/)
    f.script = () => ({ code: 75 })
    const busy = await f.delete("backup", "--apply", "db")
    assert.equal(busy.code, 75)
    assert.match(busy.stderr, /아무것도 지우지 않았다/)
    f.script = () => ({ code: 255, stdout: "지움 /srv/backup/db\n" })
    const cut = await f.delete("backup", "--apply", "db")
    assert.equal(cut.code, 1, "도중에 끊기면 지우지 않았다고 하지 않는다")
    assert.match(cut.stderr, /일부를 지웠을 수 있다/)
    assert.doesNotMatch(cut.stderr, /지우지 않았다|돌지 않았다/)
  })
})

describe("이 컴퓨터가 리눅스인 경우(REQ4)", () => {
  test("ssh 없이 같은 조사, 분류, 삭제가 돈다", async () => {
    const f = new Flow()
    f.trash("a")
    f.server.images = [{ id: ID("a"), tags: ["app:0"] }]
    assert.equal((await f.classify("--local")).code, 0)
    assert.equal((await f.delete("trash", "--apply", "a")).code, 0)
    assert.equal((await f.delete("images", "--apply", item("app:0", "a"))).code, 0)
    assert.deepEqual([...f.server.files.keys(), ...f.server.images], [])
    assert.ok(f.server.opened.every(([command]) => command === "sh"))
  })
})
