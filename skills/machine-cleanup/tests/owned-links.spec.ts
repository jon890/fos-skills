// 설정의 owned_paths 가 링크로 거치는 자리를 조사, 분류, 삭제가 모두 지키는지 본다(스펙 REQ3).
// 서버로 보낸 스크립트를 임시 폴더의 진짜 링크에서 돌려, 거치는 자리를 실제 코드가 구하게 한다. 값은 모두 가상이다.

import assert from "node:assert/strict"
import fs, { existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import { memoryGit, Repo, write, type Result } from "./helpers.ts"
import { fakeProc } from "./server-samples.ts"
import { Flow } from "./server-helpers.ts"

type Json = Record<string, any>

// 링크가 진짜인 서버 하나. 홈은 srv/home, 저장소는 srv/app, 지울 수 있는 워크트리는 srv/wt/done 이다
class Disk {
  readonly f = new Flow()
  readonly root: string
  readonly home: string
  constructor(node: string | null = "24.1.0") {
    const { box, server } = this.f
    this.root = realpathSync.native(mkdirSync(join(box.root, "srv"), { recursive: true })!)
    this.home = join(this.root, "home")
    server.home = this.home
    server.node = node
    server.tools.add("pnpm")
    for (const path of [".npm/_cacache/x", ".local/share/pnpm/store/x", ".cache/ci/x", "proj/x"]) this.put(join(this.home, path))
    this.f.trash("old.zip")
    for (const [path, text] of server.files) write(path, text)
    this.put(this.at("data/app/pid"))
    // 메모리 git 은 무시된 파일 목록을 모른다. 그 호출에는 없다고 답한다
    box.builtin("git", ({ args, cwd, env }) => (args.includes("--ignored") ? {} : memoryGit.run(args, { cwd, env })))
    const repo = new Repo(this.at("app"))
    repo.commit("init", 1_700_000_000)
    // 워크트리에 링크를 두어도 미커밋 변경으로 남지 않게 한다
    write(join(repo.dir, ".git/info/exclude"), "hop\n")
    repo.git("branch", "done")
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD")
    repo.git("worktree", "add", "-q", this.wt, "done")
    fakeProc(box.root, [{ pid: 20, uid: process.getuid!(), cwd: box.home }])
    // 링크에 관한 것만 임시 폴더를 보고 답한다. 나머지는 가짜 서버가 답한다
    server.before = (argv) => {
      const last = argv.at(-1)!
      if (argv[0] === "readlink" && last.startsWith(this.root)) return this.readlink(last)
      if (argv[0] === "sh" && argv[2].startsWith("[ -e") && last.startsWith(this.root)) return { code: existsSync(last) || linked(last) ? 0 : 1 }
      return null
    }
    this.f.script = (body) => this.script(body)
  }

  get wt(): string {
    return this.at("wt/done")
  }
  at = (path: string): string => join(this.root, path)
  put(path: string): void {
    this.f.server.files.set(path, "x")
    write(path, "x")
  }
  link(to: string, path: string): void {
    mkdirSync(dirname(path), { recursive: true })
    symlinkSync(to, path)
  }
  // 이전 리비전이 남은 snap 하나. 관리자 명령의 후보다
  snap(): this {
    this.f.server.tools.add("snap")
    this.f.server.snaps += "core 1 16 latest canonical disabled\ncore 2 17 latest canonical -\n"
    return this
  }
  // 서버의 `readlink -f` 가 path 에 to 라고 답한다. 임시 폴더 밖의 링크를 흉내 낸다
  real(path: string, to: string): this {
    const before = this.f.server.before
    this.f.server.before = (argv) => (argv[0] === "readlink" && argv.at(-1) === path ? { stdout: `${to}\n` } : before(argv))
    return this
  }
  // 지킬 경로를 적은 설정. 저장소도 함께 적는다
  owned(...paths: string[]): this {
    this.f.configs({ host: "web", repos: [{ path: this.at("app") }], ...(paths.length ? { owned_paths: paths.map((path) => ({ path, owner: "배포" })) } : {}) })
    return this
  }

  // `readlink -f`: 마지막 마디가 없어도 답하고, 그 앞이 없으면 실패한다
  private readlink(path: string): { code?: number; stdout?: string } {
    try {
      return { stdout: `${realpathSync.native(path)}\n` }
    } catch {
      try {
        return linked(path) ? { code: 1 } : { stdout: `${realpathSync.native(dirname(path))}/${path.split("/").at(-1)}\n` }
      } catch {
        return { code: 1 }
      }
    }
  }

  private script(body: string): Result {
    const { box } = this.f
    write(this.f.file("config.json"), JSON.stringify(this.f.json("target.json").config))
    const env = box.env({ HOME: this.home, HS_ROOT: box.root, MACHINE_CLEANUP_LOCK_HELD: "1" })
    const [, name, rest] = /(remote_survey|remote_delete)\.ts'? (.*)/s.exec(body.replaceAll("'\\''", "'"))!
    // 보낸 인자를 그대로 쓴다. 파일은 함께 보낸 것(input/N-이름)이어야 서버에 있다
    const args = [...rest.matchAll(/'([^']*)'/g)].map(([, arg], i, all) => {
      if (!["--config", "--survey", "--clearance"].includes(all[i - 1]?.[1])) return arg
      assert.match(arg, /^input\/\d+-(config|git|clearance)\.json$/)
      return this.f.file(arg.replace(/^input\/\d+-/, ""))
    })
    return box.run(name, [...args, ...(name === "remote_survey" ? ["--no-fetch", "--no-check-prs"] : [])], { env })
  }

  // 분류가 후보로 낸 자리
  async places(): Promise<{ places: string[]; text: string }> {
    const r = await this.f.classify()
    assert.equal(r.code, 0, r.stdout + r.stderr)
    return { places: candidates(this.f.json("clearance.json"), r.stdout), text: r.stdout }
  }
  remove = (kind: string): Promise<Result> =>
    kind === "휴지통"
      ? this.f.delete("trash", "--apply", "old.zip")
      : kind === "캐시"
        ? this.f.delete("cache", "--apply", "npm")
        : kind === "pnpm 캐시"
          ? this.f.delete("cache", "--apply", "pnpm")
          : this.f.delete("worktrees", "--survey", this.f.file("git.json"), "--apply", this.wt)
}

const linked = (path: string): boolean => {
  try {
    return readlinkSync(path) !== ""
  } catch {
    return false
  }
}

function candidates(clearance: Json, text: string): string[] {
  return [
    ...(clearance.caches as string[]).map((tool) => `${tool} 캐시`),
    ...(clearance.trash.length ? ["휴지통"] : []),
    ...(clearance.worktrees.length ? ["워크트리"] : []),
    ...(/\[확인 필요\] ~\/proj:/.test(text) ? ["홈 폴더"] : []),
    ...(/^- ci: /m.test(text) ? ["~/.cache 하위"] : []),
  ]
}

const ALL = ["npm 캐시", "pnpm 캐시", "휴지통", "워크트리", "홈 폴더", "~/.cache 하위"]
const SPOTS: [string, (d: Disk) => string][] = [
  ["npm 캐시", (d) => join(d.home, ".npm/_cacache/hop")],
  ["pnpm 캐시", (d) => join(d.home, ".local/share/pnpm/store/hop")],
  ["휴지통", (d) => join(d.home, ".local/share/Trash/files/hop")],
  ["워크트리", (d) => join(d.wt, "hop")],
  ["홈 폴더", (d) => join(d.home, "proj/hop")],
  ["~/.cache 하위", (d) => join(d.home, ".cache/ci/hop")],
]

describe("지킬 경로가 거치는 링크", () => {
  for (const [name, spot] of SPOTS)
    test(`지킬 경로가 링크로 거쳐 나가는 ${name}: 그 자리만 후보가 되지 않는다`, async () => {
      const d = new Disk()
      // 적힌 자리와 마지막 자리는 모두 정리할 자리의 밖이다
      d.link(d.at("data/app"), spot(d))
      d.link(spot(d), d.at("ops/current"))
      const { places, text } = await d.owned(d.at("ops/current/pid")).places()
      assert.deepEqual(
        places,
        ALL.filter((p) => p !== name),
        text,
      )
      assert.match(text, /배포 가 소유한다/)
    })

  test("휴지통의 files 가 다른 곳의 링크고 지킬 경로가 그곳을 거치면 휴지통을 비우지 않는다", async () => {
    const d = new Disk()
    const files = join(d.home, ".local/share/Trash/files")
    renameSync(files, d.at("big"))
    d.link(d.at("big"), files)
    d.link(d.at("data/app"), d.at("big/hop"))
    const { places } = await d.owned(d.at("big/hop/pid")).places()
    assert.ok(!places.includes("휴지통"), places.join(", "))
  })

  test("~/.cache 가 다른 곳의 링크고 지킬 경로가 그곳의 하위 폴더를 거치면 그 폴더를 남긴다", async () => {
    const d = new Disk()
    const cache = join(d.home, ".cache")
    renameSync(cache, d.at("big"))
    d.link(d.at("big"), cache)
    d.link(d.at("data/app"), d.at("big/ci/hop"))
    const { places } = await d.owned(d.at("big/ci/hop/pid")).places()
    assert.ok(!places.includes("~/.cache 하위"), places.join(", "))
  })

  test("링크 대상의 `..` 으로 되돌아 나온 워크트리도 후보가 되지 않는다", async () => {
    const d = new Disk()
    d.link(`${d.wt}/../../data/app`, d.at("current"))
    const { places } = await d.owned(d.at("current/pid")).places()
    assert.deepEqual(
      places,
      ALL.filter((p) => p !== "워크트리"),
    )
  })

  test("다른 링크로 들어온 이름으로 적힌 워크트리도 지킬 경로가 거치면 후보가 되지 않는다", async () => {
    const d = new Disk()
    d.link(d.at("data/app"), join(d.wt, "hop"))
    d.link(d.at("wt"), d.at("alias"))
    d.owned(join(d.wt, "hop/pid"))
    await d.f.target()
    assert.equal((await d.f.run("server_survey", [d.f.file("target.json"), "--json-out", d.f.file("survey.json")])).code, 0)
    const survey = d.f.json("survey.json")
    assert.equal(survey.git.repos[0].worktrees[0].real, d.wt)
    survey.git.repos[0].worktrees[0].path = d.at("alias/done")
    writeFileSync(d.f.file("survey.json"), JSON.stringify(survey))
    const r = await d.f.run("server_classify", [d.f.file("survey.json"), "--target", d.f.file("target.json"), "--clearance-out", d.f.file("clearance.json")])
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(d.f.json("clearance.json").worktrees, [])
  })

  test("npm 이나 pnpm 캐시의 안쪽 폴더가 지킬 폴더 안의 링크면 그 캐시를 비우지 않는다", async () => {
    for (const [name, place] of [
      ["npm 캐시", ".npm/_cacache"],
      ["pnpm 캐시", ".local/share/pnpm/store"],
    ]) {
      const d = new Disk()
      renameSync(join(d.home, place), d.at("data/inner"))
      d.link(d.at("data/inner"), join(d.home, place))
      const { places } = await d.owned(d.at("data")).places()
      assert.deepEqual(
        places,
        ALL.filter((p) => p !== name),
      )
    }
  })

  test("owned_paths 가 없거나 링크를 거치지 않으면 모두 그대로 후보다", async () => {
    assert.deepEqual((await new Disk().owned().places()).places, ALL)
    const { places, text } = await new Disk().owned("/opt/none").places()
    assert.deepEqual(places, ALL)
    assert.doesNotMatch(text, /어디를 거치는지 확인하지 못했다/)
    const d = new Disk()
    assert.deepEqual((await d.owned(d.at("data/app"), join(d.home, "proj/logs")).places()).places, ALL)
  })
})

describe("관리자 명령", () => {
  const snap = /snap remove core --revision=16/

  test("지킬 경로와 무관한 snap 의 이전 리비전은 지우는 명령을 낸다", async () => {
    const d = new Disk().snap()
    assert.match((await d.owned(d.at("data/app"), "/var/snap/core/17").places()).text, snap)
    assert.match((await new Disk().snap().owned().places()).text, snap)
  })

  test("지킬 경로가 snap 리비전의 폴더이거나 링크로 거치면 그 리비전을 지우는 명령을 내지 않는다", async () => {
    for (const path of ["/snap", "/var/snap/core/16/state", "~/snap/core", "/var/lib/snapd"]) assert.doesNotMatch((await new Disk().snap().owned(path).places()).text, snap, path)
    const d = new Disk().snap()
    d.link("/snap/core/16/none", d.at("ops/current"))
    assert.doesNotMatch((await d.owned(d.at("ops/current/pid")).places()).text, snap)
  })

  test("다른 사용자의 홈에 그 리비전의 데이터가 있거나 볼 권한이 없고, 지킬 경로가 그곳이면 snap 을 지우는 명령을 내지 않는다", async () => {
    const text = async (homes: string, ...owned: string[]): Promise<string> => {
      const d = new Disk().snap()
      d.f.server.snapHomes = homes
      // /root 는 안을 볼 수 없다
      const before = d.f.server.before
      d.f.server.before = (argv) => {
        const last = argv.at(-1)!
        if (argv[0] === "readlink" && last.startsWith("/root/")) return { code: 1 }
        return argv[0] === "sh" && argv[2].startsWith("[ -e") && last === "/root" ? { code: 0 } : before(argv)
      }
      return (await d.owned(...owned).places()).text
    }
    const there = "=/home/user/snap/core/16\0"
    for (const path of ["/home/user", "/home/user/snap/core/16/keep"]) assert.doesNotMatch(await text(there, path), snap, path)
    assert.doesNotMatch(await text("?/root/snap/core/16\0", "/root/snap/core"), snap)
    // 데이터가 없는 것이 확인된 홈과, 볼 수 없지만 지킬 경로와 겹치지 않는 홈은 막지 않는다
    assert.match(await text("", "/home/user"), snap)
    assert.match(await text("?/root/snap/core/16\0", "/home/user"), snap)
  })

  test("다른 사용자의 홈을 조사하지 못했으면 홈 안의 경로를 지키는 서버에서 snap 을 지우는 명령을 내지 않는다", async () => {
    const d = new Disk().snap()
    const before = d.f.server.before
    d.f.server.before = (argv) => (argv[0] === "sh" && argv[2].includes("/snap/$1/$2") ? { code: 1 } : before(argv))
    assert.doesNotMatch((await d.owned("/home/user/keep").places()).text, snap)
    assert.match((await d.owned("/opt/none").places()).text, snap)
  })

  test("다른 사용자의 snap 폴더가 지킬 폴더 안의 링크면 snap 을 지우는 명령을 내지 않는다", async () => {
    const d = new Disk().snap().real("/home/user/snap/core/16", "/opt/ci/core/16")
    d.f.server.snapHomes = "=/home/user/snap/core/16\0"
    assert.doesNotMatch((await d.owned("/opt/ci").places()).text, snap)
  })

  test("/snap 이 다른 곳의 링크고 지킬 경로가 그곳이면 snap 을 지우는 명령을 내지 않는다", async () => {
    const d = new Disk().snap().real("/snap/core/16", "/opt/snaps/core/16")
    assert.doesNotMatch((await d.owned("/opt/snaps").places()).text, snap)
  })

  test("apt 와 journal 이 함께 비우는 폴더를 지키면 그 명령을 내지 않는다", async () => {
    const commands = async (path: string): Promise<string[]> => {
      const d = new Disk().real("/var/cache/apt/archives", "/opt/archives")
      d.f.server.files.set("/var/cache/apt/archives/x", "x")
      const { text } = await d.owned(path).places()
      return ["apt-get clean", "journalctl --vacuum"].filter((command) => text.includes(command))
    }
    assert.deepEqual(await commands("/opt/none"), ["apt-get clean", "journalctl --vacuum"])
    assert.deepEqual(await commands("/opt/archives/keep"), ["journalctl --vacuum"])
    assert.deepEqual(await commands("/run/log/journal"), ["apt-get clean"])
  })
})

describe("UTF-8 이 아닌 이름", () => {
  // EUC-KR 로 저장된 폴더 이름. 문자열로 읽으면 U+FFFD 로 바뀌어 없는 폴더로 보인다
  const garbled = (d: Disk): Buffer => Buffer.concat([Buffer.from(`${d.at("data")}/`), Buffer.from([0xb9, 0xe8, 0xc6, 0xf7])])

  test("지킬 경로의 링크가 그런 폴더를 가리키면 통째로 지우는 자리를 후보로 내지 않는다", async () => {
    const d = new Disk().snap()
    mkdirSync(d.at("ops"))
    symlinkSync(garbled(d), d.at("ops/current"))
    const { places, text } = await d.owned(d.at("ops/current/pid")).places()
    assert.deepEqual(places, [])
    assert.match(text, /지킬 경로가 어디를 거치는지 확인하지 못했다: .*ops\/current\/pid/)
    assert.doesNotMatch(text, /ssh -t/)
  })

  test("조사한 뒤 지킬 경로의 링크가 그런 폴더를 가리키게 되면 휴지통, 캐시, 워크트리 삭제를 거부한다", async () => {
    const d = new Disk()
    assert.deepEqual((await d.owned(d.at("ops/current/pid")).places()).places, ALL)
    mkdirSync(d.at("ops"))
    symlinkSync(garbled(d), d.at("ops/current"))
    for (const kind of ["휴지통", "캐시", "워크트리"]) {
      const r = await d.remove(kind)
      assert.notEqual(r.code, 0, r.stdout)
      assert.match(r.stderr, /어디를 거치는지 확인하지 못했다/)
    }
    assert.ok(existsSync(d.wt))
    assert.deepEqual([d.f.server.text("rm -rf"), d.f.server.text("npm cache")], [[], []])
  })

  test("정리할 자리가 그런 폴더의 링크면 실제로 어디인지 모르므로 남기고 삭제도 거부한다", async () => {
    for (const node of ["24.1.0", null]) {
      const d = new Disk(node)
      const npm = join(d.home, ".npm")
      assert.ok((await d.owned(d.at("data/app")).places()).places.includes("npm 캐시"))
      d.real(npm, `${d.at("data")}/\uFFFD\uFFFD`)
      const r = await d.remove("캐시")
      assert.equal(r.code, 5, r.stdout)
      const { places, text } = await d.places()
      assert.ok(!places.includes("npm 캐시"), places.join(", "))
      assert.match(text, /~\/\.npm: .*정리할 자리가 실제로 어디인지 확인하지 못했다/)
      assert.ok(places.includes("휴지통"))
    }
  })
})

describe("조사한 뒤에 생긴 링크", () => {
  const cases: [string, string, (d: Disk) => string, (d: Disk) => boolean][] = [
    ["휴지통", "휴지통", SPOTS[2][1], (d) => d.f.server.text("rm -rf").length === 0],
    ["npm 캐시", "캐시", SPOTS[0][1], (d) => d.f.server.text("npm cache").length === 0],
    ["워크트리", "워크트리", SPOTS[3][1], (d) => existsSync(d.wt)],
  ]
  for (const [name, kind, spot, untouched] of cases) {
    test(`${name}: 조사한 뒤 지킬 경로가 링크로 그 자리를 거치게 되면 삭제를 거부한다`, async () => {
      const d = new Disk()
      d.link(d.at("data/app"), d.at("ops/current"))
      const { places } = await d.owned(d.at("ops/current/pid")).places()
      assert.deepEqual(places, ALL)
      d.link(d.at("data/app"), spot(d))
      renameSync(d.at("ops/current"), d.at("ops/before"))
      d.link(spot(d), d.at("ops/current"))
      const r = await d.remove(kind)
      assert.notEqual(r.code, 0, r.stdout)
      assert.match(r.stderr, /배포 가 소유한다\(owned_paths\)/)
      assert.ok(untouched(d))
    })

    test(`${name}: 조사한 뒤 지킬 경로의 링크가 서로를 가리키게 되면 삭제를 거부한다`, async () => {
      const d = new Disk()
      await d.owned(d.at("ops/current/pid")).places()
      d.link(d.at("ops/next"), d.at("ops/current"))
      d.link(d.at("ops/current"), d.at("ops/next"))
      const r = await d.remove(kind)
      assert.notEqual(r.code, 0, r.stdout)
      assert.match(r.stderr, /지킬 경로가 어디를 거치는지 확인하지 못했다: .*ops\/current\/pid/)
      assert.ok(untouched(d))
    })

    test(`${name}: 링크가 그대로면 지운다`, async () => {
      const d = new Disk()
      d.link(d.at("data/app"), d.at("ops/current"))
      await d.owned(d.at("ops/current/pid")).places()
      const r = await d.remove(kind)
      assert.equal(r.code, 0, r.stdout + r.stderr)
      assert.ok(!untouched(d))
    })
  }

  test("조사한 뒤 정리할 자리가 지킬 경로를 품은 폴더의 링크로 바뀌면 삭제를 거부한다", async () => {
    for (const [kind, place] of [
      ["캐시", ".npm"],
      ["캐시", ".npm/_cacache"],
      ["pnpm 캐시", ".local/share/pnpm/store"],
      ["휴지통", ".local/share/Trash/files"],
    ]) {
      const d = new Disk()
      assert.deepEqual((await d.owned(d.at("big/keep")).places()).places, ALL)
      renameSync(join(d.home, place), d.at("big"))
      d.link(d.at("big"), join(d.home, place))
      const r = await d.remove(kind)
      assert.equal(r.code, 5, r.stdout)
      assert.ok(r.stderr.includes(`배포 가 소유한다(owned_paths): ~/${place}`), r.stderr)
      assert.deepEqual([d.f.server.text("rm -rf"), d.f.server.text("npm cache"), d.f.server.text("pnpm store prune")], [[], [], []])
    }
  })

  test("지우기 직전에 거치는 자리를 다시 구하지 못하면 휴지통과 캐시 삭제를 거부한다", async () => {
    const d = new Disk()
    await d.owned(d.at("data/app")).places()
    d.f.script = () => ({ code: 1 })
    for (const kind of ["휴지통", "캐시"]) {
      const r = await d.remove(kind)
      assert.equal(r.code, 5, r.stdout)
      assert.match(r.stderr, /어디를 거치는지 확인하지 못했다/)
    }
    assert.deepEqual([d.f.server.text("rm -rf"), d.f.server.text("npm cache")], [[], []])
  })
})

describe("어디를 거치는지 모르는 지킬 경로", () => {
  const why = /지킬 경로가 어디를 거치는지 확인하지 못했다: /

  test("링크가 서로를 가리키면 통째로 지우는 자리를 하나도 후보로 내지 않고 이유를 알린다", async () => {
    const d = new Disk().snap()
    d.link(d.at("b"), d.at("a"))
    d.link(d.at("a"), d.at("b"))
    const { places, text } = await d.owned(d.at("data/app"), d.at("a/pid")).places()
    assert.deepEqual(places, [])
    assert.ok(text.includes(`지킬 경로가 어디를 거치는지 확인하지 못했다: ${d.at("a/pid")}.`), text)
    assert.ok(!text.includes(`확인하지 못했다: ${d.at("data/app")}`), text)
    assert.doesNotMatch(text, /ssh -t|명령: |\[안전/)
  })

  test("권한이 없어 링크인지 보지 못하면 후보로 내지 않는다", async () => {
    const d = new Disk()
    d.link(d.at("data/app"), d.at("locked/run"))
    const { places, text } = await withDenied(d.at("locked/run"), () => d.owned(d.at("locked/run/pid")).places())
    assert.deepEqual(places, [])
    assert.match(text, why)
  })

  test("조사 파일에 거치는 자리가 없거나 그 조사가 실패했으면 후보로 내지 않는다", async () => {
    const d = new Disk()
    await d.owned(d.at("data/app")).places()
    const survey = d.f.json("survey.json")
    assert.deepEqual(survey.owned_links, { [d.at("data/app")]: [] })
    for (const links of [undefined, { error: "읽지 못했다" }, { [d.at("data/app")]: null }, {}]) {
      writeFileSync(d.f.file("survey.json"), JSON.stringify({ ...survey, owned_links: links }))
      const r = await d.f.run("server_classify", [d.f.file("survey.json"), "--target", d.f.file("target.json"), "--clearance-out", d.f.file("clearance.json")])
      assert.equal(r.code, 0, r.stderr)
      assert.deepEqual(candidates(JSON.parse(readFileSync(d.f.file("clearance.json"), "utf8")), r.stdout), [], JSON.stringify(links))
      assert.match(r.stdout, why)
    }
  })

  test("아직 없는 지킬 경로는 있는 데까지 풀어 보고, 모르는 것으로 보지 않는다", async () => {
    const d = new Disk()
    d.link(join(d.wt, "later"), d.at("ops/current"))
    const { places, text } = await d.owned(d.at("ops/current/pid"), d.at("none/deep/x")).places()
    assert.deepEqual(
      places,
      ALL.filter((p) => p !== "워크트리"),
    )
    assert.ok(text.includes(`지킬 경로가 서버에 없다: ${d.at("none/deep/x")}`), text)
    assert.doesNotMatch(text, why)
  })
})

describe("Node 가 없는 서버", () => {
  const rest = ALL.filter((p) => p !== "워크트리")

  test("링크를 거치지 않는 것이 확인된 지킬 경로만 있으면 지금처럼 후보를 낸다", async () => {
    const d = new Disk(null)
    const { places } = await d.owned(d.at("data/app"), d.at("none/deep/x")).places()
    assert.deepEqual(places, rest)
    assert.equal((await d.remove("캐시")).code, 0)
  })

  test("홈의 끝에 `/` 가 붙어 있어도 링크를 거치는 것으로 보지 않는다", async () => {
    const d = new Disk(null)
    d.f.server.home = `${d.home}/`
    await d.owned("~/proj/logs", `${d.at("data/app")}/`).places()
    assert.deepEqual(d.f.json("survey.json").owned_links, { "~/proj/logs": [], [`${d.at("data/app")}/`]: [] })
    assert.deepEqual(d.f.json("clearance.json").caches, ["npm", "pnpm"])
  })

  test("지킬 경로가 링크를 거치면 어디인지 구하지 못하므로 후보를 내지 않고, 조사한 뒤에 생긴 링크면 삭제를 거부한다", async () => {
    const d = new Disk(null)
    d.link(d.at("data/app"), d.at("ops/current"))
    assert.deepEqual((await d.owned(d.at("ops/current/pid")).places()).places, [])
    const later = new Disk(null)
    await later.owned(later.at("ops/current/pid")).places()
    later.link(later.at("data/app"), later.at("ops/current"))
    for (const kind of ["휴지통", "캐시"]) assert.equal((await later.remove(kind)).code, 5)
    assert.deepEqual([later.f.server.text("rm -rf"), later.f.server.text("npm cache")], [[], []])
  })

  test("볼 권한이 없는 폴더 안의 지킬 경로를 아직 없는 경로로 보지 않는다", async () => {
    const d = new Disk(null)
    const dir = d.at("locked")
    mkdirSync(dir)
    const before = d.f.server.before
    d.f.server.before = (argv) => (argv[0] === "readlink" && argv.at(-1)!.startsWith(`${dir}/`) ? { code: 1 } : before(argv))
    assert.deepEqual((await d.owned(`${dir}/run/pid`).places()).places, [])
  })
})

// 비동기로 부르는 동안 path 의 readlink 만 EACCES 로 실패시킨다. 권한 비트로 막으면 root 에서는 읽힌다
async function withDenied<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const real = fs.readlinkSync
  fs.readlinkSync = ((at: string, ...rest: unknown[]) => {
    if (at === path) throw Object.assign(new Error("EACCES"), { code: "EACCES" })
    return (real as (...args: unknown[]) => unknown)(at, ...rest)
  }) as typeof real
  syncBuiltinESMExports()
  try {
    return await fn()
  } finally {
    fs.readlinkSync = real
    syncBuiltinESMExports()
  }
}
