// 설정이 없거나 일부만 있는 서버의 조사와 등급을 본다(스펙 REQ1, REQ2, REQ3, REQ4). 서버는 server-helpers.ts 의 가짜다.

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, test } from "node:test"
import { Flow, ID, NOW } from "./server-helpers.ts"
import { fromRemoteRegistry, isConfigured } from "../scripts/lib/image_refs.ts"
import { bigDirs, containerMemory, deniedPaths, lastDailyPrune, parseDf, parseDockerSize, parseMeminfo, parseMounts, parseSnaps } from "../scripts/server_survey.ts"

const at = (sec: number) => new Date(sec * 1000).toISOString()

describe("출력 읽기", () => {
  test("디스크에 있는 마운트만 고르고 같은 장치의 bind mount 는 뺀다", () => {
    const text = [
      "22 1 8:1 / / rw - ext4 /dev/sda1 rw",
      "23 22 0:5 / /proc rw - proc proc rw",
      "24 22 8:1 /srv/x /mnt/bind rw - ext4 /dev/sda1 rw",
      "25 22 8:2 / /data\\040disk rw shared:1 - xfs /dev/sdb1 rw",
      "26 22 8:2 /sub /home/me/sub rw - xfs /dev/sdb1 rw",
      "27 22 0:40 / /run rw - tmpfs tmpfs rw",
      "28 22 0:50 / /net rw - nfs4 nas:/x rw",
    ].join("\n")
    assert.deepEqual(parseMounts(text), ["/", "/data disk"])
  })

  test("크기의 대부분이 안쪽 폴더에서 나오면 안쪽만 보인다", () => {
    const sizes = new Map([
      ["/", 1000],
      ["/srv", 900],
      ["/srv/app", 890],
      ["/srv/app/data", 500],
      ["/var", 100],
    ])
    assert.deepEqual(
      bigDirs(sizes, "/").map((d) => d.path),
      ["/srv/app", "/srv/app/data", "/var"],
    )
  })

  test("du 가 읽지 못한 폴더를 GNU 와 BusyBox 문구에서 모은다", () => {
    assert.deepEqual(deniedPaths("du: cannot read directory '/root': Permission denied\ndu: can't open '/var/lib/x y': Permission denied\ndu: /a: No such file\n"), ["/root", "/var/lib/x y"])
  })

  test("df 를 바이트로 읽고, 매일 정리 시각은 서버의 시간대에서 가장 최근 것이다", () => {
    assert.deepEqual(parseDf("Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/x 100 60 40 60% /a b\n"), { disk_total: 102400, disk_free: 40960 })
    const now = Date.parse("2026-11-20T02:00:00+09:00") / 1000
    assert.equal(at(lastDailyPrune(now, "+0900", "03:00")), "2026-11-18T18:00:00.000Z")
    assert.equal(at(lastDailyPrune(now, "+0900", "01:30")), "2026-11-19T16:30:00.000Z")
    assert.equal(at(lastDailyPrune(now, "-0330", "03:00")), "2026-11-19T06:30:00.000Z")
  })

  test("meminfo 에서 여유 메모리와 스왑 사용량을 바이트로 읽는다", () => {
    assert.deepEqual(parseMeminfo("MemTotal: 1000 kB\nMemAvailable: 400 kB\nSwapTotal: 200 kB\nSwapFree: 50 kB\n"), {
      mem_total: 1024000,
      mem_available: 409600,
      swap_total: 204800,
      swap_used: 153600,
    })
  })

  test("docker stats 와 inspect 한도를 이름으로 합친다", () => {
    assert.equal(parseDockerSize("95.5MiB"), Math.round(95.5 * 1024 * 1024))
    const rows = containerMemory('{"Name":"web","MemUsage":"100MiB / 384MiB"}\n{"Name":"free","MemUsage":"1GiB / 7.6GiB"}\n', "/web 402653184 805306368\n/free 0 0\n")
    assert.deepEqual(rows[0], { name: "free", usage: 1024 ** 3, limit: null, swap_limit: null })
    assert.deepEqual(rows[1], { name: "web", usage: 100 * 1024 ** 2, limit: 402653184, swap_limit: 805306368 })
  })

  test("지금 쓰는 리비전이 따로 있는 snap 만 이전 리비전으로 본다", () => {
    const text = "Name Version Rev Tracking Publisher Notes\ncore 1 17 latest x disabled\ncore 2 18 latest x -\nnextcloud 3 123 latest x disabled\n"
    assert.deepEqual(parseSnaps(text), [{ name: "core", revision: "17" }])
  })

  test("도커 허브의 이미지는 docker.io 를 붙여 적어도 같은 이미지로 본다", () => {
    assert.ok(isConfigured(["postgres:16"], [], ["docker.io/library/postgres:16"]))
    assert.ok(isConfigured(["docker.io/me/a:1"], [], ["me/a:1"]))
    assert.ok(isConfigured([], ["nginx@sha256:1"], ["docker.io/library/nginx:2@sha256:1"]))
    assert.ok(!isConfigured(["ghcr.io/library/a:1"], [], ["a:1"]))
  })

  test("다른 곳에 있는 레지스트리의 digest 만 다시 받을 수 있다고 본다", () => {
    for (const ref of ["nginx@sha256:1", "library/nginx@sha256:1", "ghcr.io/a/b@sha256:1", "registry.example.com:5000/a@sha256:1"]) assert.ok(fromRemoteRegistry(ref), ref)
    assert.ok(!fromRemoteRegistry("web.example.com:5000/a@sha256:1", ["web-1", "web.example.com"]), "대상 서버 자신의 레지스트리")
    for (const ref of ["localhost/a@sha256:1", "localhost:5000/a@sha256:1", "10.0.0.2:5000/a@sha256:1", "registry.corp:5000/a@sha256:1", "registry:5000/a@sha256:1", "nas.local/a@sha256:1"])
      assert.ok(!fromRemoteRegistry(ref), ref)
  })
})

function images(f: Flow): void {
  f.server.images = [
    { id: ID("a"), tags: ["app:1"], digests: ["app@sha256:1"] },
    { id: ID("b"), tags: ["nginx:1"], digests: ["nginx@sha256:1"] },
    { id: ID("c"), tags: ["mine:1"], lastTag: at(NOW - 90 * 86400) },
    { id: ID("d"), tags: ["fresh:1"], digests: ["fresh@sha256:1"], lastTag: at(NOW - 3600) },
    { id: ID("e"), tags: ["pulled:1"], digests: ["pulled@sha256:1"] },
    { id: ID("f"), tags: ["localhost:5000/x:1"], digests: ["localhost:5000/x@sha256:1"] },
  ]
  f.server.used = [ID("a")]
  f.server.events = [{ Action: "pull", time: NOW - 7200, Actor: { ID: "pulled:1", Attributes: { name: "pulled" } } }]
}

describe("설정이 없는 서버", () => {
  test("Node 없이 디스크, 큰 폴더, 메모리, 후보가 나오고 권한이 없는 곳을 표시한다(REQ1)", async () => {
    const f = new Flow()
    images(f)
    f.trash("old.zip")
    f.server.files.set("/home/example-user/.npm/x", "xx")
    const before = [...f.server.files]
    const r = await f.classify()
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /디스크 여유 400\.0K \/ 1000\.0K/)
    assert.match(r.stdout, /- \/srv\/app\/data: 39\.1M/)
    assert.match(r.stdout, /권한이 없어 재지 못한 곳 1개: \/root/)
    assert.match(r.stdout, /- 10 java: 2\.0M/)
    assert.match(r.stdout, /- old\.zip: 1\.0K, 옮긴 시각 2026-11-01T10:00:00/)
    assert.match(r.stdout, /\[안전\] ~\/\.npm/)
    assert.deepEqual([...f.server.files], before, "조사 전후로 서버의 파일이 같다")
    assert.deepEqual(f.sent, [], "서버로 스크립트를 보내지 않는다")
  })

  test("방금 받은 이미지는 남기고, 다시 받을 수 없는 이미지는 하나씩 고르게 한다(REQ2)", async () => {
    const f = new Flow()
    images(f)
    const r = await f.classify()
    assert.deepEqual(readFileSync(f.file("images.tsv"), "utf8").trim().split("\n"), [
      `확인 필요\tnginx:1=${ID("b")}\t묶음`,
      `확인 필요\tmine:1=${ID("c")}\t하나씩`,
      `확인 필요\tlocalhost:5000/x:1=${ID("f")}\t하나씩`,
    ])
    assert.match(r.stdout, /\| 유지 \| d{12} \| fresh:1 .*24시간이 안 됐다/)
    assert.match(r.stdout, /\| 유지 \| e{12} \| pulled:1 .*24시간이 안 됐다/)
  })

  test("빌드한 이미지에도 digest 가 붙는 containerd 저장소에서는 모두 하나씩 고르게 한다(REQ2)", async () => {
    const f = new Flow()
    images(f)
    f.server.dockerInfo.DriverStatus = [["driver-type", "io.containerd.snapshotter.v1"]]
    await f.classify()
    assert.doesNotMatch(readFileSync(f.file("images.tsv"), "utf8"), /묶음/)
  })

  test("digest 로 방금 받은 이미지도 남긴다(REQ2)", async () => {
    const f = new Flow()
    f.server.images = [{ id: ID("d"), tags: [], digests: ["ghcr.io/x/app@sha256:1"] }]
    f.server.events = [{ Action: "pull", time: NOW - 60, Actor: { ID: "ghcr.io/x/app@sha256:1", Attributes: { name: "ghcr.io/x/app" } } }]
    assert.match((await f.classify()).stdout, /\| 유지 \| d{12} .*24시간이 안 됐다/)
    assert.deepEqual(f.json("clearance.json").images, [])
  })

  test("npm 캐시가 후보일 때만 실제 폴더를 묻고, 로그를 쓰거나 지우지 않게 묻는다", async () => {
    const f = new Flow()
    f.server.tools.add("pnpm")
    await f.classify()
    const asked = () => [...f.server.text("npm config"), ...f.server.text("pnpm store"), ...f.server.text("pnpm config")]
    assert.deepEqual([f.json("survey.json").tool_caches, asked()], [{}, []])
    f.server.files.set(`${f.server.home}/.npm/x`, "x")
    f.server.npmCache = "/data/npm"
    await f.classify()
    assert.deepEqual(f.json("survey.json").tool_caches, { npm: { places: ["/data/npm", "/data/npm/_cacache"] } })
    assert.deepEqual(asked(), ["timeout 60 npm config get cache --logs-dir=/dev/null --no-update-notifier"])
  })

  test("npm 명령을 찾지 못하면 ~/.npm 을 지울 수 있는 항목에 넣지 않고, 옮긴 시각이 없는 휴지통 항목은 남긴다", async () => {
    const f = new Flow()
    f.server.tools.delete("npm")
    f.server.files.set(`${f.server.home}/.npm/x`, "x")
    f.trash("a", "")
    const r = await f.classify()
    assert.match(r.stdout, /- \[안전\] ~\/\.npm: .*사본이다\. npm 명령을 찾지 못해 건너뛴다\n/)
    assert.match(r.stdout, /- a: .*옮긴 시각을 몰라 지우지 않는다/)
    assert.deepEqual([f.json("clearance.json").caches, f.json("clearance.json").trash], [[], []])
  })

  test("백업, pnpm, snap, 대화 기록은 후보가 아니고, 설정에 적으면 되는 것을 한 번 알린다(REQ2)", async () => {
    const f = new Flow()
    for (const p of [".local/share/pnpm/x", ".cache/a/x", "backup/x"]) f.server.files.set(`${f.server.home}/${p}`, "x")
    f.server.tools.add("pnpm").add("snap")
    const r = await f.classify()
    const c = f.json("clearance.json")
    assert.deepEqual([c.caches, c.backups, c.worktrees, c.hermes, c.orphans_digest], [[], [], [], [], null])
    assert.doesNotMatch(r.stdout, /pnpm|\.cache|snap |대화 기록 \(/)
    assert.equal(r.stdout.match(/설정에 적으면 더 정리할 수 있는 것/g)?.length, 1)
    assert.match(r.stdout, /- backup: 백업 폴더의 용도별 정리/)
  })

  test("관리자 권한 명령은 root 로 접속했어도 보이기만 하고, 이 컴퓨터면 ssh 를 붙이지 않는다(REQ2, REQ4)", async () => {
    const f = new Flow()
    f.server.files.set("/var/cache/apt/x", "x")
    assert.match((await f.classify()).stdout, /- ssh -t web 'sudo apt-get clean'\n- ssh -t web 'sudo journalctl --vacuum-size=1G'/)
    f.server.uid = 0
    assert.match((await f.classify()).stdout, /- ssh -t web 'apt-get clean'/)
    assert.match((await f.classify("--local")).stdout, /\n- apt-get clean/)
    assert.deepEqual(f.server.text("apt-get"), [])
  })

  test("Docker 가 없거나, 조회가 실패하거나, 다른 서버의 엔진을 가리키면 Docker 만 건너뛴다(REQ2)", async () => {
    const cases: [(f: Flow) => void, RegExp][] = [
      [(f) => f.server.tools.delete("docker"), /- Docker: docker 명령이 없다/],
      [(f) => (f.server.before = (a) => (a[1] === "info" ? { code: 1, stderr: "permission denied" } : null)), /읽지 못함: docker 에 접속하지 못했다: permission denied/],
      [(f) => (f.server.before = (a) => (a[1] === "ps" ? { code: 1, stderr: "down" } : null)), /읽지 못함: docker ps 가 실패했다: down/],
      [(f) => (f.server.dockerHost = "tcp://other:2375"), /이 서버가 아닌 엔진을 가리킨다\(tcp\)/],
    ]
    for (const [setup, reason] of cases) {
      const f = new Flow()
      images(f)
      f.trash("old.zip")
      setup(f)
      const r = await f.classify()
      assert.equal(r.code, 0, r.stderr)
      assert.match(r.stdout, reason)
      assert.deepEqual([f.json("clearance.json").images, f.json("clearance.json").trash.length], [[], 1])
    }
  })

  test("du 가 제한 시간을 넘으면 잰 데까지 보이고 그 사실을 적는다(REQ1)", async () => {
    const f = new Flow()
    f.server.before = (a) => (a.includes("-d") && a[0] === "timeout" ? { code: 124, stdout: "10\t/srv\n" } : null)
    assert.match((await f.classify()).stdout, /일부만 쟀다: 600초 안에 다 재지 못했다.*\n- \/srv: 10\.0K/)
  })

  test("서버의 flock 을 쓸 수 없으면 조사만 하고 삭제 입력을 비운다", async () => {
    const f = new Flow()
    f.trash("old.zip")
    f.server.tools.delete("flock")
    const r = await f.classify()
    assert.equal(r.code, 3)
    assert.match(r.stdout, /- 잠금: 서버에 util-linux 의 flock/)
    assert.deepEqual(f.json("clearance.json").trash, [])
  })
})

describe("설정에 문제가 있는 서버", () => {
  test("조사 결과는 보이되 후보, 삭제 입력, 관리자 명령을 하나도 내지 않는다(REQ3)", async () => {
    const f = new Flow()
    images(f)
    f.trash("old.zip")
    f.server.files.set("/var/cache/apt/x", "x")
    f.configs({ host: "web", owned_image: [] })
    const r = await f.classify()
    assert.equal(r.code, 3)
    assert.match(r.stdout, /## 실행 차단 .*\n- 설정 파일: .*owned_image: 모르는 항목이다/)
    assert.match(r.stdout, /- \/srv\/app\/data/)
    assert.doesNotMatch(r.stdout, /ssh -t|명령: /)
    const c = f.json("clearance.json")
    assert.deepEqual([c.images, c.trash, c.caches, c.git_digest], [[], [], [], null])
    assert.equal(readFileSync(f.file("images.tsv"), "utf8"), "")
  })
})

describe("일부만 적은 서버", () => {
  const backups = {
    sessions: { agents: [], logs: [], log_age_days: 30, orphans: { created: 1, orphans: [] } },
    backups: { root: "/srv/backup", rules_found: false, rows: [{ label: "old", rule: null, rule_key: null, entries: [], size: 5, complete: true }] },
  }

  // 링크를 거치지 않는 지킬 경로의 조사 결과
  const straight = (paths: string[]) => Object.fromEntries(paths.map((path) => [path, []]))

  test("백업만 적으면 공통 후보에 백업을 더하고, 적지 않은 항목은 이유와 함께 건너뛴다(REQ3)", async () => {
    const f = new Flow()
    f.server.node = "24.1.0"
    f.trash("old.zip")
    f.configs({ host: "web", backup: { root: "/srv/backup" } })
    f.script = () => ({ stdout: JSON.stringify(backups) })
    const r = await f.classify()
    assert.equal(r.code, 0, r.stdout)
    assert.match(r.stdout, /- git 저장소: 설정에 repos 가 없다\n- Hermes 세션: 설정에 hermes 가 없다/)
    const c = f.json("clearance.json")
    assert.deepEqual([c.backups, c.trash.length], [[{ label: "old", entries: [] }], 1])
  })

  test("owned_paths 가 소유한 자리는 캐시, 휴지통, 백업, 관리자 명령 어디에도 나오지 않는다(REQ3)", async () => {
    const f = new Flow()
    f.server.node = "24.1.0"
    f.server.tools.add("pnpm")
    f.trash("old.zip")
    for (const p of [".npm/x", ".local/share/pnpm/keep/x"]) f.server.files.set(`${f.server.home}/${p}`, "x")
    f.server.files.set("/var/cache/apt/x", "x")
    const owned = ["~/.npm", "~/.local/share/pnpm/keep", "~/.local/share/Trash", "/var/cache", "/var/log/journal", "/srv/backup/old"]
    f.configs({ host: "web", backup: { root: "/srv/backup" }, owned_paths: owned.map((path) => ({ path, owner: "타이머" })) })
    f.script = () => ({ stdout: JSON.stringify({ ...backups, owned_links: straight(owned) }) })
    const r = await f.classify()
    assert.equal(r.code, 0, r.stdout)
    const c = f.json("clearance.json")
    assert.deepEqual([c.caches, c.trash, c.backups], [[], [], []])
    assert.doesNotMatch(r.stdout, /ssh -t|명령: |\[안전/)
  })

  test("owned_paths 가 소유한 워크트리와 ~/.cache 하위, 링크로 이어진 캐시도 남긴다(REQ3)", async () => {
    const f = new Flow()
    f.server.node = "24.1.0"
    for (const p of [".npm/x", ".cache/ci/x"]) f.server.files.set(`${f.server.home}/${p}`, "x")
    f.server.links.set(`${f.server.home}/.npm`, "/data/npm")
    const owned = ["/srv/wt/deploy", "~/.cache/ci", "/data"]
    f.configs({ host: "web", repos: [{ path: "/srv/app" }], owned_paths: owned.map((path) => ({ path, owner: "배포" })) })
    const wt = (path: string) => ({ path, class: "제거 후보", branch: "b", dirty: 0, in_use: false, age_days: 9 })
    const git = { cwd_check: "ok", repos: [{ path: "/srv/app", repo: "/srv/app", fetch: "완료", base: "origin/main", branches: [], worktrees: [wt("/srv/wt/deploy"), wt("/srv/wt/done")] }] }
    f.script = () => ({ stdout: JSON.stringify({ sessions: backups.sessions, git, owned_links: straight(owned) }) })
    const r = await f.classify()
    assert.equal(r.code, 0, r.stdout)
    assert.deepEqual([f.json("clearance.json").worktrees, f.json("clearance.json").caches], [["/srv/wt/done"], []])
    assert.match(r.stdout, /\[워크트리 유지\(배포 가 소유한다\)\] \/srv\/wt\/deploy/)
    assert.match(r.stdout, /- \[유지\] ci: .*배포 가 소유한다/)
  })

  test("owned_paths 의 한글이 서버의 폴더와 다른 방식(NFC, NFD)으로 저장됐어도 소유한 워크트리를 남긴다(REQ3)", async () => {
    for (const [mine, theirs] of [
      ["NFD", "NFC"],
      ["NFC", "NFD"],
    ]) {
      const f = new Flow()
      f.server.node = "24.1.0"
      const path = "/srv/wt/사진".normalize(theirs)
      f.configs({ host: "web", repos: [{ path: "/srv/app" }], owned_paths: [{ path: "/srv/wt/사진".normalize(mine), owner: "배포" }] })
      const wt = (at: string) => ({ path: at, class: "제거 후보", branch: "b", dirty: 0, in_use: false, age_days: 9 })
      const git = { cwd_check: "ok", repos: [{ path: "/srv/app", repo: "/srv/app", fetch: "완료", base: "origin/main", branches: [], worktrees: [wt(path), wt("/srv/wt/done")] }] }
      f.script = () => ({ stdout: JSON.stringify({ sessions: backups.sessions, git, owned_links: straight([path.normalize(mine)]) }) })
      assert.equal((await f.classify()).code, 0)
      assert.deepEqual(f.json("clearance.json").worktrees, ["/srv/wt/done"], `설정 ${mine}, 서버 ${theirs}`)
    }
  })

  test("보관 규칙 문서에 이상한 글자가 있으면 백업만 지우지 않고 휴지통 정리는 막지 않는다(REQ3)", async () => {
    const f = new Flow()
    f.server.node = "24.1.0"
    f.trash("old.zip")
    f.configs({ host: "web", backup: { root: "/srv/backup" } })
    f.script = () => ({ stdout: JSON.stringify({ sessions: backups.sessions, backups: { root: "/srv/backup", refused: "보관 규칙 표를 읽지 못했다. 5번째 줄", rows: [] } }) })
    const r = await f.classify()
    assert.equal(r.code, 0, r.stdout)
    assert.match(r.stdout, /백업은 지우지 않는다\. 보관 규칙 표를 읽지 못했다\. 5번째 줄/)
    assert.deepEqual([f.json("clearance.json").backups, f.json("clearance.json").trash.length], [[], 1])
  })

  test("owned_paths 에 적은 경로가 서버에 없으면 알리고, 정리는 막지 않는다(REQ3)", async () => {
    const f = new Flow()
    f.server.node = "24.1.0"
    f.trash("old.zip")
    f.server.files.set("/srv/wt/deploy/x", "x")
    const owned = ["/srv/wt/deploy", "/srv/wt/depoly"]
    f.configs({ host: "web", owned_paths: owned.map((path) => ({ path, owner: "배포" })) })
    f.script = () => ({ stdout: JSON.stringify({ sessions: backups.sessions, owned_links: straight(owned) }) })
    const r = await f.classify()
    assert.equal(r.code, 0, r.stdout)
    assert.match(r.stdout, /지킬 경로가 서버에 없다: \/srv\/wt\/depoly/)
    assert.doesNotMatch(r.stdout, /지킬 경로가 서버에 없다: \/srv\/wt\/deploy/)
    assert.equal(f.json("clearance.json").trash.length, 1)
  })

  test("휴지통에 옮긴 기록이 없는 항목이 있으면 그 수를 알리고 후보로는 내지 않는다(REQ2)", async () => {
    const f = new Flow()
    for (const name of ["a", "b/x"]) f.server.files.set(`${f.server.home}/.local/share/Trash/files/${name}`, "x")
    const only = await f.classify()
    assert.match(only.stdout, /## 휴지통[^\n]*\n- 옮긴 기록\(\.trashinfo\)이 없거나 이름을 읽지 못해 고를 수 없는 항목 2개/)
    f.trash("old.zip")
    const r = await f.classify()
    assert.match(r.stdout, /- old\.zip: [^\n]*\n- 옮긴 기록[^\n]* 항목 2개/)
    assert.deepEqual(
      f.json("clearance.json").trash.map((t: { name: string }) => t.name),
      ["old.zip"],
    )
    const unread = new Flow()
    unread.trash("old.zip")
    unread.server.before = (argv) => (argv[0] === "find" && argv[1].endsWith("/Trash/files") ? { code: 1, stderr: "Permission denied" } : null)
    const half = await unread.classify()
    assert.match(half.stdout, /- 고를 수 없는 항목이 있는지 확인하지 못했다: /)
    assert.equal(unread.json("clearance.json").trash.length, 1)
    const none = new Flow()
    none.trash("old.zip")
    assert.doesNotMatch((await none.classify()).stdout, /고를 수 없는 항목/)
  })

  test("설정에서 이름을 풀지 못한 이미지가 있거나 다시 받을 수 없으면 하나씩 고르게 한다(REQ3)", async () => {
    const f = new Flow()
    images(f)
    f.server.node = "24.1.0"
    f.server.files.set("/srv/ops.lock", "x")
    f.configs({ host: "web", checkout: "/srv/app", lock: "/srv/ops.lock", configured_images: { compose: ["compose.yaml"] } })
    const picks = async (unresolved: string[]) => {
      f.script = () => ({ stdout: JSON.stringify({ sessions: backups.sessions, configured_refs: { refs: ["mine:1"], unresolved } }) })
      await f.classify()
      return readFileSync(f.file("images.tsv"), "utf8")
        .trim()
        .split("\n")
        .map((l) => [l.split("\t")[1].split("=")[0], l.split("\t")[2]])
    }
    assert.deepEqual(await picks([]), [
      ["nginx:1", "묶음"],
      ["fresh:1", "묶음"],
      ["pulled:1", "묶음"],
      ["localhost:5000/x:1", "하나씩"],
    ])
    assert.ok(
      (await picks(["${IMAGE:?없음}"])).every(([, how]) => how === "하나씩"),
      "통째로 변수면 어느 이미지일지 모른다",
    )
    assert.deepEqual(
      (await picks(["docker.io/library/nginx:${TAG}"])).map(([, how]) => how),
      ["하나씩", "묶음", "묶음", "하나씩"],
      "이름을 알면 그 이미지만 하나씩 고른다",
    )
    f.server.files.delete("/srv/ops.lock")
    assert.deepEqual(
      (await picks([])).map(([name]) => name),
      ["nginx:1", "localhost:5000/x:1"],
      "잠금 파일이 없으면 방금 받은 이미지를 남긴다",
    )
    assert.equal(f.json("clearance.json").image_grace_sec, 86400)
  })

  test("digest 나 태그의 일부를 변수로 적은 이미지도 같은 저장소의 후보를 하나씩 고르게 한다(REQ3)", async () => {
    const f = new Flow()
    f.server.images = [
      { id: ID("a"), tags: ["ghcr.io/x/app:v1"], digests: ["ghcr.io/x/app@sha256:1"] },
      { id: ID("b"), tags: [], digests: ["ghcr.io/x/app@sha256:2"] },
      { id: ID("c"), tags: ["ghcr.io/x/app2:v1"], digests: ["ghcr.io/x/app2@sha256:3"] },
    ]
    f.server.node = "24.1.0"
    f.server.files.set("/srv/ops.lock", "x")
    f.configs({ host: "web", checkout: "/srv/app", lock: "/srv/ops.lock", configured_images: { compose: ["compose.yaml"] } })
    for (const [name, picks] of [
      ["ghcr.io/x/app@${DIGEST}", ["하나씩", "하나씩", "묶음"]],
      ["ghcr.io/x/app:v1@${DIGEST}", ["하나씩", "하나씩", "묶음"]],
      ["ghcr.io/x/app:${TAG}@sha256:2", ["하나씩", "하나씩", "묶음"]],
      ["ghcr.io/x/app:v${N}", ["하나씩", "묶음", "묶음"]],
    ] as const) {
      f.script = () => ({ stdout: JSON.stringify({ sessions: backups.sessions, configured_refs: { refs: ["mine:1"], unresolved: [name] } }) })
      await f.classify()
      const rows = readFileSync(f.file("images.tsv"), "utf8").trim().split("\n")
      assert.deepEqual(
        rows.map((l) => l.split("\t")[2]),
        picks,
        name,
      )
    }
  })

  test("content_tags 를 적은 서버에서도 변수로 시작하는 이미지 이름이 있으면 후보를 하나씩 고르게 하고 이유를 알린다(REQ3)", async () => {
    for (const name of ["${API_IMAGE:?없음}", "${REGISTRY}/web:${TAG}"]) {
      const f = new Flow()
      images(f)
      f.server.node = "24.1.0"
      f.server.files.set("/srv/ops.lock", "x")
      f.configs({ host: "web", checkout: "/srv/app", lock: "/srv/ops.lock", configured_images: { compose: ["compose.yaml"], content_tags: [{ name: "ci", files: ["f"], length: 12 }] } })
      f.script = () => ({ stdout: JSON.stringify({ sessions: backups.sessions, configured_refs: { refs: ["mine:1"], unresolved: [name] } }) })
      const r = await f.classify()
      const rows = readFileSync(f.file("images.tsv"), "utf8").trim().split("\n")
      assert.ok(rows.length && rows.every((l) => l.split("\t")[2] === "하나씩"), rows.join("\n"))
      assert.ok(r.stdout.includes(`이름을 풀지 못한 이미지가 있어(${name})`), r.stdout)
    }
  })

  test("서버의 조사 스크립트가 실패하면 모든 삭제를 막는다(REQ3)", async () => {
    const f = new Flow()
    f.server.node = "24.1.0"
    f.trash("old.zip")
    f.configs({ host: "web", backup: { root: "/srv/backup" } })
    f.script = () => ({ code: 1 })
    const r = await f.classify()
    assert.equal(r.code, 3)
    assert.match(r.stdout, /- 백업: 서버에서 조사 스크립트가 실패했다\(종료 코드 1\)/)
    assert.deepEqual(f.json("clearance.json").trash, [])
  })

  test("설정이 있는 서버에서 Docker 조회가 실패하면 모든 삭제를 막는다(REQ3)", async () => {
    const f = new Flow()
    f.trash("old.zip")
    f.configs({ host: "web" })
    f.server.before = (a) => (a[1] === "ps" ? { code: 1, stderr: "down" } : null)
    assert.equal((await f.classify()).code, 3)
    assert.deepEqual(f.json("clearance.json").trash, [])
  })

  test("Node 가 없으면 공통 정리만 하고, 설정이 가리키는 이미지를 모르므로 이미지는 모두 남긴다(REQ3)", async () => {
    const f = new Flow()
    images(f)
    f.trash("old.zip")
    f.configs({ host: "web", checkout: "/srv/app", configured_images: { compose: ["compose.yaml"] }, backup: { root: "/srv/backup" } })
    const r = await f.classify()
    assert.equal(r.code, 0, r.stdout)
    assert.match(r.stdout, /- 백업: 서버에 Node 24 이상이 없다\(없음\)/)
    const c = f.json("clearance.json")
    assert.deepEqual([c.images, c.backups, c.trash.length], [[], [], 1])
  })

  test("설정이 가리키는 이미지를 찾지 못하면 막고, 찾으면 그 이미지를 남긴다(REQ3)", async () => {
    const f = new Flow()
    images(f)
    f.server.node = "24.1.0"
    f.configs({ host: "web", checkout: "/srv/app", lock: "/srv/ops.lock", configured_images: { compose: ["compose.yaml"] } })
    f.script = () => ({ stdout: JSON.stringify({ sessions: backups.sessions, configured_refs: { error: "checkout 폴더가 없다: /srv/app" } }) })
    const r = await f.classify()
    assert.equal(r.code, 3)
    assert.match(r.stdout, /- Docker 이미지: 설정이 가리키는 이미지를 읽지 못했다: checkout 폴더가 없다/)
    f.script = () => ({ stdout: JSON.stringify({ sessions: backups.sessions, configured_refs: { refs: ["mine:1"], unresolved: [] } }) })
    const ok = await f.classify()
    assert.equal(ok.code, 0, ok.stdout)
    assert.ok(!f.json("clearance.json").images.some((i: string) => i.startsWith("mine:1")))
  })

  test("이미지 규칙은 있는데 잠금이 없으면 받은 지 24시간이 안 된 이미지를 남긴다", async () => {
    const f = new Flow()
    images(f)
    f.server.node = "24.1.0"
    f.configs({ host: "web", checkout: "/srv/app", configured_images: { compose: ["compose.yaml"] } })
    f.script = () => ({ stdout: JSON.stringify({ sessions: backups.sessions, configured_refs: { refs: ["mine:1"], unresolved: [] } }) })
    await f.classify()
    const names = f.json("clearance.json").images.map((i: string) => i.split("=")[0])
    assert.deepEqual(names, ["nginx:1", "localhost:5000/x:1"])
    assert.equal(f.json("clearance.json").image_grace_sec, 86400)
  })
})
