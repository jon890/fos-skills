// 옛 공통 지시서를 정리하는 명령이 저장소 내용을 잃지 않는지 임시 저장소로 본다. git 은 메모리 가짜이고 프로세스를 띄우지 않는다.
// 스펙: docs/features/orch/common-rules-from-skill/spec.md 의 REQ5, REQ7. 분류는 design.md 의 「정리 명령」 표다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, test } from "node:test"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { main as entry } from "../../bin/orch.ts"
import { startScript } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { withInprocReference } from "../../tests/helpers/reference-inproc.ts"
import { withRun } from "../lib/proc.ts"
import { isOwn, keptOriginal, readCommonDocument } from "../lib/spec/common-document.ts"
import { applyMigration, main, planMigration, type Writes } from "./common-migrate.ts"

const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

// 값을 모두 정해 둔 설정. 분류만 보는 테스트가 값 때문에 막히지 않게 한다
const VALUES = { verify_command: "npm test", format_command: false, read_first: "`A.md`", commit_format: "x", pr_format: "y", design_dir: "d/", remote_access: "접속하지 않는다." }
const FULL = { finish: { base_branch: "main" }, worker: { common: VALUES } }

function world(copy: string, config: Record<string, unknown> = FULL, specs = ".orch/specs") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "common-migrate-")))
  made.push(dir)
  const git = new MemoryGit()
  assert.equal(git.run(["init", "-q", "-b", "main", dir], { cwd: dir }).code, 0)
  mkdirSync(join(dir, ".git", "info"), { recursive: true })
  writeFileSync(join(dir, ".git", "info", "exclude"), "/.orch/\n")
  const file = join(dir, specs, "spec-common.md")
  mkdirSync(dirname(file), { recursive: true })
  mkdirSync(join(dir, ".orch"), { recursive: true })
  writeFileSync(file, copy)
  const configFile = join(dir, ".orch", "config.json")
  writeFileSync(configFile, JSON.stringify(config))
  const on = <T>(action: () => T): T => withRun((argv, opts) => git.run(argv.slice(1), { cwd: opts.cwd }), action)
  return {
    dir,
    file,
    configFile,
    git,
    on,
    plan: () => on(() => planMigration(dir)),
    apply: (confirm: string, writes?: Writes) => on(() => applyMigration(dir, confirm, { writes })),
    text: () => readFileSync(file, "utf8"),
    config: () => JSON.parse(readFileSync(configFile, "utf8")),
  }
}

// 폴더 안 모든 파일의 내용과 수정 시각
function snapshot(dir: string): Record<string, string> {
  return Object.fromEntries(
    (readdirSync(dir, { recursive: true }) as string[])
      .map((name) => join(dir, name))
      .filter((file) => statSync(file).isFile())
      .sort()
      .map((file) => [file, `${statSync(file).mtimeMs} ${readFileSync(file, "utf8")}`]),
  )
}

const texts = (rows: { text: string }[]) => rows.map((row) => row.text)

test("keep 이 붙은 규칙은 남겨 저장소가 바꿔 쓴 규칙으로 쓴다", () => {
  const plan = world("- 우리 방식 <!-- orch-rule: status-only keep 이유: 다르다 -->\n  - 하위\n").plan()
  assert.deepEqual([texts(plan.remove), plan.blocked], [[], []])
  assert.equal(plan.keep.length, 2)
  assert.ok(plan.text.includes("- 우리 방식 <!-- orch-rule: status-only -->\n  - 하위"))
  assert.equal(plan.text.split("orch-rule: status-only ").length, 2)
})

test("이름만 있는 지금 규칙은 하위 줄까지 지우고, 저장소가 고친 문장은 지워질 문장으로 보인다", () => {
  const plan = world("- 낡은 문장이다. <!-- orch-rule: status-only -->\n  - 저장소가 추가한 줄\n").plan()
  assert.deepEqual(texts(plan.changed), ["- 낡은 문장이다. <!-- orch-rule: status-only -->", "  - 저장소가 추가한 줄"])
  assert.deepEqual(plan.keep, [])
  assert.ok(!plan.text.includes("낡은 문장이다"))
})

test("이름이 하위 줄에만 있는 항목은 남기고 자리를 고칠 때까지 막는다", () => {
  const w = world("- 저장소 부모\n  - 아래 <!-- orch-rule: verify -->\n")
  const plan = w.plan()
  assert.equal(plan.keep.length, 2)
  assert.match(plan.blocked.join("\n"), /^2줄: 규칙 이름 verify 이 하위 줄에만 있다/)
  const before = w.text()
  assert.equal(w.apply(plan.fingerprint).backup, null)
  assert.equal(w.text(), before)
})

test("스킬이 없앤 규칙은 지난 틀의 문장과 같으면 지우고 다르면 남긴다", () => {
  const history = JSON.parse(readFileSync(new URL("./common-history.json", import.meta.url), "utf8")).lines as string[]
  const old = history.find((line) => line.startsWith("- ") && line.includes("orch-rule: adr "))!
  assert.deepEqual(world(`${old}\n`).plan().keep, [])
  const mine = world("- 우리 ADR 규칙 <!-- orch-rule: adr -->\n").plan()
  assert.deepEqual(texts(mine.keep), ["- 우리 ADR 규칙 <!-- orch-rule: adr -->"])
  assert.deepEqual(mine.blocked, [])
})

test("이름 없는 항목은 모든 줄이 틀의 문장일 때만 지우고 모르는 줄이 하나라도 있으면 전체를 남긴다", () => {
  const known = "- 의존성은 워크트리 안에서 lockfile 로 설치한다.\n  - 원래 저장소의 의존성 폴더를 링크로 걸지 않는다.\n"
  assert.deepEqual(world(known).plan().keep, [])
  assert.equal(world(`${known}  - 우리는 pnpm 을 쓴다.\n`).plan().keep.length, 3)
})

test("이름 없는 저장소 한 줄 규칙은 칸만 있는 틀의 줄과 같다고 보지 않는다", () => {
  const plan = world("- 저장소만의 규칙이다.\n").plan()
  assert.deepEqual([texts(plan.keep), plan.remove], [["- 저장소만의 규칙이다."], []])
})

test("틀의 제목과 주석은 지우고, 아래에 남길 줄이 있는 제목과 저장소의 문단, 코드 블록은 남긴다", () => {
  const copy =
    "## 공통 규칙 (모든 worker)\n\n### 도구 사용\n\n- 우리 도구 규칙\n\n### 진행 보고\n\n- 낡음 <!-- orch-rule: status-only -->\n\n## 우리 절\n\n우리 문단이다.\n\n```bash\nnpm run ours\n```\n"
  const plan = world(copy).plan()
  assert.deepEqual(texts(plan.keep), ["## 공통 규칙 (모든 worker)", "### 도구 사용", "- 우리 도구 규칙", "## 우리 절", "우리 문단이다.", "```bash", "npm run ours", "```"])
})

test("저장소의 코드 블록은 안에 다른 코드 블록 표시가 있어도 닫는 줄까지 통째로 남긴다", () => {
  const block = ["````md", "```", "- 지정된 워크트리에서만 작업한다.", "```", "npm run ours", "````"]
  const plan = world(`## 우리 절\n\n${block.join("\n")}\n`).plan()
  assert.deepEqual([texts(plan.keep), plan.remove], [["## 우리 절", ...block], []])
})

test("닫히지 않은 코드 블록이 있으면 그 뒤의 저장소 글을 지우지 않고 줄 번호로 막는다", () => {
  for (const close of ["  ```", "  ```` 끝", ""]) {
    const copy = `- 낡은 규칙 <!-- orch-rule: status-only -->\n  \`\`\`\`bash\n  npm test\n${close}\n- 우리 규칙 하나\n\n## 우리 절\n우리 문단\n`
    const plan = world(copy).plan()
    assert.deepEqual(plan.remove, [], close)
    for (const mine of ["- 우리 규칙 하나", "## 우리 절", "우리 문단"]) assert.ok(texts(plan.keep).includes(mine), mine)
    assert.match(plan.blocked.join("\n"), /^2줄: 코드 블록이 닫히지 않아/m)
  }
})

test("잘못 닫은 코드 블록이 뒤 블록의 닫는 줄까지 이어져도 저장소 글을 지우지 않고 막는다", () => {
  for (const close of ["  ``` 끝", "  ```bash"]) {
    const mine = ["- 우리 규칙 하나", "## 우리 절", "우리 문단", "```bash", "npm run ours", "```", "끝 문단"]
    const plan = world(["- 낡은 규칙 <!-- orch-rule: status-only -->", "  ```bash", "  npm test", close, ...mine, ""].join("\n")).plan()
    assert.deepEqual(plan.remove, [], close)
    for (const line of mine) assert.ok(texts(plan.keep).includes(line), line)
    assert.match(plan.blocked.join("\n"), /^5줄: 앞 항목의 코드 블록 안에 들여쓰지 않은 줄/m)
  }
})

const COPY = [
  "## 공통 규칙 (모든 worker)",
  "",
  "- 대상 저장소는 REPO_PATH 이고, 지정된 워크트리에서만 작업한다.",
  "  - 워크트리는 지시서가 정한 브랜치 이름으로 `origin/main` 최신 위에 만든다.",
  "- 먼저 `docs/start.md` 를 읽는다.",
  "- 커밋은 관심사별로 나누고 제목은 저장소 `git log` 관례의 형식으로 쓴다.",
  "  - 코드를 고친 뒤 `npm run fmt` 를 돌린다.",
  "- 검증 명령(`npm run check`)을 실제로 실행한다. <!-- orch-rule: verify -->",
  "- **PR 생성은 지시서가 허락한 경우에만 한다.** <!-- orch-rule: pr-permission -->",
  "  - 제목과 본문은 우리 양식 을 따른다.",
  "- 공유 DB 에 마이그레이션을 적용하지 않는다.",
  "- 서버는 읽기만 한다.",
  "- 프로세스는 자기가 띄운 PID 로만 끈다.",
  "- 설계와 근거 문서는 `docs/rfc/` 에 둔다.",
  "- 우리만의 규칙",
  "",
].join("\n")
const BASE = { finish: { base_branch: "main" } }

const copyWorld = (edit: (text: string) => string = (text) => text, config: Record<string, unknown> = BASE, specs?: string) => {
  const w = world("", config, specs)
  writeFileSync(w.file, edit(COPY.replace("REPO_PATH", w.dir)))
  return w
}

test("사본에 채운 값을 읽어 설정으로 옮기고 기본값과 같은 값은 옮기지 않는다", () => {
  const plan = copyWorld().plan()
  assert.deepEqual(plan.blocked, [])
  assert.deepEqual(plan.values, {
    verify_command: "npm run check",
    format_command: "npm run fmt",
    read_first: "`docs/start.md`",
    pr_format: "우리 양식",
    design_dir: "docs/rfc/",
    remote_access: "서버는 읽기만 한다.",
  })
  assert.deepEqual(texts(plan.keep), ["## 공통 규칙 (모든 worker)", "- 우리만의 규칙"])
  for (const part of ["검증 명령(`npm run check`)", "- 서버는 읽기만 한다. <!-- orch-rule: remote-access -->", "- 우리만의 규칙"]) assert.ok(plan.text.includes(part), part)
  assert.ok(
    plan.added.some((row) => row.text.includes("orch-rule: heavy-queue")),
    "새로 받게 될 규칙을 보인다",
  )
  assert.ok(!plan.added.some((row) => row.text.includes("orch-rule: verify ")))
})

for (const [label, inside] of [
  ["명령 하나", "`npm run check`"],
  ["명령 뒤에 설명과 다른 명령", "`./gradlew test`, 프런트를 바꿨으면 `cd frontend && npm run lint`"],
  ["문서와 명령", "``AGENTS.md` 의 명령 전부와 `pnpm check:pii``"],
  ["두 겹 백틱 명령", "`` echo `date` ``"],
] as const)
  test(`검증 줄의 괄호 안이 ${label}이어도 글을 잃지 않고 값으로 옮긴다`, () => {
    const plan = copyWorld((text) => text.replace("`npm run check`", inside)).plan()
    assert.deepEqual(plan.blocked, [])
    assert.ok(!plan.changed.some((row) => row.text.includes("orch-rule: verify ")))
    // 합친 문서의 글이 사본의 글과 같다. 바깥 백틱이 두 겹이던 문서 이름만 한 겹이 된다
    const line = plan.text.split("\n").find((row) => row.includes("orch-rule: verify "))!
    assert.ok(line.includes(`검증 명령(${inside.replace(/^``(?! )|(?<! )``$/g, "`")})`), line)
  })

test("keep 이 붙은 검증 줄은 그대로 남기고 그 줄에서 값을 뽑지 않는다", () => {
  const line = "- 검증 명령(`CLAUDE.md` 가 적은 검사)을 실제로 실행한다. <!-- orch-rule: verify keep -->"
  const plan = copyWorld((text) => text.replace(/- 검증 명령.*/, line)).plan()
  assert.deepEqual(plan.blocked, [])
  assert.equal(plan.values.verify_command, undefined)
  assert.ok(texts(plan.keep).includes(line))
  assert.ok(plan.text.includes("검증 명령(`CLAUDE.md` 가 적은 검사)"))
})

for (const [label, edit, want] of [
  ["서버 접속 규칙의 자리를 찾지 못하면", (text: string) => text.replace("- 서버는 읽기만 한다.\n", ""), /값 remote_access: 사본에서 값의 자리를 찾지 못했다/],
  ["값의 후보가 여럿이면", (text: string) => `${text}- 설계와 근거 문서는 \`other/\` 에 둔다.\n`, /값 design_dir: 사본에 후보가 여럿이다\(docs\/rfc\/ \/ other\/\)/],
  ["기준 브랜치가 orch 가 읽은 값과 다르면", (text: string) => text.replace("origin/main", "origin/develop"), /기준 브랜치\(develop\)가 orch 가 읽은 값\(main\)과 다르다/],
  ["저장소 경로가 다르면", (text: string) => text.replace(/대상 저장소는 \S+/, "대상 저장소는 /other/repo"), /저장소 경로\(\/other\/repo\)가/],
  ["기본값 없는 값이 빠지면", (text: string) => text.replace(/ {2}- 코드를 고친 뒤.*\n/, ""), /빠진 값 format_command: orch config set worker\.common\.format_command/],
] as const)
  test(`${label} 적용을 막고 이유와 채우는 방법을 알린다`, () => {
    const w = copyWorld(edit)
    const before = snapshot(w.dir)
    const plan = w.plan()
    assert.match(plan.blocked.join("\n"), want)
    assert.equal(w.apply(plan.fingerprint).backup, null)
    const after = snapshot(w.dir)
    for (const file of [w.file, w.configFile]) assert.equal(after[file], before[file])
  })

test("설정에 있는 값과 사본의 값이 다르면 칸 이름과 두 값을 알리고 적용을 막는다", () => {
  const w = copyWorld()
  writeFileSync(w.configFile, JSON.stringify({ ...BASE, worker: { common: { verify_command: "make other" } } }))
  const before = snapshot(w.dir)
  const plan = w.plan()
  const reason = plan.blocked.find((row) => row.startsWith("값 verify_command:")) ?? ""
  assert.ok(reason.includes("make other") && reason.includes("npm run check"), plan.blocked.join("\n"))
  assert.equal(w.apply(plan.fingerprint).backup, null)
  for (const file of [w.file, w.configFile]) assert.equal(snapshot(w.dir)[file], before[file])
})

test("설정의 값을 사본과 같게 맞추면 막지 않는다", () => {
  const w = copyWorld()
  writeFileSync(w.configFile, JSON.stringify({ ...BASE, worker: { common: { verify_command: "npm run check" } } }))
  assert.deepEqual(w.plan().blocked, [])
})

test("지문이 없거나 다르면 쓰지 않고, 미리보기 뒤 사본이나 설정이 바뀌어도 쓰지 않는다", () => {
  const w = copyWorld()
  const { fingerprint } = w.plan()
  for (const confirm of ["", "nope"]) {
    const done = w.apply(confirm)
    assert.deepEqual([done.stale, done.backup], [true, null])
  }
  writeFileSync(w.file, `${w.text()}- 그 사이 더한 줄\n`)
  assert.equal(w.apply(fingerprint).stale, true)
  const again = w.plan().fingerprint
  writeFileSync(w.configFile, JSON.stringify({ ...BASE, worker: { commit_check: true } }))
  assert.equal(w.apply(again).stale, true)
  assert.ok(!isOwn(w.text()))
})

test("적용하면 원본을 그대로 보관하고 값은 설정에, 남길 줄은 저장소 파일에 둔다", () => {
  const w = copyWorld()
  const original = w.text()
  const plan = w.plan()
  const { backup } = w.apply(plan.fingerprint)
  assert.ok(backup?.startsWith(join(w.dir, ".orch", "state", "common-rules")))
  assert.equal(readFileSync(backup!, "utf8"), original)
  assert.equal(keptOriginal(w.text()), backup)
  assert.deepEqual(w.config().worker.common, plan.values)
  const done = w.on(() => readCommonDocument(w.dir))
  assert.deepEqual([done.state, done.errors, done.warnings], ["own", [], []])
  assert.equal(done.text, plan.text, "미리보기의 합친 문서와 worker 가 받을 문서가 같다")
  const again = w.plan()
  assert.deepEqual([again.state, again.text], ["own", plan.text])
})

test("설정을 쓴 뒤 저장소 파일에서 실패해도 정리 안 함으로 남고 다시 적용하면 끝난다", () => {
  const w = copyWorld()
  const original = w.text()
  const first = w.plan()
  assert.throws(
    () =>
      w.apply(first.fingerprint, {
        config: (file, values) => writeFileSync(file, JSON.stringify({ ...BASE, worker: { common: values } })),
        file: () => {
          throw new Error("디스크 오류")
        },
      }),
    /디스크 오류/,
  )
  assert.equal(w.text(), original)
  const second = w.plan()
  assert.deepEqual([second.state, second.blocked], ["copy", []])
  assert.ok(w.apply(second.fingerprint).backup)
  assert.equal(w.on(() => readCommonDocument(w.dir)).text, first.text)
})

// 명령을 진입점부터 부른다. 설정 참고 파일 갱신까지 함께 본다
async function command(w: ReturnType<typeof world>, args: string[]) {
  const done = await withInprocReference(() =>
    inProcess(() => entry(["spec", "common-migrate", ...args], startScript), {
      cwd: w.dir,
      env: { ORCH_DIR: undefined, ORCH_CONTEXT: undefined, ORCH_ENTRY_HOP: undefined, ORCH_OUTPUT: undefined, ORCH_SCRIPTS_DIR: new URL("..", import.meta.url).pathname.replace(/\/$/, "") },
      runner: (argv, opts) => w.git.run(argv.slice(1), { cwd: opts.cwd }),
    }),
  )
  return { code: done.code, out: done.stdout + done.stderr }
}

test("미리보기 명령은 설정 참고 파일까지 아무 파일도 바꾸지 않는다", async () => {
  const w = copyWorld()
  const before = snapshot(join(w.dir, ".orch"))
  const done = await command(w, [])
  assert.equal(done.code, 0, done.out)
  for (const word of ["MIGRATE-REMOVE", "MIGRATE-KEEP", 'MIGRATE-VALUE worker.common.verify_command "npm run check"', "MIGRATE-NEW", "---- 합친 문서 ----", "MIGRATE-FINGERPRINT", "MIGRATE-PREVIEW"])
    assert.ok(done.out.includes(word), word)
  assert.deepEqual(snapshot(join(w.dir, ".orch")), before)
})

test("지시서 폴더를 옮긴 저장소에서 출력한 되돌리기 명령대로 하면 실제로 읽는 파일이 원본과 같아진다", async () => {
  const w = copyWorld((text) => text, { finish: { base_branch: "main", specs_dir: "work/my specs" } }, "work/my specs")
  const original = w.text()
  const done = await command(w, ["--apply", "--confirm", w.plan().fingerprint])
  assert.equal(done.code, 0, done.out)
  assert.ok(isOwn(w.text()))
  assert.match(done.out, /orch config unset worker\.common --repo /)
  const [, from, to] = /^ {2}cp ('[^']+'|\S+) ('[^']+'|\S+)$/m.exec(done.out)!
  writeFileSync(to.replaceAll("'", ""), readFileSync(from.replaceAll("'", "")))
  assert.equal(w.text(), original)
})

test("--confirm 만 주거나 모르는 인자를 주면 사용법 오류다", async () => {
  for (const args of [["--confirm", "x"], ["--no-such"]]) {
    const done = await inProcess(() => main(args), {})
    assert.equal(done.code, 2)
    assert.match(done.stderr, /사용법/)
  }
})

test("지시서가 가리킨 별도 사본은 그 파일의 지문으로만 정리하고 기본 사본을 그대로 둔다", async () => {
  const w = world("- 저장소 고유 규칙\n")
  const original = w.text()
  const relative = "my specs/worker-common.md"
  const file = join(w.dir, relative)
  mkdirSync(dirname(file))
  writeFileSync(file, original)
  const before = w.on(() => readCommonDocument(w.dir, { file }))
  assert.match(before.errors.join("\n"), /--file '[^']+\/my specs\/worker-common\.md'/)

  const preview = await command(w, ["--file", relative])
  assert.equal(preview.code, 0, preview.out)
  assert.equal(readFileSync(file, "utf8"), original)
  assert.match(preview.out, /--file '[^']+\/my specs\/worker-common\.md' --apply --confirm /)
  const [, fingerprint] = /^MIGRATE-FINGERPRINT (\S+)$/m.exec(preview.out)!
  const stale = await command(w, ["--apply", "--confirm", fingerprint])
  assert.equal(stale.code, 1, stale.out)
  assert.match(stale.out, /MIGRATE-STALE/)

  const done = await command(w, ["--file", relative, "--apply", "--confirm", fingerprint])
  assert.equal(done.code, 0, done.out)
  assert.equal(w.text(), original)
  const after = w.on(() => readCommonDocument(w.dir, { file }))
  assert.deepEqual(after.errors, [])
  assert.match(after.text, /저장소 고유 규칙/)
  const [, from, to] = /^ {2}cp ('[^']+'|\S+) ('[^']+'|\S+)$/m.exec(done.out)!
  assert.equal(to, `'${file}'`)
  assert.equal(readFileSync(from.replaceAll("'", ""), "utf8"), original)
})

test("지정한 공통 지시서가 없으면 기본 사본으로 바꾸지 않고 멈춘다", async () => {
  const w = copyWorld()
  const before = snapshot(w.dir)
  const done = await command(w, ["--file", "missing.md"])
  assert.equal(done.code, 2, done.out)
  assert.match(done.out, /공통 지시서 파일이 없다: .*missing\.md/)
  assert.deepEqual(snapshot(w.dir), before)
})

test("남긴 저장소 글의 코드 블록 안 빈 줄은 그대로 둔다", () => {
  const plan = world("- 저장소 예시다.\n  ```\n  a\n\n\n  b\n  ```\n\n\n\n- 저장소 규칙이다.\n").plan()
  assert.match(plan.own, / {2}a\n\n\n {2}b\n {2}```\n\n- 저장소 규칙이다/)
})
