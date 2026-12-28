// 출근 모드의 상태 파일과 회사 저장소 판정을 임시 머신 폴더와 가짜 git 으로 본다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { sshCommandFor } from "../launch/ssh-agent.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import { machineKnown, machineProblems } from "../../core/machine-config.ts"
import { withRun, type RunResult } from "../proc.ts"
import { workSettings } from "./machine-config.ts"
import { changeWorkMode, clockText, clockToday, savedWorkMode, workMode, workModeFile, workSplit } from "./work-mode.ts"
import { repoKind, workRepoBlock } from "./work-repo.ts"

const HOUR = 3_600_000
const NOON = new Date(2026, 11, 28, 12, 0).getTime()
const answer = (stdout: string, code = 0): RunResult => ({ code, stdout, stderr: "", timedOut: false })

let root: string
let saved: NodeJS.ProcessEnv

beforeEach(() => {
  saved = { ...process.env }
  root = realpathSync(mkdtempSync(join(tmpdir(), "work-mode-")))
  process.env.ORCH_MACHINE_DIR = join(root, "machine")
  process.env.ORCH_MACHINE_CONFIG = join(root, "machine.json")
  process.env.GIT_CEILING_DIRECTORIES = root
  mkdirSync(join(root, "machine"))
})

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
  Object.assign(process.env, saved)
  rmSync(root, { recursive: true, force: true })
})

const machine = (work: unknown) => writeFileSync(join(root, "machine.json"), JSON.stringify({ work }))
const turnOn = (until = NOON + 7 * HOUR, at = NOON) => changeWorkMode(() => ({ mode: { at, until, repo: "/repo/a" }, result: null }))

function repoAt(name: string): string {
  const dir = join(root, name)
  mkdirSync(join(dir, ".git"), { recursive: true })
  return dir
}

// `git remote`, `git remote get-url` 과 `ssh -G` 의 답을 준다. remotes 가 null 이면 원격을 읽지 못한다
const withRemotes = <T>(remotes: Record<string, string> | null, action: () => T, ssh = "") =>
  withRun((argv, opts) => {
    if (argv[0] === "ssh") return answer(ssh)
    if (!argv.includes("remote")) return repoGit(() => answer("", 1))(argv, opts)
    if (remotes === null) return answer("", 128)
    return argv.includes("get-url") ? answer(`${remotes[argv.at(-1)!]}\n`) : answer(Object.keys(remotes).join("\n"))
  }, action)

describe("상태 파일", () => {
  test("켠 뒤 꺼질 시각 전까지만 켜져 있다. 상주 루프가 파일을 지우지 않아도 그 시각부터 꺼진 것이다", () => {
    assert.equal(workMode(NOON), null, "켜지 않았다")
    turnOn()
    assert.deepEqual(workMode(NOON + 7 * HOUR - 1), { at: NOON, until: NOON + 7 * HOUR, repo: "/repo/a" })
    assert.equal(workMode(NOON + 7 * HOUR), null)
    assert.equal(workMode(NOON + 24 * HOUR), null, "다음 날까지 켜져 있지 않다")
    assert.equal(savedWorkMode().kind, "saved", "파일은 그대로 있다")
  })

  test("깨진 파일은 꺼진 것이고, 다시 켜면 고쳐진다", () => {
    const at = NOON
    for (const text of ["{", "[]", "null", "{}", '{"at":1,"until":"x","repo":"/r"}', JSON.stringify({ at, until: at + 48 * HOUR, repo: "/r" }), JSON.stringify({ at, until: at - 1, repo: "/r" })]) {
      writeFileSync(workModeFile(), text)
      assert.equal(savedWorkMode().kind, "broken", text)
      assert.equal(workMode(NOON), null, text)
      assert.equal(workSplit(NOON), null, text)
    }
    turnOn()
    assert.notEqual(workMode(NOON), null)
  })

  test("시계를 되돌려도 남은 시간이 하루를 넘으면 켜진 것으로 보지 않는다", () => {
    turnOn()
    assert.equal(workMode(NOON - 48 * HOUR), null)
  })

  test("회사 저장소의 목록이 비었거나 머신 설정이 틀리면 켜져 있어도 자리를 나누지 않는다", () => {
    turnOn()
    assert.equal(workSplit(NOON), null, "설정이 없다")
    machine({ personal_max: 2 })
    assert.equal(workSplit(NOON), null, "목록이 없다")
    machine({ hosts: ["git.example.com"], personal_max: 0 })
    assert.equal(workSplit(NOON), null, "설정이 틀렸다")
    machine({ hosts: ["git.example.com"], personal_max: 2 })
    assert.equal(workSplit(NOON)?.settings.personalMax, 2)
    assert.equal(workSplit(NOON + 7 * HOUR), null, "꺼질 시각이 지났다")
  })

  test("HH:MM 을 그날의 시각으로 읽는다", () => {
    assert.equal(clockToday("19:00", NOON), NOON + 7 * HOUR)
    assert.equal(clockText(NOON + 7 * HOUR), "19:00")
    for (const wrong of ["7:00", "24:00", "19:60", "19", ""]) assert.equal(clockToday(wrong, NOON), null, wrong)
  })
})

describe("머신 설정", () => {
  test("work 절의 키와 기본값", () => {
    for (const key of ["off_at", "personal_max", "hosts", "paths"]) assert.ok(machineKnown(["work", key]), key)
    assert.deepEqual(workSettings(), { offAt: "19:00", personalMax: 3, hosts: [], paths: [], split: false })
    machine({ off_at: "18:30", personal_max: 1, hosts: ["git.example.com"], paths: ["~/work"] })
    assert.deepEqual(workSettings(), { offAt: "18:30", personalMax: 1, hosts: ["git.example.com"], paths: ["~/work"], split: true })
  })

  test("틀린 값을 거절한다", () => {
    const wrong = [
      { off_at: "7시" },
      { personal_max: 0 },
      { personal_max: "3" },
      { hosts: "git.example.com" },
      { hosts: ["https://git.example.com/x"] },
      { hosts: [""] },
      { paths: ["work"] },
      { paths: [3] },
      { other: 1 },
    ]
    for (const work of wrong) assert.equal(machineProblems({ work }).length, 1, JSON.stringify(work))
    assert.deepEqual(machineProblems({ work: { off_at: "00:00", personal_max: 1, hosts: [], paths: ["/work", "~/work/"] } }), [])
  })
})

describe("회사 저장소", () => {
  const settings = { hosts: ["Git.Example.com"], paths: [] as string[] }

  test("원격 가운데 하나라도 호스트가 같으면 회사 저장소다. 이름이 이어지는 다른 호스트는 아니다", () => {
    const repo = repoAt("app")
    const kind = (remotes: Record<string, string>) => withRemotes(remotes, () => repoKind(repo, settings))
    assert.equal(kind({ origin: "https://git.example.com/team/group/app.git" }), "work")
    assert.equal(kind({ origin: "git@GIT.example.com:team/app.git" }), "work")
    assert.equal(kind({ origin: "ssh://git@git.example.com:2222/team/app.git" }), "work")
    assert.equal(kind({ origin: "https://github.com/octo/app.git", upstream: "https://git.example.com/team/app.git" }), "work")
    assert.equal(kind({ origin: "https://github.com/octo/app.git" }), "personal")
    assert.equal(kind({ origin: "https://git.example.com.evil.test/a/b.git" }), "personal")
    assert.equal(kind({ origin: "https://github.com/git.example.com/app.git" }), "personal")
    assert.equal(kind({}), "personal", "원격이 없다")
  })

  test("한 이름의 주소를 모두 본다. 올리는 주소만 회사 호스트여도 회사 저장소고, 하나라도 읽지 못하면 모르는 것이다", () => {
    const repo = repoAt("app")
    const [own, company, alias] = ["https://github.com/octo/app.git", "https://git.example.com/team/app.git", "git@company:team/app.git"]
    // null 은 읽지 못한 주소다
    const kind = (urls: string[] | null, pushes: string[] | null) =>
      withRun(
        (argv, opts) => {
          if (argv[0] === "ssh") return answer("hostname git.example.com\n")
          if (!argv.includes("remote")) return repoGit(() => answer("", 1))(argv, opts)
          if (!argv.includes("get-url")) return answer("origin\n")
          assert.ok(argv.includes("--all"), argv.join(" "))
          const found = argv.includes("--push") ? pushes : urls
          return found ? answer(found.map((url) => `${url}\n`).join("")) : answer("", 2)
        },
        () => repoKind(repo, settings),
      )
    assert.equal(kind([own, company], [own]), "work")
    assert.equal(kind([own], [own, company]), "work")
    assert.equal(kind([own, alias], [own]), "work")
    assert.equal(kind([own, own], [own]), "personal")
    assert.equal(kind([own], null), "unknown")
    for (const url of ["git@git.example.com:/team/app.git", "git+ssh://git@git.example.com/team/app.git", "https://user@GIT.example.com/team/app.git"]) assert.equal(kind([own], [url]), "work", url)
    assert.equal(kind([own], ["/srv/mirror.git"]), "personal", "이 컴퓨터의 폴더다")
    assert.equal(kind([own], ["ext::proxy %S"]), "unsure", "어느 호스트인지 모르는 꼴이다")
    assert.equal(kind(null, [company]), "work", "다른 주소가 회사 호스트면 회사 저장소다")
  })

  test("ssh 별칭은 실제 호스트로 풀어 본다", () => {
    const repo = repoAt("app")
    assert.equal(
      withRemotes({ origin: "git@company:team/app.git" }, () => repoKind(repo, settings), "hostname git.example.com\n"),
      "work",
    )
  })

  test("대문자가 든 ssh 별칭은 받은 글자 그대로 푼다", () => {
    const repo = repoAt("app")
    for (const url of ["git@Company:team/app.git", "ssh://git@Company/team/app.git"]) {
      const kind = withRun(
        (argv, opts) => {
          if (argv[0] === "ssh") return answer(`hostname ${argv.at(-1) === "Company" ? "git.example.com" : argv.at(-1)}\n`)
          if (!argv.includes("remote")) return repoGit(() => answer("", 1))(argv, opts)
          return answer(argv.includes("get-url") ? `${url}\n` : "origin\n")
        },
        () => repoKind(repo, settings),
      )
      assert.equal(kind, "work", url)
    }
  })

  test("ssh 설정을 읽지 못한 별칭은 모르는 저장소다", () => {
    const repo = repoAt("app")
    assert.equal(
      withRemotes({ origin: "git@unread-alias:team/app.git" }, () => repoKind(repo, settings)),
      "unknown",
    )
  })

  test("점이나 밑줄이 든 ssh 별칭도 푼다. https 주소는 ssh 설정을 보지 않는다", () => {
    const repo = repoAt("app")
    const kind = (url: string) => withRemotes({ origin: url }, () => repoKind(repo, settings), "hostname git.example.com\n")
    for (const alias of ["work.git", "work_git", "git.example.com-me"]) assert.equal(kind(`git@${alias}:team/app.git`), "work", alias)
    assert.equal(kind("https://code.example.org/team/app.git"), "personal")
  })

  test("ssh 별칭을 풀 때 주소의 사용자와 포트를 함께 준다. 같은 별칭도 그에 따라 다른 호스트다", () => {
    const repo = repoAt("app")
    const asked: string[] = []
    const kind = (url: string, sshCommand = "") =>
      withRun(
        (argv, opts) => {
          if (argv[0] === "ssh") {
            asked.push(argv.slice(2).join(" "))
            const work = argv.join(" ").includes("-l worker") || argv.join(" ").includes("-p 2222")
            return answer(`hostname ${work ? "git.example.com" : "github.com"}\n`)
          }
          if (argv.includes("core.sshCommand")) return sshCommand ? answer(`${sshCommand}\n`) : answer("", 1)
          if (!argv.includes("remote")) return repoGit(() => answer("", 1))(argv, opts)
          return answer(argv.includes("get-url") ? `${url}\n` : "origin\n")
        },
        () => repoKind(repo, settings),
      )
    assert.equal(kind("git@code:team/app.git"), "personal")
    assert.equal(kind("worker@code:team/app.git"), "work")
    assert.equal(kind("ssh://git@code:2222/team/app.git"), "work")
    assert.deepEqual([...new Set(asked)], ["-l git code", "-l worker code", "-p 2222 -l git code"])
    // ssh 를 다른 설정으로 부르면 답을 믿을 수 없다. 열쇠만 고른 것은 괜찮다
    assert.equal(kind("git@code:team/app.git", "ssh -F other.conf"), "unsure")
    assert.equal(kind("worker@code:team/app.git", "ssh -F other.conf"), "work", "풀어서 회사 호스트면 회사 저장소다")
    for (const other of ["ssh -o HostName=git.example.com", "ssh -o 'ProxyCommand=x' -i key", "ssh -i key; other", "ssh -i $(other)", "/opt/wrap"])
      assert.equal(kind("git@code:team/app.git", other), "unsure", other)
    // 뒤의 셋은 Codex worker 의 워크트리에 orch 가 적는 값이다
    for (const own of ["ssh -i key -o IdentitiesOnly=yes", ...["/tmp/agent.sock", "/tmp/a b/agent.sock", "/tmp/it's/s"].map((sock) => sshCommandFor(sock)!)])
      assert.equal(kind("git@code:team/app.git", own), "personal", own)
  })

  test("이름만으로 개인이라고 할 수 없는 호스트는 확신할 수 없는 저장소다. 클라우드로 보내지 않는다", () => {
    const repo = repoAt("app")
    for (const url of [
      "https://10.0.0.7/team/app.git",
      "http://code/team/app.git",
      "https://me:a@b@github.com/octo/app.git",
      "ssh://git@[::1]/a.git",
      "[me@192.168.0.10:2222]:git/app.git",
      "me@[192.168.0.10]:git/a.git",
    ])
      assert.equal(
        withRemotes({ origin: url }, () => repoKind(repo, settings)),
        "unsure",
        url,
      )
  })

  test("읽지 못하는 꼴의 주소도 회사 호스트의 이름이 있으면 회사 저장소다", () => {
    const repo = repoAt("app")
    for (const url of [
      "[git.example.com:2222]:team/app.git",
      "git@[GIT.example.com]:team/app.git",
      "[git@git.example.com:2222]:team/app.git",
      "ssh://a:b@git.example.com/app.git",
      "ext::ssh git@git.example.com %S app.git",
    ])
      assert.equal(
        withRemotes({ origin: url }, () => repoKind(repo, settings)),
        "work",
        url,
      )
  })

  test("연결 워크트리에만 있는 회사 원격도 본다. 워크트리에서 부르든 주 checkout 에서 부르든 같다", () => {
    const repo = repoAt("app")
    const tree = join(root, "app-tree")
    const admin = join(repo, ".git/worktrees/app-tree")
    mkdirSync(tree, { recursive: true })
    mkdirSync(admin, { recursive: true })
    writeFileSync(join(admin, "config.worktree"), "")
    writeFileSync(join(admin, "gitdir"), `${join(tree, ".git")}\n`)
    writeFileSync(join(tree, ".git"), "")
    const kind = (from: string) =>
      withRun(
        (argv, opts) => {
          const at = argv.includes("-C") ? argv[argv.indexOf("-C") + 1] : opts?.cwd
          if (argv.includes("--git-common-dir")) return answer(`${join(repo, ".git")}\n`)
          if (!argv.includes("remote")) return repoGit(() => answer("", 1))(argv, opts)
          if (!argv.includes("get-url")) return answer(at === tree ? "origin\ncompany\n" : "origin\n")
          return answer(argv.at(-1) === "company" ? "https://git.example.com/team/app.git\n" : "https://github.com/octo/app.git\n")
        },
        () => repoKind(from, settings),
      )
    assert.deepEqual([kind(tree), kind(repo)], ["work", "work"])
    mkdirSync(join(repo, ".git/worktrees/broken"), { recursive: true })
    assert.equal(kind(repo), "work")
    writeFileSync(join(admin, "gitdir"), `${join(root, "gone/.git")}\n`)
    assert.equal(kind(repo), "personal", "위치를 적은 기록이 없는 워크트리는 개인 상한을 풀지 않는다")
    writeFileSync(join(repo, ".git/worktrees/broken/config.worktree"), "")
    assert.equal(kind(repo), "unknown", "기록이 깨진 워크트리는 원격을 알 수 없다")
  })

  test("연결 워크트리 하나만 회사 폴더에 있어도 회사 저장소다. 치우다 남은 폴더는 보지 않는다", () => {
    const repo = repoAt("personal/app")
    const tree = join(root, "company/app-tree")
    const admin = join(repo, ".git/worktrees/app-tree")
    mkdirSync(tree, { recursive: true })
    mkdirSync(admin, { recursive: true })
    writeFileSync(join(admin, "gitdir"), `${join(tree, ".git")}\n`)
    const kind = () => withRemotes({}, () => repoKind(repo, { hosts: [], paths: [join(root, "company")] }))
    assert.equal(kind(), "personal", ".git 파일이 없다")
    writeFileSync(join(tree, ".git"), "")
    assert.equal(kind(), "work")
  })

  test("폴더는 마디 단위로 견준다", () => {
    const [inside, beside] = [repoAt("work/app"), repoAt("work-notes")]
    const at = { hosts: [], paths: [`${join(root, "work")}/`] }
    assert.deepEqual(
      [inside, beside].map((repo) => withRemotes({}, () => repoKind(repo, at))),
      ["work", "personal"],
    )
    assert.equal(
      withRemotes({}, () => repoKind(inside, { hosts: [], paths: ["~/work"] })),
      homedir() === root ? "work" : "personal",
    )
  })

  test("클라우드에 보내지 않는 확인은 출근 모드가 꺼져 있어도 하고, 확인하지 못하면 막는다", () => {
    const repo = repoAt("app")
    const company = { origin: "https://git.example.com/team/app.git" }
    assert.equal(
      withRemotes(company, () => workRepoBlock(repo)),
      null,
      "설정이 없으면 지금과 같다",
    )
    machine({ hosts: ["git.example.com"] })
    assert.equal(withRemotes(company, () => workRepoBlock(repo))?.work, true)
    assert.match(withRemotes({ origin: "https://10.0.0.7/a.git" }, () => workRepoBlock(repo))?.reason ?? "", /호스트를 확인하지 못해/)
    assert.equal(
      withRemotes({ origin: "https://github.com/octo/app.git" }, () => workRepoBlock(repo)),
      null,
    )
    assert.match(withRemotes(null, () => workRepoBlock(repo))?.reason ?? "", /호스트를 확인하지 못해/)
    machine({ hosts: "git.example.com" })
    assert.match(withRemotes(company, () => workRepoBlock(repo))?.reason ?? "", /work\.hosts/)
  })
})
