// 출근 모드의 상태 파일과 회사 저장소 판정을 임시 머신 폴더와 가짜 git 으로 본다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { sshCommandFor } from "../launch/ssh-agent.ts"
import { linkedWorktree, repoGit } from "../../../tests/helpers/repo-git.ts"
import { remoteAnswer, type Remotes } from "../../../tests/helpers/ssh-answer.ts"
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

// `git remote`, `ssh -G`, core.sshCommand 의 답을 준다. remotes 가 null 이면 원격을 읽지 못한다
const withRemotes = <T>(remotes: Remotes | null, action: () => T, ssh: string | ((args: string) => string) = "", sshCommand = "") =>
  withRun((argv, opts) => {
    if (argv[0] === "ssh") return answer(typeof ssh === "string" ? ssh : `hostname ${ssh(argv.slice(2).join(" "))}\n`)
    if (argv.includes("core.sshCommand")) return sshCommand ? answer(`${sshCommand}\n`) : answer("", 1)
    if (!argv.includes("remote")) return repoGit(() => answer("", 1))(argv, opts)
    return remotes === null ? answer("", 128) : remoteAnswer(argv, remotes)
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

  test("ssh 별칭은 실제 호스트로 풀어 본다. 풀지 못한 별칭과 읽지 못한 원격은 모르는 저장소다", () => {
    const repo = repoAt("app")
    const kind = (url: string, ssh = "hostname git.example.com\n") => withRemotes({ origin: url }, () => repoKind(repo, settings), ssh)
    for (const alias of ["company", "work.git", "work_git", "git.example.com-me"]) assert.equal(kind(`git@${alias}:team/app.git`), "work", alias)
    assert.equal(kind("https://code.example.org/team/app.git"), "personal", "https 주소는 ssh 설정을 보지 않는다")
    assert.equal(kind("git@unread:team/app.git", ""), "unknown")
    assert.equal(
      withRemotes(null, () => repoKind(repo, settings)),
      "unknown",
    )
  })

  test("맥의 자리에서는 회사 목록에 있는지만 본다. 드문 꼴도 회사 호스트의 이름이 있으면 회사고, 없으면 개인이라 개인 상한을 지킨다", () => {
    const repo = repoAt("app")
    const kind = (url: string) =>
      withRemotes(
        { origin: url },
        () => repoKind(repo, settings),
        (args) => args.split(" ").at(-1)!,
      )
    for (const url of [
      "https://git.example.com./a.git",
      "[git@git.example.com:2222]:a.git",
      "git@[git.example.com]:a.git",
      "ssh://a:b@git.example.com/a.git",
      "git://git.example.com/a.git",
      "ext::ssh git@git.example.com %S a.git",
    ])
      assert.equal(kind(url), "work", url)
    for (const url of ["https://10.0.0.7/a.git", "me@nas:a.git", "[me@10.0.0.7:2222]:a.git", "/srv/mirror.git"]) assert.equal(kind(url), "personal", url)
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

  const cloudBlock = (remotes: Remotes | null, ssh: string | ((args: string) => string) = "", sshCommand = "") => {
    machine({ hosts: ["git.example.com"] })
    return withRemotes(remotes, () => workRepoBlock(repoAt("app")), ssh, sshCommand)
  }

  test("클라우드에는 원격이 모두 정확히 github.com 인 저장소만 간다. 회사 목록에 없다는 것은 근거가 아니다", () => {
    const own = "https://github.com/octo/app.git"
    const same = (args: string) => args.split(" ").at(-1)!
    for (const url of [own, "https://me@github.com/octo/app.git", "git@github.com:octo/app.git", "ssh://git@github.com/octo/app.git"]) assert.equal(cloudBlock({ origin: url }, same), null, url)
    for (const url of [
      "https://github.com./octo/app.git",
      "https://GitHub.com/octo/app.git",
      "https://github.com.evil.test/a.git",
      "https://evil.test/github.com/a.git",
      "https://github.com@evil.test/a.git",
      "https://me:a@b@github.com/a.git",
      "https://git%2eexample.com/a.git",
      "http://github.com/a.git",
      "https://github.com:8443/a.git",
      "https://gitlab.com/octo/app.git",
      "git@github.com.:octo/app.git",
      "[git@github.com]:a.git",
      "me@nas:a.git",
      "/srv/mirror.git",
      "file:///srv/mirror.git",
      "ext::ssh github.com %S a.git",
    ])
      assert.match(cloudBlock({ origin: own, other: url }, same)?.reason ?? "", /개인 저장소라고 확인하지 못해/, url)
    // 다 읽고 정한 답은 기다려도 풀리지 않는다. 읽지 못한 원격과 풀지 못한 별칭은 풀릴 수 있다
    const settled = [{ origin: "https://gitlab.com/a.git" }, {}, null, { origin: "git@code:a.git" }].map((remotes) => cloudBlock(remotes)?.settled)
    assert.deepEqual(settled, [true, true, undefined, undefined])
    assert.match(cloudBlock({})?.reason ?? "", /확인하지 못해/, "원격이 없다")
    assert.match(cloudBlock(null)?.reason ?? "", /확인하지 못해/, "읽지 못했다")
    assert.equal(cloudBlock({ origin: own, "-backup": own }), null, "하이픈으로 시작하는 원격 이름")
    // 한 이름의 주소를 모두 본다. 받는 주소가 여럿이고 올리는 주소가 따로 있어도 같다
    const both = (fetch: string[], push: string[]) => cloudBlock({ origin: { fetch, push } })
    const company = "https://git.example.com/team/app.git"
    assert.equal(both([own], [own]), null)
    assert.equal(both([own, company], [own])?.work, true)
    assert.equal(both([own], [own, company])?.work, true)
    assert.ok(both([own, "https://code.example.org/a.git"], [own]))
    assert.equal(both([own], [])?.settled, undefined, "올리는 주소를 읽지 못했다")
    assert.ok(both([own], []))
  })

  test("클라우드의 ssh 주소는 사용자와 포트를 함께 주어 푼 답이 정확히 github.com 이어야 한다", () => {
    const asked = new Set<string>()
    const ssh = (args: string) => (asked.add(args), /-l worker|-p 2222/.test(args) ? "git.example.com" : "github.com")
    assert.equal(cloudBlock({ origin: "git@code:octo/app.git" }, ssh), null)
    assert.equal(cloudBlock({ origin: "worker@code:octo/app.git" }, ssh)?.work, true)
    assert.equal(cloudBlock({ origin: "ssh://git@code:2222/octo/app.git" }, ssh)?.work, true)
    assert.deepEqual([...asked], ["-l git code", "-l worker code", "-p 2222 -l git code"])
    for (const host of ["github.com.", "ssh.github.com", "10.0.0.7"])
      assert.ok(
        cloudBlock({ origin: "git@code:octo/app.git" }, () => host),
        host,
      )
    assert.ok(cloudBlock({ origin: "git@code:octo/app.git" }, ""), "풀지 못했다")
    // ssh 를 다른 설정으로 부르면 답을 믿을 수 없다. 열쇠만 고른 것은 괜찮다. 뒤의 셋은 Codex worker 의 워크트리에 orch 가 적는 값이다
    for (const other of ["ssh -F other.conf", "ssh -o HostName=git.example.com", "ssh -i key; other", "ssh -i $(other)", "/opt/wrap"])
      assert.ok(cloudBlock({ origin: "git@code:octo/app.git" }, ssh, other), other)
    for (const own of ["ssh -i key -o IdentitiesOnly=yes", ...["/tmp/agent.sock", "/tmp/a b/agent.sock", "/tmp/it's/s"].map((sock) => sshCommandFor(sock)!)])
      assert.equal(cloudBlock({ origin: "git@code:octo/app.git" }, ssh, own), null, own)
  })

  test("활성 워크트리마다 git 이 실제로 쓰는 원격을 본다. 워크트리 설정 파일이 없어도 같고, 어디서 부르든 같다", () => {
    machine({ hosts: ["git.example.com"] })
    const repo = repoAt("app")
    const tree = join(root, "app-tree")
    linkedWorktree(repo, tree)
    // 브랜치 조건부 설정(includeIf)으로 연결 워크트리에서만 보이는 원격이다
    const read = <T>(there: string | null, action: () => T) =>
      withRun((argv, opts) => {
        if (!argv.includes("remote")) return repoGit(() => answer("", 1))(argv, opts)
        const own = { origin: "https://github.com/octo/app.git" }
        if (argv[argv.indexOf("-C") + 1] !== tree) return remoteAnswer(argv, own)
        return there === null ? answer("", 128) : remoteAnswer(argv, { ...own, other: there })
      }, action)
    for (const from of [repo, tree]) {
      const block = (there: string | null) => read(there, () => workRepoBlock(from))
      assert.equal(block("https://git.example.com/team/app.git")?.work, true)
      assert.equal(
        read("https://git.example.com/team/app.git", () => repoKind(from, settings)),
        "work",
      )
      assert.match(block("https://code.example.org/a.git")?.reason ?? "", /확인하지 못해/)
      assert.match(block(null)?.reason ?? "", /확인하지 못해/, "읽지 못한 워크트리가 있다")
      assert.equal(block("https://github.com/octo/fork.git"), null)
    }
    // 있는지 볼 수 없는 워크트리는 사라진 것이 아니다. 권한 오류 대신 서로 가리키는 링크로 만든다
    const record = join(repo, ".git/worktrees/app-tree/gitdir")
    symlinkSync("loop", join(root, "loop"))
    writeFileSync(record, `${join(root, "loop/app-tree/.git")}\n`)
    const unseen = read(null, () => workRepoBlock(repo))
    assert.deepEqual([/확인하지 못해/.test(unseen?.reason ?? ""), unseen?.settled], [true, undefined])
    writeFileSync(record, `${join(tree, ".git")}\n`)
    rmSync(join(tree, ".git"))
    assert.equal(
      read(null, () => workRepoBlock(repo)),
      null,
      "치우다 남은 폴더는 활성 워크트리가 아니다",
    )
    rmSync(join(repo, ".git/worktrees/app-tree/gitdir"))
    const lost = read(null, () => workRepoBlock(repo))
    assert.match(lost?.reason ?? "", /확인하지 못해/, "어디인지 읽지 못한 워크트리가 있다")
    assert.equal(lost?.settled, undefined, "git 이 만들거나 지우는 순간일 수 있어 기다린다")
    assert.equal(
      read(null, () => repoKind(repo, settings)),
      "personal",
      "맥의 개인 상한은 풀지 않는다",
    )
  })

  test("서브모듈처럼 연결 워크트리를 찾을 수 없는 저장소는 기다려도 클라우드로 가지 않는다", () => {
    machine({ hosts: ["git.example.com"] })
    const repo = join(root, "sub")
    mkdirSync(repo)
    writeFileSync(join(repo, ".git"), "gitdir: ../app/.git/modules/sub\n")
    const block = withRun(
      (argv) => {
        if (argv.includes("remote")) return remoteAnswer(argv, { origin: "https://github.com/octo/app.git" })
        if (argv.includes("--git-common-dir")) return answer(join(root, "app/.git/modules/sub"))
        return argv.includes("--show-toplevel") ? answer(repo) : answer("", 1)
      },
      () => workRepoBlock(repo),
    )
    assert.equal(block?.settled, true)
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
    assert.match(withRemotes({ origin: "https://10.0.0.7/a.git" }, () => workRepoBlock(repo))?.reason ?? "", /개인 저장소라고 확인하지 못해/)
    assert.equal(
      withRemotes({ origin: "https://github.com/octo/app.git" }, () => workRepoBlock(repo)),
      null,
    )
    assert.match(withRemotes(null, () => workRepoBlock(repo))?.reason ?? "", /개인 저장소라고 확인하지 못해/)
    machine({ hosts: "git.example.com" })
    assert.match(withRemotes(company, () => workRepoBlock(repo))?.reason ?? "", /work\.hosts/)
  })
})
