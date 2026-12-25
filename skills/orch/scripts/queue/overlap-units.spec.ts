// overlap_units 의 판정(core/overlap.ts)은 순수 함수로, git 연동은 git 메모리 가짜의 임시 저장소로 본다.
// 명령은 테스트 프로세스 안에서 main 을 부른다(tests/helpers/queue-world.ts). 자식 프로세스를 띄우지 않는다.
// 예시 경로는 가상의 모노레포(`modules/api/`, `modules/common/`)다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { groupMap, isDoc, judge as judgeRaw, parseSharedGroup, unitOf, verdictText } from "../core/overlap.ts"
import type { JudgeOptions } from "../core/overlap.ts"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { main } from "./overlap_units.ts"
import { main as orch } from "../../bin/orch.ts"
import { callIn } from "../../tests/helpers/queue-world.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"

const SHARED = "^(modules/common/|build\\.gradle$|\\.github/)"
const DOCS = ["docs/*", "*.md"]

function judge(pr: string[], base: string[], opts: JudgeOptions = {}) {
  return judgeRaw(pr, base, { sharedPaths: SHARED, docsGlobs: DOCS, ...opts })
}

function text(pr: string[], base: string[], opts: JudgeOptions = {}): string {
  return verdictText(judge(pr, base, opts))
}

describe("unitOf", () => {
  test("모듈 폴더가 단위다", async () => {
    assert.equal(unitOf("modules/api/src/Main.java", "modules/"), "api")
    assert.equal(unitOf("modules/api/build.gradle", "modules/"), "api")
  })

  test("그 밖의 파일은 경로 자체가 단위다", async () => {
    assert.equal(unitOf("README.txt", "modules/"), "README.txt")
    assert.equal(unitOf("scripts/run.sh", "modules/"), "scripts/run.sh")
    assert.equal(unitOf("modules/loose.txt", "modules/"), "modules/loose.txt")
  })

  test("접두는 폴더 경계다", async () => {
    assert.equal(unitOf("modules-old/api/x", "modules"), "modules-old/api/x")
    assert.equal(unitOf("modules/api/x", "modules"), "api")
  })

  test("접두를 바꿀 수 있다", async () => {
    assert.equal(unitOf("apps/web/src/a.ts", "apps/"), "web")
  })

  test("접두를 비우면 맨 위 폴더로 묶지 않고 경로 자체가 단위다", async () => {
    assert.equal(unitOf("docs/a.txt", ""), "docs/a.txt")
  })
})

describe("isDoc", () => {
  test("glob 은 경로 전체에 맞아야 하고, 점은 글자 그대로다", async () => {
    // 하나라도 넓게 맞으면 코드를 바꾼 PR 이 문서 PR 로 보여 겹쳐도 바로 머지된다
    for (const [glob, doc, code] of [
      ["docs/*", "docs/a/b.txt", "src/docs/a.ts"],
      ["*.md", "docs/a.md", "src/a.md.ts"],
      ["*.md", "a.md", "src/readmd"],
    ]) {
      assert.equal(isDoc(doc, [glob]), true, `${glob} ${doc}`)
      assert.equal(isDoc(code, [glob]), false, `${glob} ${code}`)
    }
  })

  test("물음표와 대괄호는 fnmatch 처럼 한 글자에 맞는다", async () => {
    for (const [glob, doc, code] of [
      ["v?.txt", "v1.txt", "v12.txt"],
      ["[ab].txt", "a.txt", "c.txt"],
      ["[!ab].txt", "c.txt", "a.txt"],
      // ^ 는 부정이 아니라 고를 글자다
      ["[^a].txt", "^.txt", "b.txt"],
      ["[\\d].txt", "d.txt", "1.txt"],
      // 닫히지 않은 [ 는 글자 그대로다
      ["a[b.txt", "a[b.txt", "ab.txt"],
    ]) {
      assert.equal(isDoc(doc, [glob]), true, `${glob} ${doc}`)
      assert.equal(isDoc(code, [glob]), false, `${glob} ${code}`)
    }
  })

  // 아래 기대값은 Python fnmatch.fnmatchcase 의 답이다
  test("대괄호가 ] 로 시작하면 그 ] 는 묶음에 든 글자다", async () => {
    for (const [glob, doc, code] of [
      ["[]a].txt", "].txt", "b.txt"],
      ["[!]a].txt", "b.txt", "].txt"],
      // 넓게 맞으면 코드가 문서로 보인다
      ["[!]a].txt", "b.txt", "xa].txt"],
      ["[]].txt", "].txt", "a.txt"],
      ["[!]].txt", "a.txt", "].txt"],
      ["[]-a].txt", "_.txt", "-.txt"],
    ]) {
      assert.equal(isDoc(doc, [glob]), true, `${glob} ${doc}`)
      assert.equal(isDoc(code, [glob]), false, `${glob} ${code}`)
    }
  })

  test("거꾸로 된 범위는 오류가 아니라 그 범위만 빈 묶음이다", async () => {
    for (const name of ["z.txt", "a.txt", "-.txt", ".txt"]) assert.equal(isDoc(name, ["[z-a].txt"]), false, name)
    for (const name of ["z.txt", "b.txt"]) assert.equal(isDoc(name, ["[!z-a].txt"]), true, name)
    for (const [glob, doc, code] of [
      ["[z-ab].txt", "b.txt", "z.txt"],
      ["[bz-a].txt", "b.txt", "a.txt"],
      ["[!z-ab].txt", "z.txt", "b.txt"],
    ]) {
      assert.equal(isDoc(doc, [glob]), true, `${glob} ${doc}`)
      assert.equal(isDoc(code, [glob]), false, `${glob} ${code}`)
    }
  })

  test("맨 앞과 맨 끝, 범위 바로 뒤의 하이픈은 글자다", async () => {
    for (const [glob, doc, code] of [
      ["[a-].txt", "-.txt", "b.txt"],
      ["[-a].txt", "-.txt", "b.txt"],
      ["[!-a].txt", "b.txt", "-.txt"],
      ["[a-c-e].txt", "-.txt", "d.txt"],
      // 범위의 시작이 하이픈이다
      ["[--0].txt", "..txt", "1.txt"],
    ]) {
      assert.equal(isDoc(doc, [glob]), true, `${glob} ${doc}`)
      assert.equal(isDoc(code, [glob]), false, `${glob} ${code}`)
    }
  })

  test("대괄호 안의 [ 와 ^ 와 역슬래시는 글자다", async () => {
    for (const [glob, doc, code] of [
      ["[[].txt", "[.txt", "a.txt"],
      ["[a[].txt", "[.txt", "b.txt"],
      ["[a^].txt", "^.txt", "b.txt"],
      ["[!^].txt", "a.txt", "^.txt"],
      ["[\\].txt", "\\.txt", "a.txt"],
      ["[]\\].txt", "\\.txt", "a.txt"],
      // 역슬래시부터 a 까지의 범위다
      ["[\\-a].txt", "_.txt", "-.txt"],
    ]) {
      assert.equal(isDoc(doc, [glob]), true, `${glob} ${doc}`)
      assert.equal(isDoc(code, [glob]), false, `${glob} ${code}`)
    }
  })

  test("서로게이트 쌍으로 적는 글자도 한 글자다", async () => {
    for (const [glob, doc, code] of [
      ["?.txt", "😀.txt", "😀😀.txt"],
      ["[😀a].txt", "😀.txt", "😁.txt"],
      ["[!a].txt", "😀.txt", "a.txt"],
      ["[😀-😂].txt", "😁.txt", "😃.txt"],
      // 코드 유닛으로 비교하면 거꾸로 된 범위로 보인다
      ["[～-😀].txt", "😀.txt", "a.txt"],
    ]) {
      assert.equal(isDoc(doc, [glob]), true, `${glob} ${doc}`)
      assert.equal(isDoc(code, [glob]), false, `${glob} ${code}`)
    }
  })

  test("줄바꿈이 든 경로도 별표에 맞는다", async () => {
    assert.equal(isDoc("docs/a\nb.txt", ["docs/*"]), true)
  })
})

describe("judge", () => {
  test("같은 모듈이면 갱신 필요다", async () => {
    const v = judge(["modules/api/A.java"], ["modules/api/B.java", "modules/web/C.java"])
    assert.equal(v.update, true)
    assert.equal(verdictText(v), "갱신 필요(단위 겹침: api)")
  })

  test("다른 모듈이면 바로 머지다", async () => {
    const v = judge(["modules/api/A.java"], ["modules/web/C.java"])
    assert.equal(v.update, false)
    assert.equal(verdictText(v), "바로 머지")
  })

  test("PR 쪽에만 있는 공용 경로도 갱신 필요다", async () => {
    assert.equal(text(["modules/common/Util.java"], ["modules/web/C.java"]), "갱신 필요(공용 경로: modules/common/Util.java)")
  })

  test("base 쪽에만 있는 공용 경로도 갱신 필요다", async () => {
    assert.equal(text(["modules/api/A.java"], ["build.gradle"]), "갱신 필요(공용 경로: build.gradle)")
  })

  test("문서만 바꾼 PR 은 base 가 공용 경로를 바꿨어도 바로 머지다", async () => {
    assert.equal(judge(["docs/guide.txt", "README.md"], ["modules/common/Util.java"]).update, false)
  })

  test("base 쪽 문서는 세지 않는다", async () => {
    assert.equal(judge(["modules/api/A.java"], ["docs/api.md", "modules/web/C.java"]).update, false)
    assert.equal(judge(["docs/x.txt", "modules/api/A.java"], ["docs/x.txt", "modules/web/C.java"]).update, false)
  })

  test("공용 경로처럼 보이는 문서는 공용 경로가 아니다", async () => {
    assert.equal(judge(["modules/api/A.java"], [".github/README.md"], { docsGlobs: ["*.md"] }).update, false)
  })

  test("base 에 새 코드가 없으면 바로 머지다", async () => {
    assert.equal(judge(["modules/common/Util.java"], []).update, false)
    assert.equal(judge(["modules/common/Util.java"], ["docs/a.md"]).update, false)
  })

  test("같은 일반 파일은 겹침이고 다른 파일은 아니다", async () => {
    assert.equal(judge(["scripts/run.sh"], ["scripts/run.sh"]).update, true)
    assert.equal(judge(["scripts/run.sh"], ["scripts/other.sh"]).update, false)
  })

  test("공용 경로가 없으면 단위만 센다", async () => {
    assert.equal(judgeRaw(["modules/common/Util.java"], ["modules/web/C.java"], { sharedPaths: "" }).update, false)
  })

  test("Python 의 이름 붙은 묶음을 쓴 공용 경로도 맞는다", async () => {
    assert.equal(text(["modules/core/a.ts"], ["modules/web/b.ts"], { sharedPaths: "(?P<m>modules/core)/" }), "갱신 필요(공용 경로: modules/core/a.ts)")
    assert.equal(judge(["modules/api/a.ts"], ["modules/web/b.ts"], { sharedPaths: "(?P<m>modules/core)/" }).update, false)
  })

  test("묶은 단위는 한 단위로 센다", async () => {
    const groups = [["web", "bff"]]
    assert.equal(text(["modules/web/A.ts"], ["modules/bff/B.java"], { groups }), "갱신 필요(단위 겹침: web+bff)")
    assert.equal(judge(["modules/bff/B.java"], ["modules/web/A.ts"], { groups }).update, true)
    assert.equal(judge(["modules/web/A.ts"], ["modules/bff/B.java"]).update, false)
  })

  test("묶음은 다른 단위를 끌어들이지 않는다", async () => {
    assert.equal(judge(["modules/web/A.ts"], ["modules/api/B.java"], { groups: [["web", "bff"]] }).update, false)
  })

  test("묶음 멤버는 일반 파일 단위여도 된다", async () => {
    assert.equal(judge(["scripts/a.sh"], ["scripts/b.sh"], { groups: [["scripts/a.sh", "scripts/b.sh"]] }).update, true)
  })

  test("한 단위가 두 묶음에 들면 오류다. 같은 묶음을 두 번 적은 것은 모호하지 않다", async () => {
    assert.throws(
      () =>
        groupMap([
          ["a", "b"],
          ["b", "c"],
        ]),
      /단위 b 가 묶음 둘에 들어 있다/,
    )
    assert.deepEqual(
      Object.fromEntries(
        groupMap([
          ["a", "b"],
          ["a", "b"],
        ]),
      ),
      { a: "a+b", b: "a+b" },
    )
  })

  test("묶음 값에 남은 빈 조각은 두 묶음에 함께 든 단위로 세지 않는다", async () => {
    // 앞지르기 판정은 옵션 값을 쉼표로 나누기만 한 묶음을 넘긴다
    const groups = ["web,bff,", "db,,job"].map((group) => group.split(","))
    assert.equal(text(["modules/web/A.ts"], ["modules/bff/B.java"], { groups }), "갱신 필요(단위 겹침: web+bff)")
  })

  test("공용 묶음은 PR 과 base 가 둘 다 그 묶음을 바꿨을 때만 갱신 필요다", async () => {
    const sharedGroups = [parseSharedGroup("migration=^db/migration/"), parseSharedGroup("e2e=^test/e2e/")]
    // 한쪽만 바꿨으면 바로 머지다
    assert.equal(judge(["db/migration/V2__a.sql"], ["modules/web/C.java"], { sharedGroups }).update, false)
    assert.equal(judge(["modules/api/A.java"], ["test/e2e/fake.ts"], { sharedGroups }).update, false)
    // 서로 다른 묶음을 한쪽씩 바꾼 것도 겹침이 아니다
    assert.equal(judge(["db/migration/V2__a.sql"], ["test/e2e/fake.ts"], { sharedGroups }).update, false)
    assert.equal(text(["db/migration/V2__a.sql"], ["db/migration/V3__b.sql"], { sharedGroups }), "갱신 필요(공용 묶음 migration: PR db/migration/V2__a.sql, base db/migration/V3__b.sql)")
  })

  test("공용 경로는 공용 묶음이 있어도 한쪽만 맞으면 갱신 필요다", async () => {
    const sharedGroups = [parseSharedGroup("migration=^db/migration/")]
    assert.equal(text(["modules/api/A.java"], ["build.gradle"], { sharedGroups }), "갱신 필요(공용 경로: build.gradle)")
  })

  test("공용 묶음 값은 이름=정규식 꼴이다", async () => {
    assert.deepEqual(parseSharedGroup("a-b_1=^x/(y|z)="), { name: "a-b_1", pattern: "^x/(y|z)=" })
    for (const bad of ["=^x/", "a=", "a b=^x/", "^x/", "a=("]) assert.throws(() => parseSharedGroup(bad), bad)
  })

  test("긴 이름 목록은 줄인다", async () => {
    const pr = Array.from({ length: 6 }, (_, i) => `modules/m${i}/a`)
    const base = Array.from({ length: 6 }, (_, i) => `modules/m${i}/b`)
    assert.equal(text(pr, base), "갱신 필요(단위 겹침: m0, m1, m2 외 3)")
  })
})

describe("overlap_units 명령", () => {
  let repo: string
  let memory: MemoryGit

  function git(...args: string[]): void {
    const done = memory.run(["-C", repo, ...args])
    assert.equal(done.code, 0, `git ${args.join(" ")}: ${done.stderr}`)
  }

  async function call(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<[number | null, string, string]> {
    const done = await callIn(() => main(args), env, { git: (argv, opts) => memory.run(argv.slice(1), opts) })
    return [done.code, done.stdout.trim(), done.stderr.trim()]
  }

  function write(name: string, body: string): void {
    const target = join(repo, name)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, body)
  }

  function commit(message: string): void {
    git("add", "-A")
    git("commit", "-q", "-m", message)
  }

  function cli(extra: string[] = [], opts: { base?: string; head?: string } = {}): Promise<[number | null, string, string]> {
    return call(["--repo", repo, "--base", opts.base ?? "main", "--head", opts.head ?? "feature", "--shared-paths", SHARED, "--docs-glob", "docs/*,*.md", ...extra])
  }

  function diverge(prFile: string, baseFile: string | null): void {
    git("checkout", "-q", "-b", "feature")
    write(prFile, "pr")
    commit("pr")
    git("checkout", "-q", "main")
    if (baseFile) {
      write(baseFile, "base")
      commit("base")
    }
  }

  function deleteOnBranch(name: string): void {
    git("checkout", "-q", "-b", "feature")
    unlinkSync(join(repo, name))
    commit("pr deletes")
    git("checkout", "-q", "main")
  }

  // PR 을 갱신(base 를 merge)한 뒤 base 가 또 움직인 상태. 첫 base 변경은 PR 과 겹쳤다.
  function updatePrThenMoveBase(secondBaseFile: string): void {
    diverge("modules/api/B.java", "modules/api/C.java")
    git("checkout", "-q", "feature")
    git("merge", "-q", "main")
    git("checkout", "-q", "main")
    write(secondBaseFile, "second")
    commit("base again")
  }

  beforeEach(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), "overlap-units-")))
    memory = new MemoryGit()
    git("init", "-q", "-b", "main")
    write("modules/api/A.java", "a")
    write("modules/web/W.java", "w")
    commit("init")
  })
  afterEach(() => rmSync(repo, { recursive: true, force: true }))

  test("진입점은 orch queue overlap 을 overlap_units.ts 에 같은 인자로 넘긴다", async () => {
    const r = await throughEntry((start) => orch(["queue", "overlap", "--repo", repo, "--base", "main", "--head", "feature"], start), repo)
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(
      r.started.map((s) => [s.script, s.args]),
      [["queue/overlap_units.ts", ["--repo", repo, "--base", "main", "--head", "feature"]]],
    )
  })

  test("모듈이 겹치면 1 과 갱신 필요다", async () => {
    diverge("modules/api/B.java", "modules/api/C.java")
    assert.deepEqual(await cli(), [1, "갱신 필요(단위 겹침: api)", ""])
  })

  test("모듈이 겹치지 않으면 0 과 바로 머지다", async () => {
    diverge("modules/api/B.java", "modules/web/C.java")
    assert.deepEqual(await cli(), [0, "바로 머지", ""])
  })

  test("짧은 출력은 MERGE-NOW, UPDATE-NEEDED 다", async () => {
    diverge("modules/api/B.java", "modules/api/C.java")
    const [code, out, err] = await call(["--repo", repo, "--base", "main", "--head", "feature", "--shared-paths", SHARED], { ...process.env, ORCH_OUTPUT: "short" })
    assert.equal(code, 1, err)
    assert.match(out, /^UPDATE-NEEDED \S/)
  })

  test("PR 쪽 공용 경로", async () => {
    diverge("modules/common/U.java", "modules/web/C.java")
    const [code, out] = await cli()
    assert.equal(code, 1)
    assert.match(out, /공용 경로: modules\/common\/U\.java/)
  })

  test("base 쪽 공용 경로", async () => {
    diverge("modules/api/B.java", "build.gradle")
    const [code, out] = await cli()
    assert.equal(code, 1)
    assert.match(out, /공용 경로: build\.gradle/)
  })

  test("--shared-group 은 양쪽이 같은 묶음을 바꿨을 때만 1 이고, 틀린 값은 2 다", async () => {
    diverge("db/migration/V2.sql", "modules/web/C.java")
    assert.deepEqual(await cli(["--shared-group", "migration=^db/migration/"]), [0, "바로 머지", ""])
    git("checkout", "-q", "main")
    write("db/migration/V3.sql", "base")
    commit("base migration")
    assert.deepEqual(await cli(["--shared-group", "migration=^db/migration/"]), [1, "갱신 필요(공용 묶음 migration: PR db/migration/V2.sql, base db/migration/V3.sql)", ""])
    const [code, , err] = await cli(["--shared-group", "migration"])
    assert.equal(code, 2)
    assert.match(err, /^오류: 공용 묶음은 이름=정규식 꼴/)
  })

  test("Python 의 이름 붙은 묶음으로 쓴 --shared-paths 가 공용 경로로 맞는다", async () => {
    diverge("modules/core/U.java", "modules/web/C.java")
    assert.deepEqual(await cli(["--shared-paths", "(?P<m>modules/core)/"]), [1, "갱신 필요(공용 경로: modules/core/U.java)", ""])
  })

  test("문서만 바꾼 PR", async () => {
    diverge("docs/guide.txt", "modules/api/C.java")
    assert.deepEqual(await cli(), [0, "바로 머지", ""])
  })

  test("base 를 이미 합친 PR", async () => {
    diverge("modules/api/B.java", "modules/api/C.java")
    git("checkout", "-q", "feature")
    git("merge", "-q", "main")
    assert.deepEqual(await cli(), [0, "바로 머지", ""])
  })

  test("갱신한 뒤 다시 판정하면 그 뒤에 들어온 변경만 본다", async () => {
    // 갱신한 PR 의 새 merge-base 는 이미 품은 base 다. 앞서 겹쳤던 api 변경은 다시 세지 않는다
    updatePrThenMoveBase("docs/guide.txt")
    assert.deepEqual(await cli(), [0, "바로 머지", ""])
    git("checkout", "-q", "main")
    write("modules/web/W.java", "web again")
    commit("base web")
    assert.deepEqual(await cli(), [0, "바로 머지", ""])
  })

  test("갱신한 뒤 새 변경이 겹치면 다시 갱신 필요다", async () => {
    updatePrThenMoveBase("modules/api/D.java")
    assert.deepEqual(await cli(), [1, "갱신 필요(단위 겹침: api)", ""])
  })

  test("base 에 새 커밋이 없다", async () => {
    diverge("modules/api/B.java", null)
    assert.deepEqual(await cli(), [0, "바로 머지", ""])
  })

  test("이름을 바꾼 파일은 옛 모듈도 센다", async () => {
    git("checkout", "-q", "-b", "feature")
    // git mv 와 같다. 옛 경로를 지우고 새 경로에 같은 내용을 둔다
    unlinkSync(join(repo, "modules/api/A.java"))
    write("modules/web/A.java", "a")
    commit("rename")
    git("checkout", "-q", "main")
    write("modules/api/A.java", "changed")
    commit("base")
    const [code, out] = await cli()
    assert.equal(code, 1)
    assert.match(out, /api/)
  })

  test("base 가 이름을 바꾼 파일도 옛 모듈을 센다", async () => {
    git("checkout", "-q", "-b", "feature")
    write("modules/api/B.java", "pr")
    commit("pr")
    git("checkout", "-q", "main")
    unlinkSync(join(repo, "modules/api/A.java"))
    write("modules/db/A.java", "a")
    commit("rename")
    assert.deepEqual(await cli(), [1, "갱신 필요(단위 겹침: api)", ""])
  })

  test("--unit-prefix 로 준 폴더 아래의 첫 폴더가 단위다", async () => {
    diverge("apps/web/A.ts", "apps/web/B.ts")
    assert.deepEqual(await cli(["--unit-prefix", "apps/"]), [1, "갱신 필요(단위 겹침: web)", ""])
    assert.deepEqual(await cli(), [0, "바로 머지", ""])
  })

  test("--docs-glob 에 맞는 파일은 양쪽이 함께 바꿔도 겹침이 아니다", async () => {
    diverge("docs/guide.txt", "docs/guide.txt")
    assert.deepEqual(await cli(), [0, "바로 머지", ""])
    assert.deepEqual(await call(["--repo", repo, "--base", "main", "--head", "feature"]), [1, "갱신 필요(단위 겹침: docs/guide.txt)", ""])
  })

  test("--base 나 --head 를 빠뜨리면 바로 머지로 끝내지 않고 사용법 오류로 끝난다", async () => {
    for (const given of [
      ["--base", "main"],
      ["--head", "main"],
    ]) {
      const [code, out, err] = await call(["--repo", repo, ...given])
      assert.deepEqual([code, out], [2, ""], given.join(" "))
      assert.match(err, /--base 와 --head 가 필요하다/)
    }
  })

  test("--unit-group 옵션", async () => {
    diverge("modules/api/B.java", "modules/web/C.java")
    assert.deepEqual(await cli(["--unit-group", "api,web"]), [1, "갱신 필요(단위 겹침: api+web)", ""])
    assert.deepEqual(await cli(["--unit-group", "api,db", "--unit-group", "web,x"]), [0, "바로 머지", ""])
  })

  test("서로 겹치는 단위 묶음은 판정하지 못한다", async () => {
    diverge("modules/api/B.java", "modules/web/C.java")
    const [code, , err] = await cli(["--unit-group", "api,web", "--unit-group", "web,db"])
    assert.equal(code, 2)
    assert.ok(err.startsWith("오류:"), err)
  })

  test("없는 ref 는 판정하지 못한다", async () => {
    diverge("modules/api/B.java", "modules/web/C.java")
    const [code, out, err] = await cli([], { head: "nothing" })
    assert.equal(code, 2)
    assert.equal(out, "")
    assert.ok(err.startsWith("오류:"), err)
  })

  test("PR 이 지운 파일은 그 단위로 센다", async () => {
    deleteOnBranch("modules/api/A.java")
    write("modules/api/C.java", "base")
    commit("base")
    assert.deepEqual(await cli(), [1, "갱신 필요(단위 겹침: api)", ""])
  })

  test("다른 단위에서 지운 파일은 겹치지 않는다", async () => {
    deleteOnBranch("modules/web/W.java")
    write("modules/api/C.java", "base")
    commit("base")
    assert.deepEqual(await cli(), [0, "바로 머지", ""])
  })

  test("base 쪽에서 지운 파일도 그 단위로 센다", async () => {
    git("checkout", "-q", "-b", "feature")
    write("modules/api/B.java", "pr")
    commit("pr")
    git("checkout", "-q", "main")
    unlinkSync(join(repo, "modules/api/A.java"))
    commit("base deletes")
    assert.deepEqual(await cli(), [1, "갱신 필요(단위 겹침: api)", ""])
  })

  test("PR 이 지운 공용 경로는 공용 경로 겹침이다", async () => {
    write("build.gradle", "g")
    commit("gradle")
    deleteOnBranch("build.gradle")
    write("modules/web/C.java", "base")
    commit("base")
    const [code, out] = await cli()
    assert.equal(code, 1)
    assert.match(out, /공용 경로: build\.gradle/)
  })

  test("- 로 시작하는 --shared-paths 는 = 로 붙여 값으로 준다. 띄워 넘기면 판정하지 못한다", async () => {
    diverge("modules/api/B.java", "yarn-lock")
    const [code, out] = await cli(["--shared-paths=-lock$"])
    assert.equal(code, 1)
    assert.match(out, /공용 경로: yarn-lock/)
    const [spaced, , err] = await cli(["--shared-paths", "-lock$"])
    assert.equal(spaced, 2, err)
  })

  test("잘못된 --shared-paths 는 판정하지 못한다", async () => {
    diverge("modules/api/B.java", "modules/web/C.java")
    const [code, , err] = await cli(["--shared-paths", "("])
    assert.equal(code, 2)
    assert.ok(err.startsWith("오류:"), err)
  })
})
