// server_delete.ts 가 승인한 것만, 지우기 직전에 다시 확인한 뒤 잠금 아래에서 지우는지 본다(스펙 REQ2, REQ3, REQ4).

import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { overlayMarkdown } from "./server-samples.ts"
import { Flow, ID, NOW } from "./server-helpers.ts"
import { keptReason, notApproved, parseImageItem } from "../scripts/server_delete.ts"
import type { Clearance } from "../scripts/lib/server_state.ts"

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
    // 멈춘 컨테이너가 쓰는 이미지도 쓰는 중이다
    assert.deepEqual(f.server.text("docker ps").at(-1), "docker ps -aq --no-trunc")
    // 컨테이너가 하나도 없으면 빈 이름으로 묻지 않는다. docker 는 그 물음에 실패한다
    assert.deepEqual(f.server.text("docker inspect --format {{.Image}}"), [])
    assert.match(f.server.opened.at(-1)!.at(-1)!, /flock -E 76 -w 300 .*\/.* timeout -k 10 900 sh/)
    assert.deepEqual(f.server.text("prune"), [])
  })

  test("설정에 lock 이 있으면 이미지 삭제는 그 잠금도 이어서 잡고, 휴지통은 공통 잠금만 잡는다(REQ3)", async () => {
    const f = await ready({ lock: "/srv/ops.lock" })
    await f.delete("images", "--apply", item("app:0", "a"))
    assert.match(f.server.opened.at(-1)!.at(-1)!, /flock -E 76 .* flock -E 75 -w 300 .*\/srv\/ops\.lock/)
    for (const args of [
      ["trash", "--apply", "it's old"],
      ["cache", "--apply", "npm"],
    ] as const) {
      await f.delete(...args)
      assert.match(f.server.opened.at(-1)!.at(-1)!, /flock -E 76/)
      assert.doesNotMatch(f.server.opened.at(-1)!.at(-1)!, /ops\.lock/)
    }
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
      [(f) => (f.server.images[0].created = at(NOW - 60)), /남김 app:0: 받거나 만든 지 24시간이 안 됐다/],
      [(f) => (f.server.before = (a) => (a[0] === "date" ? { code: 1 } : null)), /남김 app:0: 서버의 시각을 읽지 못함/],
      [(f) => (f.server.images[0].lastTag = at(NOW - 60)), /남김 app:0: 받거나 만든 지 24시간이 안 됐다/],
      [(f) => f.server.events.push({ Action: "pull", time: NOW - 60, Actor: { ID: "app:0" } }), /남김 app:0: 받거나 만든 지 24시간이 안 됐다/],
      [(f) => (f.server.before = (a) => (a[1] === "events" ? { code: 1 } : null)), /남김 app:0: 그사이 새로 받았는지 확인하지 못함/],
      [(f) => (f.server.before = (a) => (a[1] === "ps" ? { code: 1 } : null)), /남김 app:0: 컨테이너가 쓰는 이미지를 읽지 못함/],
      [
        (f) => {
          f.server.used.push(ID("a"))
          f.server.before = (a) => (a[1] === "inspect" ? { code: 1 } : null)
        },
        /남김 app:0: 컨테이너가 쓰는 이미지를 읽지 못함/,
      ],
      [(f) => (f.server.before = (a) => (a[1] === "image" && a[2] === "inspect" ? { stdout: "\n" } : null)), /남김 app:0: 지금 이미지 정보를 읽지 못함/],
    ]
    for (const [change, reason] of cases) {
      const f = await ready()
      change(f)
      const r = await f.delete("images", "--apply", item("app:0", "a"))
      assert.match(r.stdout, reason)
      assert.equal(r.code, 0, r.stderr)
      assert.deepEqual(removed(f), [])
    }
  })

  test("받은 지 23시간 됐거나, digest 로 받았거나, 파일에서 불러와 ID 로만 기록됐거나, 만든 시각이 없는 이미지도 하루 안에 받았으면 남긴다", async () => {
    const event = (Action: string, ID: string, ago = 60) => ({ Action, time: NOW - ago, Actor: { ID } })
    for (const [name, change] of [
      ["23시간 전", (f) => f.server.events.push(event("pull", "app:0", 23 * 3600))],
      [
        "digest",
        (f) => {
          f.server.images[0].digests = ["ghcr.io/x/app@sha256:1"]
          f.server.events.push(event("pull", "ghcr.io/x/app@sha256:1"))
        },
      ],
      ["ID", (f) => f.server.events.push(event("load", ID("a")))],
      [
        "만든 시각 없음",
        (f) => {
          f.server.images[0].created = ""
          f.server.events.push(event("pull", "app:0"))
        },
      ],
    ] as [string, (f: Flow) => void][]) {
      const f = await ready()
      change(f)
      const r = await f.delete("images", "--apply", item("app:0", "a"))
      assert.match(r.stdout, /남김 app:0: 받거나 만든 지 24시간이 안 됐다/, name)
      assert.deepEqual(removed(f), [], name)
    }
  })

  test("배포 잠금을 잡았어도 조사가 24시간 유예를 정했으면 그사이 받은 이미지를 남긴다", async () => {
    const f = await ready({ lock: "/srv/ops.lock" })
    f.server.events.push({ Action: "pull", time: NOW - 60, Actor: { ID: "app:0" } })
    assert.match((await f.delete("images", "--apply", item("app:0", "a"))).stdout, /남김 app:0: 받거나 만든 지 24시간이 안 됐다/)
    assert.deepEqual(removed(f), [])
  })

  test("항목마다 없음, 남김, 실패, 지움을 나누어 세고, 없거나 실패한 것이 있으면 1 로 끝난다", async () => {
    const flow = async () => {
      const f = new Flow()
      f.server.images = ["a", "b", "c", "d"].map((c) => ({ id: ID(c), tags: [`app:${c}`] }))
      assert.equal((await f.classify()).code, 0)
      return f
    }
    const items = ["a", "b", "c", "d"].map((c) => item(`app:${c}`, c))
    const f = await flow()
    f.server.images.shift()
    f.server.before = (a) =>
      a[2] !== "rm" ? null : a[3] === "app:b" ? { code: 1, stderr: "conflict: image is being used by stopped container 1f" } : a[3] === "app:c" ? { code: 1, stderr: "denied" } : null
    const r = await f.delete("images", "--apply", ...items)
    assert.equal(r.code, 1)
    assert.equal(r.stderr, "없음 app:a: No such image\n실패 app:c: denied\n")
    assert.equal(r.stdout, "남김 app:b: 다른 이름이나 컨테이너가 가리킴 \n지움 app:d\n지움 1개, 남김 1개, 실패 1개, 없음 1개\n")
    assert.deepEqual(removed(f), ["docker image rm app:b", "docker image rm app:c", "docker image rm app:d"])
    // 한 가지만 있어도 1 이다
    const gone = await flow()
    gone.server.images.shift()
    const dry = await gone.delete("images", ...items)
    assert.equal(dry.code, 1)
    assert.ok(dry.stdout.endsWith("지움 0개, 남김 0개, 실패 0개, 없음 1개 (dry-run)\n"), dry.stdout)
    const failed = await flow()
    failed.server.before = (a) => (a[2] === "rm" ? { code: 1, stderr: "denied" } : null)
    assert.equal((await failed.delete("images", "--apply", items[0])).code, 1)
    const cut = await flow()
    cut.server.before = (a) => (a[1] === "image" && a[2] === "inspect" ? { drop: true } : null)
    const stopped = await cut.delete("images", "--apply", ...items)
    assert.equal(stopped.code, 1)
    assert.match(stopped.stderr, /^멈춤: .*남은 항목은 지우지 않았다\n$/)
  })

  test("태그가 없어 ID 로 승인한 이미지는, 조사 뒤 태그가 생겼으면 남기고 그대로면 지운다", async () => {
    for (const [tags, reason] of [
      [["new:1"], /남김 sha256:d+: 조사 뒤 이름이 생겼다\(new:1\)/],
      [null, /지움 sha256:d+\n/],
    ] as const) {
      const f = new Flow()
      f.server.images = [{ id: ID("d"), tags: [] }]
      assert.equal((await f.classify()).code, 0)
      // docker 는 태그와 digest 가 없으면 null 을 낸다
      const inspect = `${JSON.stringify(ID("d"))} "2026-01-01T00:00:00Z" "" ${JSON.stringify(tags)} null\n`
      f.server.before = (a) => (a[1] === "image" && a[2] === "inspect" ? { stdout: inspect } : null)
      const r = await f.delete("images", "--apply", ID("d"))
      assert.match(r.stdout, reason)
      assert.equal(removed(f).length, tags ? 0 : 1)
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
    f.server.images = [{ id: ID("a"), tags: ["app:0"], digests: ["ghcr.io/x/app@sha256:1"] }]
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
    f.script = refs("ghcr.io/x/app@sha256:1")
    assert.match((await f.delete("images", "--apply", item("app:0", "a"))).stdout, /남김 app:0: 지금 설정이 가리킨다/)
    for (const broken of [{ code: 1 }, { code: 1, ...refs("app:1")() }, { stdout: "경고" }]) {
      f.script = () => broken
      const r = await f.delete("images", "--apply", item("app:0", "a"))
      assert.deepEqual([r.code, r.stderr], [5, "실행 차단: 설정이 가리키는 이미지를 다시 읽지 못했다. 아무것도 지우지 않는다\n"])
    }
    assert.deepEqual(removed(f), [])
  })

  test("조사 때 있던 잠금 파일이 지울 때 없으면 24시간이 안 된 이미지를 남기고, 있으면 지운다(REQ3)", async () => {
    const flow = async (lock = "/srv/ops.lock") => {
      const f = new Flow()
      f.server.node = "24.0.0"
      f.server.images = [
        { id: ID("a"), tags: ["pulled:1"] },
        { id: ID("b"), tags: ["tagged:1"], lastTag: at(NOW - 60) },
        { id: ID("c"), tags: ["old:1"] },
      ]
      f.server.events = [{ Action: "pull", time: NOW - 60, Actor: { ID: "pulled:1" } }]
      f.server.files.set(lock.replace("~", f.server.home), "x")
      f.configs({ host: "web", checkout: "/srv/app", lock, configured_images: { compose: ["compose.yaml"] } })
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
    const ready = "지울 것 pulled:1\n지울 것 tagged:1\n지울 것 old:1\n"
    assert.ok((await held.delete("images", ...items)).stdout.startsWith(ready))
    assert.ok((await (await flow("~/ops.lock")).delete("images", ...items)).stdout.startsWith(ready), "홈 아래 잠금")
    await held.delete("images", "--apply", ...items)
    assert.equal(removed(held).length, 3)
    // 잠금 파일은 있지만 이 연결이 그 잠금을 잡지 못했다
    const loose = await flow()
    loose.server.before = (a) => (a[2]?.includes("DEPLOY_LOCK") ? { stdout: "" } : null)
    await loose.delete("images", "--apply", ...items)
    assert.deepEqual(removed(loose), ["docker image rm old:1"])
  })

  test("앞 이미지를 지우는 동안 뒤 이미지를 컨테이너가 쓰게 되면 남긴다", async () => {
    const f = await ready()
    f.server.before = (a) => {
      if (a[2] === "rm") f.server.used.push(ID("b"))
      return null
    }
    const r = await f.delete("images", "--apply", item("app:0", "a"), item("app:2", "b"))
    assert.match(r.stdout, /지움 app:0\n남김 app:2: 컨테이너가 쓰는 중/)
    // 컨테이너의 ID 가 아니라 그 이미지의 ID 와 비교한다
    assert.deepEqual(f.server.text("docker inspect").at(-1), "docker inspect --format {{.Image}} c0")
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
    for (const bad of ["a:1", `-f=${ID("b")}`, `=${ID("b")}`, `:x=${ID("b")}`, "a:1=sha256:abc", `a:1=${ID("b")}0`, `${ID("b")}0`]) assert.equal(parseImageItem(bad), null, bad)
    assert.ok(keptReason("conflict: unable to delete abc (must be forced) - image is referenced in multiple repositories"))
    assert.ok(keptReason("conflict: unable to delete 2e (must be forced) - image is being used by stopped container 1f"))
    assert.ok(keptReason("conflict: unable to delete 2e (cannot be forced) - container 1f is using its referenced image 2e"))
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
    assert.equal(r.stdout, "지움 it's old\n")
    // 이름이 옵션으로 읽히지 않게 넘긴다
    assert.ok(f.server.text("rm -rf").every((line) => line.startsWith("rm -rf -- /home/example-user/.local/share/Trash/")))
  })

  test("휴지통 미리 보기는 지우지 않고, 항목마다 자기 옮긴 시각과 맞춰 보며, 없는 항목은 1 로 알리고 나머지를 지운다", async () => {
    const f = new Flow()
    f.trash("a", "2026-11-01T10:00:00")
    f.trash("b", "2026-11-02T10:00:00")
    f.trash("c", "2026-11-03T10:00:00")
    assert.equal((await f.classify()).code, 0)
    const dry = await f.delete("trash", "a", "b", "c")
    assert.deepEqual([dry.code, dry.stdout, f.server.text("rm -rf")], [0, "지울 것 a\n지울 것 b\n지울 것 c\n", []])
    const base = "/home/example-user/.local/share/Trash"
    f.server.files.delete(`${base}/info/a.trashinfo`)
    // 옛 옮긴 시각이 원래 경로에만 남아 있는 다른 파일이다
    f.server.files.set(`${base}/info/c.trashinfo`, "[Trash Info]\nPath=/DeletionDate=2026-11-03T10:00:00\nDeletionDate=2026-12-24T11:00:00\n")
    const r = await f.delete("trash", "--apply", "a", "b", "c")
    assert.deepEqual([r.code, r.stderr], [1, "없음 a\n"])
    assert.equal(r.stdout, "지움 b\n남김 c: 조사 뒤 같은 이름의 다른 파일이 들어왔다\n")
    assert.ok(f.server.files.has(`${base}/files/a`) && f.server.files.has(`${base}/files/c`) && !f.server.files.has(`${base}/files/b`))
  })

  test("휴지통 항목을 지우지 못하면 기록을 남기고 1 로 끝나며, 연결이 끊기면 멈춘다", async () => {
    const f = new Flow()
    f.trash("a")
    f.trash("b")
    assert.equal((await f.classify()).code, 0)
    f.server.before = (a) => (a[0] === "rm" && a.at(-1)!.endsWith("files/a") ? { code: 1, stderr: "denied\nmore\n" } : null)
    const r = await f.delete("trash", "--apply", "a", "b")
    assert.deepEqual([r.code, r.stdout, r.stderr], [1, "지움 b\n", "실패 a: denied\n"])
    assert.ok(f.server.files.has("/home/example-user/.local/share/Trash/info/a.trashinfo"))
    for (const cmd of ["cat", "rm"]) {
      f.server.before = (a) => (a[0] === cmd && a.at(-1)!.includes("/Trash/") ? { drop: true } : null)
      const cut = await f.delete("trash", "--apply", "a")
      assert.equal(cut.code, 1)
      assert.match(cut.stderr, /^멈춤: .*남은 항목은 지우지 않았다\n$/)
    }
  })

  test("pnpm 캐시도 그 명령으로 지우고, 실패하면 지웠다고 하지 않고 1 로 끝나며, 연결이 끊기면 멈춘다", async () => {
    const f = new Flow()
    f.configs({ host: "web" })
    f.server.tools.add("pnpm")
    for (const dir of [".npm", ".local/share/pnpm"]) f.server.files.set(`${f.server.home}/${dir}/x`, "x")
    assert.equal((await f.classify()).code, 0)
    f.server.before = (a) => (a[0] === "npm" && a[1] === "cache" ? { code: 1, stderr: "EACCES\n" } : null)
    const r = await f.delete("cache", "--apply", "npm", "pnpm")
    assert.deepEqual([r.code, r.stdout, r.stderr], [1, "지움 pnpm 캐시\n", "실패 npm 캐시: EACCES\n"])
    assert.deepEqual(f.server.text("pnpm store prune"), ["pnpm store prune"])
    f.server.before = (a) => (a[0] === "npm" && a[1] === "cache" ? { drop: true } : null)
    const cut = await f.delete("cache", "--apply", "npm", "pnpm")
    assert.equal(cut.code, 1)
    assert.match(cut.stderr, /^멈춤: npm 캐시를 지우는 중에 끊겼다/)
    assert.equal(f.server.text("pnpm store prune").length, 1)
  })

  // 캐시를 다른 곳으로 옮긴 서버. 기본 자리에도 옛 캐시가 남아 있다
  async function moved(place: Partial<Flow["server"]>, ...owned: string[]): Promise<{ f: Flow; r: Awaited<ReturnType<Flow["classify"]>> }> {
    const f = new Flow()
    f.server.tools.add("pnpm")
    for (const dir of [".npm", ".local/share/pnpm"]) f.server.files.set(`${f.server.home}/${dir}/x`, "x")
    Object.assign(f.server, place)
    f.configs({ host: "web", ...(owned.length ? { owned_paths: owned.map((path) => ({ path, owner: "배포" })) } : {}) })
    return { f, r: await f.classify() }
  }
  const cleaned = (f: Flow): string[] => [...f.server.text("npm cache clean"), ...f.server.text("pnpm store prune")]
  // 옮긴 자리와, 그 자리를 비우는 도구
  const MOVED: [string, Partial<Flow["server"]>, string][] = [
    ["npm", { npmCache: "/data/ci/npm" }, "/data/ci"],
    ["npm", { npmCache: "/data/ci" }, "/data/ci/_cacache/keep"],
    ["pnpm", { pnpmStore: "/data/ci/store" }, "/data/ci"],
    ["pnpm", { pnpmCache: "/data/ci/pnpm" }, "/data/ci"],
    ["pnpm", {}, "~/.cache/pnpm"],
  ]

  test("설정으로 옮긴 캐시가 지킬 경로에 있으면 그 도구의 캐시만 후보로 내지 않는다", async () => {
    for (const [tool, place, owned] of MOVED) {
      const { f, r } = await moved(place, owned)
      const name = `${tool} ${JSON.stringify(place)}`
      assert.equal(r.code, 0, r.stdout)
      assert.deepEqual(f.json("clearance.json").caches, [tool === "npm" ? "pnpm" : "npm"], name)
      assert.match(r.stdout, new RegExp(`- \\[유지\\] ~/${tool === "npm" ? "\\.npm" : "\\.local/share/pnpm"}: .*배포 가 소유한다`), name)
    }
  })

  test("조사한 뒤 캐시를 지킬 경로로 옮겼으면 미리 보기와 삭제를 모두 거부한다", async () => {
    for (const [tool, place, owned] of MOVED.slice(0, -1)) {
      const { f } = await moved({}, owned)
      assert.deepEqual(f.json("clearance.json").caches, ["npm", "pnpm"])
      Object.assign(f.server, place)
      for (const args of [[tool], ["--apply", tool]]) {
        const r = await f.delete("cache", ...args)
        assert.equal(r.code, 5, r.stdout)
        assert.match(r.stderr, /^실행 차단: 배포 가 소유한다\(owned_paths\): \/data\/ci/)
      }
      assert.deepEqual(cleaned(f), [], tool)
    }
  })

  test("옮긴 캐시가 지킬 폴더로 가는 링크여도 남긴다", async () => {
    const { f } = await moved({ npmCache: "/mnt/npm", links: new Map([["/mnt/npm", "/data/ci/npm"]]) }, "/data/ci")
    assert.deepEqual(f.json("clearance.json").caches, ["pnpm"])
    const later = (await moved({ npmCache: "/mnt/npm" }, "/data/ci")).f
    assert.deepEqual(later.json("clearance.json").caches, ["npm", "pnpm"])
    later.server.links.set("/mnt/npm", "/data/ci/npm")
    assert.equal((await later.delete("cache", "--apply", "npm")).code, 5)
    assert.deepEqual(cleaned(later), [])
  })

  test("캐시를 옮기지 않았거나 지킬 경로와 무관한 곳으로 옮겼으면 지금처럼 비운다", async () => {
    for (const place of [{}, { npmCache: "/data/npm", pnpmStore: "/data/store", pnpmCache: "/data/pnpm" }])
      for (const owned of [[], ["/data/ci"]]) {
        const { f } = await moved(place, ...owned)
        assert.deepEqual(f.json("clearance.json").caches, ["npm", "pnpm"])
        const r = await f.delete("cache", "--apply", "npm", "pnpm")
        assert.deepEqual([r.code, r.stdout], [0, "지움 npm 캐시\n지움 pnpm 캐시\n"], r.stderr)
        assert.deepEqual(cleaned(f), ["npm cache clean --force", "pnpm store prune"])
      }
  })

  test("도구가 실제 캐시 폴더를 답하지 못하면 지킬 경로가 없어도 비우지 않고 이유를 알린다", async () => {
    const asks = (tool: string, sub: string) => (a: string[]) => a.includes(tool) && a.includes(sub)
    for (const [tool, asked, reply, why] of [
      ["npm", asks("npm", "config"), { code: 1, stderr: "EACCES\n" }, "EACCES"],
      ["npm", asks("npm", "config"), { stdout: "\n" }, "경로가 아닌 답이다: 빈 답"],
      ["npm", asks("npm", "config"), { stdout: "/a\n/b\n" }, "경로가 아닌 답이다"],
      ["npm", asks("npm", "config"), { stdout: "/a/\uFFFD\n" }, "경로가 아닌 답이다"],
      ["pnpm", asks("pnpm", "path"), { code: 1 }, "종료 코드 1"],
      ["pnpm", asks("pnpm", "config"), { stdout: "~/x\n" }, "경로가 아닌 답이다: ~/x"],
    ] as [string, (a: string[]) => boolean, object, string][]) {
      const before = (a: string[]) => (asked(a) ? reply : null)
      const { f, r } = await moved({ before })
      assert.equal(r.code, 0, r.stdout)
      assert.deepEqual(f.json("clearance.json").caches, [tool === "npm" ? "pnpm" : "npm"])
      assert.ok(r.stdout.includes(`${tool} 캐시가 실제로 어느 폴더인지 확인하지 못했다(${why}`), r.stdout)
      const later = (await moved({})).f
      later.server.before = before
      const cut = await later.delete("cache", "--apply", tool)
      assert.equal(cut.code, 5, cut.stdout)
      assert.ok(cut.stderr.startsWith(`실행 차단: ${tool} 캐시가 실제로 어느 폴더인지 확인하지 못했다(${why}`), cut.stderr)
      assert.deepEqual(cleaned(later), [])
    }
  })

  test("지킬 경로가 다른 도구의 캐시에 있으면 고른 캐시는 지운다", async () => {
    const f = await ready({ owned_paths: [{ path: "~/.local/share/pnpm", owner: "빌드" }] })
    const r = await f.delete("cache", "--apply", "npm")
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout, "지움 npm 캐시\n")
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

  test("승인 파일에 적혀 있어도 꼴이 틀리거나, 폴더 이름이 아니거나, 모르는 도구면 승인한 것으로 보지 않는다", () => {
    const names = ["", ".", "..", "a/b", "a\0b", "ok"]
    const c = {
      images: ["app:0", item("app:0", "a")],
      trash: names.map((name) => ({ name, moved: "" })),
      caches: ["yarn", "toString", "npm"],
      backups: [{ label: "db", entries: [] }],
      hermes: ["p:s"],
    } as unknown as Clearance
    assert.deepEqual(notApproved("images", c.images, c), ["app:0"])
    assert.deepEqual(notApproved("trash", names, c), names.slice(0, -1))
    assert.deepEqual(notApproved("cache", c.caches, c), ["yarn", "toString"])
    assert.deepEqual(notApproved("backup", ["db", "ops"], c), ["ops"])
    assert.deepEqual(notApproved("hermes", ["p:s", "p:t"], c), ["p:t"])
  })

  test("종류마다 받지 않는 옵션이나 빠진 값이 있으면 접속하지 않고 2 다", async () => {
    const f = await ready()
    f.server.opened.length = 0
    const target = ["--target", f.file("target.json"), "--clearance", f.file("clearance.json"), "--apply"]
    const survey = ["--survey", f.file("git.json")]
    for (const [args, why] of [
      [["nope", ...target, "x"], /지울 종류를 첫 인자로 넘긴다/],
      [["trash", "--clearance", f.file("clearance.json"), "x"], /--target 이 필요하다/],
      [["trash", ...target, "--force", "x"], /--force/],
      [["trash", ...target], /지울 항목이 없다/],
      [["branches", ...target, ...survey, "x"], /branches 는 항목을 받지 않는다/],
      [["sessions", ...target, ...survey, "--older-than-days", "1", "x"], /sessions 는 항목을 받지 않는다/],
      [["branches", ...target], /branches 는 --survey 가 필요하다/],
      [["worktrees", ...target, "/srv/wt"], /worktrees 는 --survey 가 필요하다/],
      [["sessions", ...target, "--older-than-days", "1"], /sessions 는 --survey 가 필요하다/],
      [["trash", ...target, ...survey, "x"], /trash 는 --survey 를 받지 않는다/],
      [["sessions", ...target, ...survey], /sessions 는 --older-than-days 가 필요하다/],
      ...["0", "1x", "x1"].map((n) => [["backup", ...target, "--keep", n, "db"], /--keep 은 1 이상/]),
      ...["1x", "x1"].map((n) => [["sessions", ...target, ...survey, "--older-than-days", n], /--older-than-days 는 0 이상의 정수다/]),
      [["trash", ...target, "--keep", "1", "x"], /--keep 은 backup 에만 쓴다/],
      [["trash", ...target, "--older-than-days", "1", "x"], /--older-than-days 은 sessions 에만 쓴다/],
      [["trash", ...target, "--only", "merged", "x"], /--only 와 --branch 은 branches 에만 쓴다/],
      [["trash", ...target, "--branch", "r:b", "x"], /--only 와 --branch 은 branches 에만 쓴다/],
    ] as [string[], RegExp][]) {
      const r = await f.run("server_delete", args)
      assert.equal(r.code, 2, `${args[0]} ${r.stderr}`)
      assert.match(r.stderr, why)
    }
    assert.deepEqual(f.server.opened, [])
  })

  test("대상 파일이나 조사 파일이 없거나, 접속한 서버가 어디인지 읽지 못하면 거부한다", async () => {
    const f = await ready()
    const survey = await f.delete("branches", "--survey", f.file("none.json"), "--apply")
    assert.deepEqual([survey.code, /--survey 를 읽지 못했다/.test(survey.stderr)], [5, true])
    const target = await f.run("server_delete", ["trash", "--target", f.file("none.json"), "--clearance", f.file("clearance.json"), "--apply", "it's old"])
    assert.deepEqual([target.code, /대상 파일을 읽지 못했다/.test(target.stderr)], [5, true])
    f.server.before = (a) => (a[0] === "uname" && a[1] === "-s" ? { code: 1 } : null)
    const lost = await f.delete("trash", "--apply", "it's old")
    assert.deepEqual([lost.code, /어느 컴퓨터인지 읽지 못했다/.test(lost.stderr)], [5, true])
    assert.deepEqual(f.server.text("rm -rf"), [])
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
    const home = await ready()
    home.server.home = "/home/someone"
    for (const [f, reason] of [
      [swapped, /이 대상 파일로 조사한 것이 아니다/],
      [machine, /조사한 서버와 다른 서버에 접속했다/],
      [user, /다른 사용자로 접속했다/],
      [home, /다른 사용자로 접속했다/],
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
    f.script = () => ({ stdout: "지울 것\n" })
    assert.equal((await f.delete("backup", "db")).code, 0)
    assert.doesNotMatch(f.sent.at(-1)!, /--apply|flock/)
    let sent = ""
    f.box.builtin("tar", ({ args }) => {
      sent = readFileSync(join(args[args.indexOf("-C") + 1], "input/1-config.json"), "utf8")
      return { stdout: "tar" }
    })
    f.script = () => ({ stdout: "지움\n" })
    const r = await f.delete("backup", "--apply", "--keep", "3", "db")
    assert.deepEqual(JSON.parse(sent).backup, { root: "/srv/backup" })
    // 잠금은 보낸 스크립트가 잡는다. 먼저 연 연결이 잡으면 서로 기다린다
    assert.doesNotMatch(f.server.opened.at(-1)!.at(-1)!, /flock/)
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
    assert.equal((await f.delete("backup", "db")).code, 255, "미리 보기는 지운 것이 없다")
  })

  test("브랜치, 워크트리, 대화 기록은 승인한 조사 파일과 고른 조건을 그대로 넘기고, 배포가 쓰는 것만 설정의 잠금도 잡는다", async () => {
    const f = new Flow()
    f.server.node = "24.0.0"
    f.server.files.set("/srv/ops.lock", "")
    f.configs({ host: "web", lock: "/srv/ops.lock", repos: [{ path: "/srv/app" }] })
    const repo = { path: "/srv/app", repo: "/srv/app", fetch: "완료", base: "origin/main", branches: [], worktrees: [{ path: "/srv/wt", class: "제거 후보", tip: "t" }] }
    f.script = () => ({ stdout: JSON.stringify({ sessions, owned_links: {}, git: { cwd_check: "ok", repos: [repo] } }) })
    assert.equal((await f.classify()).code, 0)
    f.script = () => ({})
    const [git, orphans] = [
      ["--survey", f.file("git.json")],
      ["--survey", f.file("orphans.json")],
    ]
    for (const [args, wanted, deploy] of [
      [["branches", ...git, "--only", "merged", "--branch", "/srv/app:b"], "delete_branches.ts 'input/0-git.json' '--only' 'merged' '--branch' '/srv/app:b' '--apply'", true],
      [["branches", ...git], "delete_branches.ts 'input/0-git.json' '--apply'", true],
      [
        ["worktrees", ...git, "/srv/wt"],
        "remote_delete.ts 'worktrees' '--config' 'input/1-config.json' '--survey' 'input/2-git.json' '--clearance' 'input/0-clearance.json' '--apply' '--' '/srv/wt'",
        true,
      ],
      [["sessions", ...orphans, "--older-than-days", "30"], "delete_sessions.ts 'input/0-orphans.json' '--older-than-days' '30' '--apply'", false],
    ] as [string[], string, boolean][]) {
      const r = await f.delete(args[0], "--apply", ...args.slice(1))
      assert.equal(r.code, 0, r.stderr)
      const body = f.sent.at(-1)!.replaceAll("'\\''", "'")
      assert.ok(body.replaceAll("'scripts/", "scripts/").replaceAll(".ts' ", ".ts ").includes(wanted), body)
      assert.match(body, /flock -E 76/)
      assert.equal(body.includes("flock -E 75"), deploy, args[0])
    }
    const count = f.sent.length
    const swapped = await f.delete("sessions", "--apply", ...git, "--older-than-days", "30")
    assert.deepEqual([swapped.code, f.sent.length], [5, count])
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
