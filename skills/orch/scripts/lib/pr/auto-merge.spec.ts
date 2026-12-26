// lib/pr/auto-merge.ts 의 자동 머지 판정을 본다. 판정 함수는 입력만 받으므로 가짜 프로세스 없이 함수만 부른다.

import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { autoMergeConfig, beforeCommand, compareVersion, judgeReview, judgeMigrations, maxByModule, migrationOf, migrationsOf, queueOrder, reservedFor, sweepArgs, watchedDirs } from "./auto-merge.ts"
import { ConfigError } from "../config.ts"
import type { Migration, QueueItem, ReviewConfig, ReviewNote } from "./auto-merge.ts"
import type { Config } from "../config.ts"

const DIRS = { api: "db/api", web: "db/web" }

function mig(module: string, label: string): Migration {
  return { module, version: label.slice(1).split(/[._]/).map(Number), label, path: `db/${module}/${label}__x.sql` }
}

describe("autoMergeConfig", () => {
  test("빈 설정은 꺼진 자동 머지와 기본값이다", () => {
    assert.deepEqual(autoMergeConfig({}), { enabled: false, review: null, ignoredReviewKeys: [], dirs: {}, watch: {}, before: null, blockedAfterSec: 3600, outOfOrder: false })
  })

  test("값을 읽고 dirs 끝의 / 를 뗀다", () => {
    const got = autoMergeConfig({
      queue: { auto_merge: true, auto_review: { review_checks: ["claude-review", "claude-review"] } },
      migrations: { dirs: { api: "db/api/" }, watch: { api: ["src/main/java/db/migration/"] }, before: { "*": "backup {module}" }, blocked_after_sec: 60 },
    })
    assert.equal(got.enabled, true)
    assert.deepEqual(got.dirs, { api: "db/api" })
    assert.deepEqual(got.watch, { api: ["src/main/java/db/migration"] })
    assert.deepEqual(got.before, { "*": "backup {module}" })
    assert.equal(got.blockedAfterSec, 60)
    assert.deepEqual(got.review, { checks: ["claude-review"], maxRounds: 5 })
  })

  test("migrations.out_of_order 를 읽는다", () => {
    assert.equal(autoMergeConfig({ migrations: { out_of_order: true } }).outOfOrder, true)
    assert.equal(autoMergeConfig({ migrations: { out_of_order: false } }).outOfOrder, false)
  })

  const bad: [string, Config][] = [
    ["migrations.out_of_order 가 문자열", { migrations: { out_of_order: "true" } }],
    ["queue.auto_merge 가 문자열", { queue: { auto_merge: "yes" } }],
    ["queue.auto_review 가 문자열", { queue: { auto_review: "claude-review" } }],
    ["queue.auto_review 에 모르는 키", { queue: { auto_review: { review_checks: ["x"], hold: "x" } } }],
    ["queue.auto_review.review_checks 가 문자열", { queue: { auto_review: { review_checks: "claude-review" } } }],
    ["queue.auto_review.review_checks 가 빈 목록", { queue: { auto_review: { review_checks: [] } } }],
    ["queue.auto_review.review_checks 에 빈 문자열", { queue: { auto_review: { review_checks: ["x", " "] } } }],
    ["queue.auto_review.review_workflows 의 체크가 review_checks 에 없다", { queue: { auto_review: { review_checks: ["x"], review_workflows: { y: "review.yml" } } } }],
    ["queue.auto_review.review_workflows 의 값이 경로", { queue: { auto_review: { review_checks: ["x"], review_workflows: { x: ".github/workflows/review.yml" } } } }],
    ["queue.auto_review.review_workflows 가 빈 객체", { queue: { auto_review: { review_checks: ["x"], review_workflows: {} } } }],
    ["queue.auto_review.skip_authors 가 문자열", { queue: { auto_review: { review_checks: ["x"], skip_authors: "app/bot" } } }],
    ["queue.auto_review.skip_authors 가 빈 목록", { queue: { auto_review: { review_checks: ["x"], skip_authors: [] } } }],
    ["queue.auto_review.skip_authors 에 계정 이름이 아닌 값", { queue: { auto_review: { review_checks: ["x"], skip_authors: ["app/"] } } }],
    ["queue.auto_review.skip_authors 만 있고 review_checks 가 없다", { queue: { auto_review: { skip_authors: ["app/bot"] } } }],
    ["migrations.blocked_after_sec 가 0", { migrations: { blocked_after_sec: 0 } }],
    ["migrations.dirs 의 값이 빈 문자열", { migrations: { dirs: { api: "" } } }],
    ["migrations.watch 의 값이 문자열", { migrations: { watch: { api: "src/main/java/db/migration" } } }],
    ["migrations.watch 의 경로가 빈 문자열", { migrations: { watch: { api: [""] } } }],
    ["migrations.before 의 값이 숫자", { migrations: { before: { api: 1 } } }],
    ["migrations 절의 모르는 키", { migrations: { dir: {} } }],
  ]
  for (const [name, config] of bad) {
    test(`${name} 은 ConfigError 다`, () => {
      assert.throws(() => autoMergeConfig(config), ConfigError)
    })
  }

  test("review_workflows 는 리뷰 체크 이름에서 워크플로 파일 이름으로 읽는다", () => {
    const got = autoMergeConfig({ queue: { auto_review: { review_checks: ["claude-review"], review_workflows: { "claude-review": "claude-review.yml" } } } })
    assert.deepEqual(got.review, { checks: ["claude-review"], workflows: { "claude-review": "claude-review.yml" }, maxRounds: 5 })
  })

  test("skip_authors 는 app/이름, 이름[bot], 이름을 대소문자와 관계없이 같은 봇으로 읽는다", () => {
    const got = autoMergeConfig({ queue: { auto_review: { review_checks: ["claude-review"], skip_authors: ["app/Release-Bot", "release-bot[bot]", "release-bot", "other[bot]"] } } })
    assert.deepEqual(got.review, { checks: ["claude-review"], skipAuthors: ["release-bot", "other"], maxRounds: 5 })
  })

  // 사용자 결정 2026-11-24: 리뷰 댓글 문구로 판정하지 않는다. 옛 키는 설정 오류로 막지 않고 읽지 않는다
  test("옛 문구 판정 키는 읽지 않고 ignoredReviewKeys 에 둔다. 남는 리뷰 설정이 없으면 review 는 null 이다", () => {
    const old = autoMergeConfig({ queue: { auto_review: { pass: "ok", block: "no", require: ["nope"], feature_head: false, fixed_after_block: true, fallback: { check: "x" } } } })
    assert.equal(old.review, null)
    assert.deepEqual(old.ignoredReviewKeys, ["block", "fallback", "feature_head", "fixed_after_block", "pass", "require"])
    const mixed = autoMergeConfig({ queue: { auto_review: { pass: "ok", review_checks: ["claude-review"] } } })
    assert.deepEqual(mixed.review, { checks: ["claude-review"], maxRounds: 5 })
    assert.deepEqual(mixed.ignoredReviewKeys, ["pass"])
  })
})

describe("migrationOf", () => {
  test("모듈 폴더 아래 버전 마이그레이션을 읽는다", () => {
    assert.deepEqual(migrationOf("db/api/V12__add.sql", { api: "db/api/" }), {
      module: "api",
      version: [12],
      label: "V12",
      path: "db/api/V12__add.sql",
    })
  })

  test("점과 밑줄로 나눈 버전을 숫자 목록으로 읽는다", () => {
    assert.deepEqual(migrationOf("db/api/V1_2__a.sql", DIRS)?.version, [1, 2])
    assert.deepEqual(migrationOf("db/api/V1.10__a.sql", DIRS)?.label, "V1.10")
  })

  test("반복 마이그레이션, dirs 밖, 폴더 이름만 같은 경로는 null 이다", () => {
    assert.equal(migrationOf("db/api/R__view.sql", { api: "db/api/" }), null)
    assert.equal(migrationOf("db/web/V1__x.sql", { api: "db/api/" }), null)
    assert.equal(migrationOf("db/apix/V1__x.sql", { api: "db/api" }), null)
    assert.equal(migrationOf("db/api/U1__undo.sql", { api: "db/api" }), null)
  })

  test("같은 모듈의 감시 폴더 여러 곳을 하나의 번호 공간으로 읽는다", () => {
    assert.deepEqual(migrationOf("src/main/java/db/migration/V13__add.java", { api: ["db/api", "src/main/java/db/migration"] }), {
      module: "api",
      version: [13],
      label: "V13",
      path: "src/main/java/db/migration/V13__add.java",
    })
  })

  test("모듈 폴더가 겹치면 설정에 적은 순서와 관계없이 안쪽 폴더의 모듈로 센다", () => {
    for (const dirs of [
      { all: "db", api: "db/api" },
      { api: "db/api", all: "db" },
    ]) {
      assert.equal(migrationOf("db/api/V1__a.sql", dirs)?.module, "api")
      assert.equal(migrationOf("db/V1__a.sql", dirs)?.module, "all")
    }
  })
})

describe("watchedDirs", () => {
  test("예약 폴더 없이 감시 폴더만 정한 모듈의 번호도 놓치지 않는다", () => {
    const dirs = watchedDirs({ web: "db/web" }, { api: ["java/api"] })
    assert.equal(migrationOf("java/api/V3__Add.java", dirs)?.module, "api")
    assert.equal(migrationOf("db/web/V3__add.sql", dirs)?.module, "web")
  })
})

describe("compareVersion", () => {
  test("자리마다 숫자로 비교하고 짧은 쪽 뒤는 0 이다", () => {
    assert.ok(compareVersion([1, 2], [1, 10]) < 0, "[1,2] 는 [1,10] 보다 낮아야 한다")
    assert.equal(compareVersion([2], [2, 0]), 0)
    assert.ok(compareVersion([3], [2, 9]) > 0, "[3] 은 [2,9] 보다 높아야 한다")
  })

  test("자릿수가 많은 번호도 1 차이를 구분하고, 앞의 0 은 세지 않는다", () => {
    const version = (label: string) => migrationsOf([`db/api/${label}__x.sql`], DIRS)[0].version
    const ascending = ["V3", "V9007199254740991", "V9007199254740992", "V9007199254740993", "V20261201234859123", "V20261201234859124", "V20261201234859124_1", "V100000000000000000000"]
    for (const [i, label] of ascending.entries()) {
      for (const [j, other] of ascending.entries()) assert.equal(Math.sign(compareVersion(version(label), version(other))), Math.sign(i - j), `${label} ${other}`)
    }
    assert.equal(compareVersion(version("V20261201234859123"), version("V0020261201234859123.0")), 0)
  })
})

describe("maxByModule", () => {
  test("모듈마다 가장 높은 버전을 고르고 마이그레이션이 아닌 파일은 뺀다", () => {
    const got = maxByModule(migrationsOf(["db/api/V2__a.sql", "db/api/V10__b.sql", "db/api/R__v.sql", "db/web/V1__c.sql", "README.md"], DIRS))
    assert.deepEqual(
      [...got].map(([module, m]) => [module, m.label]),
      [
        ["api", "V10"],
        ["web", "V1"],
      ],
    )
  })

  // git ls-tree 는 이름순이라 V10 이 V2 보다 먼저 온다
  test("이름순 목록에서 V10 뒤에 온 V2 를 최고로 보지 않는다", () => {
    assert.equal(maxByModule([mig("api", "V10"), mig("api", "V2")]).get("api")?.label, "V10")
  })

  test("빈 목록은 빈 맵이다", () => {
    assert.equal(maxByModule([]).size, 0)
  })
})

describe("judgeMigrations", () => {
  const base = [mig("api", "V2"), mig("api", "V12")]

  test("base 최고 이하의 번호는 clash 다", () => {
    assert.deepEqual(judgeMigrations(30, [mig("api", "V11")], base, [], [], false), {
      clashes: [{ module: "api", label: "V11", reason: "base 최고 V12 이하" }],
      lower: [],
    })
  })

  test("다른 열린 PR 과 같은 번호는 clash 다", () => {
    const got = judgeMigrations(30, [mig("api", "V13")], base, [{ pr: 31, migrations: [mig("api", "V13")] }], [], false)
    assert.deepEqual(got.clashes, [{ module: "api", label: "V13", reason: "#31 과 같은 번호" }])
  })

  test("같은 모듈에 더 낮은 번호를 더한 다른 열린 PR 은 lower 다", () => {
    const got = judgeMigrations(30, [mig("api", "V14")], base, [{ pr: 32, migrations: [mig("api", "V13")] }], [], false)
    assert.deepEqual(got, { clashes: [], lower: [{ pr: 32, branch: null, module: "api", label: "V13", mine: "V14" }] })
  })

  test("같은 PR 번호와 다른 모듈, base 이하의 번호는 다른 PR 판정에서 뺀다", () => {
    const others = [
      { pr: 30, migrations: [mig("api", "V13")] },
      { pr: 33, migrations: [mig("web", "V13"), mig("api", "V11")] },
    ]
    assert.deepEqual(judgeMigrations(30, [mig("api", "V14")], base, others, [], false), { clashes: [], lower: [] })
  })

  test("같은 모듈을 여러 번 더하면 각각 본다", () => {
    const got = judgeMigrations(30, [mig("api", "V12"), mig("api", "V15")], base, [{ pr: 34, migrations: [mig("api", "V14")] }], [], false)
    assert.deepEqual(got, {
      clashes: [{ module: "api", label: "V12", reason: "base 최고 V12 이하" }],
      lower: [{ pr: 34, branch: null, module: "api", label: "V14", mine: "V15" }],
    })
  })

  test("17자리 번호가 1 만 달라도 같은 번호로 보지 않고 순서를 가린다", () => {
    const long = (label: string) => migrationsOf([`db/api/${label}__x.sql`], DIRS)
    const mine = long("V20261201234859125")
    const others = [{ pr: 31, migrations: long("V20261201234859124") }]
    assert.deepEqual(judgeMigrations(30, mine, long("V20261201234859123"), others, [], false), {
      clashes: [],
      lower: [{ pr: 31, branch: null, module: "api", label: "V20261201234859124", mine: "V20261201234859125" }],
    })
    assert.deepEqual(judgeMigrations(30, mine, long("V20261201234859124"), [], [], true).clashes, [])
    assert.equal(judgeMigrations(30, mine, long("V20261201234859125"), [], [], true).clashes.length, 0, "같은 파일은 겹침이 아니다")
    assert.equal(judgeMigrations(30, mine, [], [{ pr: 31, migrations: mine }], [], false).clashes.length, 1)
  })

  test("base 최고는 다른 모듈의 번호가 아니라 그 모듈의 번호로 정한다", () => {
    const mixed = [mig("web", "V1"), mig("api", "V12")]
    assert.deepEqual(judgeMigrations(30, [mig("api", "V5"), mig("web", "V2")], mixed, [], [], false).clashes, [{ module: "api", label: "V5", reason: "base 최고 V12 이하" }])
  })

  test("base 에 그 모듈의 마이그레이션이 아직 없어도 더 낮은 번호의 열린 PR 을 기다린다", () => {
    const got = judgeMigrations(30, [mig("api", "V2")], [mig("web", "V9")], [{ pr: 31, migrations: [mig("api", "V1")] }], [], false)
    assert.deepEqual(got, { clashes: [], lower: [{ pr: 31, branch: null, module: "api", label: "V1", mine: "V2" }] })
  })

  const base2 = [mig("api", "V2")]

  test("base 최고와 이 PR 사이의 다른 브랜치 예약은 pr 이 null 인 lower 다", () => {
    const got = judgeMigrations(30, [mig("api", "V4")], base2, [], [{ branch: "feat/x", migrations: [mig("api", "V3")] }], false)
    assert.deepEqual(got, { clashes: [], lower: [{ pr: null, branch: "feat/x", module: "api", label: "V3", mine: "V4" }] })
  })

  test("이 PR 과 같은 번호의 예약은 그 브랜치 이름의 clash 다", () => {
    const got = judgeMigrations(30, [mig("api", "V4")], base2, [], [{ branch: "feat/x", migrations: [mig("api", "V4")] }], false)
    assert.deepEqual(got, { clashes: [{ module: "api", label: "V4", reason: "feat/x 의 예약과 같은 번호" }], lower: [] })
  })

  test("base 최고 이하의 예약은 lower 가 아니고, base 이하 clash 가 예약 clash 보다 먼저다", () => {
    const reserved = [{ branch: "feat/x", migrations: [mig("api", "V2"), mig("api", "V1")] }]
    assert.deepEqual(judgeMigrations(30, [mig("api", "V2"), mig("api", "V5")], base2, [], reserved, false), {
      clashes: [{ module: "api", label: "V2", reason: "base 최고 V2 이하" }],
      lower: [],
    })
  })

  describe("out_of_order", () => {
    // base 의 파일은 PR 의 파일과 경로가 다르다
    const at = (m: Migration, path: string): Migration => ({ ...m, path })
    const base = ["V2", "V12"].map((label) => at(mig("api", label), `db/api/${label}__base.sql`))

    // 최고는 V12 이고 V2 와 V12 사이가 비었다
    test("base 최고보다 낮아도 같은 번호가 없으면 clash 가 아니다", () => {
      assert.deepEqual(judgeMigrations(30, [mig("api", "V5"), mig("api", "V1")], base, [], [], true), { clashes: [], lower: [] })
    })

    test("base 최고가 아닌 파일과 같은 번호도 clash 다", () => {
      assert.deepEqual(judgeMigrations(30, [mig("api", "V2")], base, [], [], true), {
        clashes: [{ module: "api", label: "V2", reason: "base 의 V2 과 같은 번호" }],
        lower: [],
      })
    })

    test("V2 와 V2.0, V2_0 은 같은 번호이고 다른 모듈의 번호는 보지 않는다", () => {
      for (const label of ["V2.0", "V2_0", "V02"]) assert.equal(judgeMigrations(30, [mig("api", label)], base, [], [], true).clashes.length, 1, label)
      assert.deepEqual(judgeMigrations(30, [mig("api", "V2.1"), mig("web", "V2")], base, [], [], true).clashes, [])
    })

    test("한 PR 안에서 같은 번호를 두 파일이 쓰면 clash 다. 꺼진 저장소는 그대로 둔다", () => {
      const mine = [mig("api", "V6"), { ...mig("api", "V6.0"), path: "java/V6.0__X.java" }, mig("web", "V6")]
      assert.deepEqual(judgeMigrations(30, mine, base, [], [], true).clashes, [{ module: "api", label: "V6.0", reason: `이 PR 의 다른 파일(${mine[0].path})과 같은 번호` }])
      assert.deepEqual(judgeMigrations(30, mine, [], [], [], false).clashes, [])
    })

    test("다른 열린 PR 이나 예약과 같은 번호는 clash 이고, 더 낮은 번호는 기다리지 않는다", () => {
      const others = [{ pr: 31, migrations: [mig("api", "V20"), mig("api", "V13")] }]
      const reserved = [{ branch: "feat/x", migrations: [mig("api", "V21"), mig("api", "V14")] }]
      assert.deepEqual(judgeMigrations(30, [mig("api", "V20"), mig("api", "V21.0")], base, others, reserved, true), {
        clashes: [
          { module: "api", label: "V20", reason: "#31 과 같은 번호" },
          { module: "api", label: "V21.0", reason: "feat/x 의 예약과 같은 번호" },
        ],
        lower: [],
      })
    })

    const others = [{ pr: 31, migrations: [mig("api", "V2"), mig("api", "V20")] }]
    const reserved = [{ branch: "feat/x", migrations: [mig("api", "V2"), mig("api", "V21")] }]

    test("이미 base 에 있던 번호를 옮기기만 했거나 base 와 같은 경로면 다른 PR, 예약과 비교하지 않는다", () => {
      const moved = at(mig("api", "V2"), "db/api/sub/V2__base.sql")
      assert.deepEqual(judgeMigrations(30, [moved], base, others, reserved, true, [base[0].path]).clashes, [])
      assert.deepEqual(judgeMigrations(30, [base[0]], base, others, reserved, true).clashes, [])
    })

    test("옮기면서 새로 더한 같은 번호와, 옮긴 PR 이 새로 더한 다른 번호는 막는다", () => {
      const moved = at(mig("api", "V2"), "db/api/sub/V2__base.sql")
      const got = judgeMigrations(30, [moved, mig("api", "V2"), mig("api", "V20"), mig("api", "V21")], base, others, reserved, true, [base[0].path])
      assert.deepEqual(
        got.clashes.map((clash) => `${clash.label} ${clash.reason}`),
        [`V2 이 PR 의 다른 파일(${moved.path})과 같은 번호`, "V20 #31 과 같은 번호", "V21 feat/x 의 예약과 같은 번호"],
      )
    })

    test("base 에 스크립트 설정만 있는 번호를 새로 더하면 다른 PR 과 비교한다", () => {
      const conf = at(mig("api", "V20"), "db/api/V20__base.sql.conf")
      assert.equal(judgeMigrations(30, [mig("api", "V20")], [...base, conf], others, [], true).clashes.length, 1)
    })

    test("스크립트 설정은 비교하지 않고, 그 SQL 이 다른 PR 과 같은 번호면 한 번만 막는다", () => {
      const conf = (m: Migration) => at(m, `${m.path}.conf`)
      const sql = mig("api", "V20")
      assert.deepEqual(judgeMigrations(30, [sql, conf(sql), conf(base[0])], base, [{ pr: 31, migrations: [mig("api", "V20"), conf(mig("api", "V20"))] }], [], true).clashes, [
        { module: "api", label: "V20", reason: "#31 과 같은 번호" },
      ])
    })
  })
})

describe("reservedFor", () => {
  const reserved = [
    { branch: "feat-a", migrations: [mig("api", "V3")] },
    { branch: "feat-b", migrations: [mig("api", "V4"), mig("web", "V4")] },
    { branch: "feat-c", migrations: [mig("api", "V5")] },
  ]

  test("대상 PR 자기 브랜치의 예약과, 그 브랜치의 열린 PR 이 같은 (모듈, 번호)를 더한 예약은 뺀다", () => {
    const open = new Map([
      ["feat-b", [mig("api", "V4")]],
      ["feat-c", [mig("api", "V6")]],
    ])
    assert.deepEqual(reservedFor("feat-a", reserved, open), [
      { branch: "feat-b", migrations: [mig("web", "V4")] },
      { branch: "feat-c", migrations: [mig("api", "V5")] },
    ])
  })

  test("예약이 없으면 빈 목록이다", () => {
    assert.deepEqual(reservedFor("feat-a", [], new Map()), [])
  })
})

describe("beforeCommand", () => {
  test("* 규칙의 {module} 을 바꾸고 정렬한 모듈 순서로 잇는다", () => {
    assert.deepEqual(beforeCommand(["web", "api"], { "*": "backup {module}" }), { ok: true, command: "backup api && backup web" })
  })

  test("모듈 규칙이 * 보다 먼저다", () => {
    assert.deepEqual(beforeCommand(["api", "web"], { api: "dump api", "*": "backup {module}" }), { ok: true, command: "dump api && backup web" })
  })

  test("한 PR 이 같은 모듈에 파일을 여럿 더해도 명령은 한 번만 돌린다", () => {
    assert.deepEqual(beforeCommand(["api", "api"], { api: "dump api" }), { ok: true, command: "dump api" })
  })

  test("* 규칙에 {module} 이 여러 번 나오면 모두 모듈 이름으로 바꾼다", () => {
    assert.deepEqual(beforeCommand(["api"], { "*": "dump {module} > {module}.sql" }), { ok: true, command: "dump api > api.sql" })
  })

  test("규칙이 없는 모듈이 있으면 그 모듈을 낸다", () => {
    assert.deepEqual(beforeCommand(["web"], { api: "b" }), { ok: false, module: "web" })
  })

  test("before 가 null 이거나 모듈이 없으면 명령이 없다", () => {
    assert.deepEqual(beforeCommand(["api"], null), { ok: true, command: null })
    assert.deepEqual(beforeCommand([], { "*": "b" }), { ok: true, command: null })
  })
})

describe("queueOrder", () => {
  const item = (pr: number, minute: number, ...migrations: Migration[]): QueueItem => ({
    pr,
    readyAt: `2026-01-01T00:0${minute}:00Z`,
    migrations,
  })

  test("같은 모듈 PR 이 앉은 자리만 번호 순으로 바꾸고 묶는다", () => {
    const got = queueOrder([item(3, 1, mig("api", "V14")), item(5, 2), item(4, 3, mig("api", "V13"))])
    assert.deepEqual(got, { order: [4, 5, 3], chains: [[4, 3]] })
  })

  test("뒤 모듈의 재배치가 앞 모듈의 순서를 깨면 오름차순인 앞부분만 남긴다", () => {
    const got = queueOrder([item(1, 1, mig("api", "V5"), mig("web", "V2")), item(2, 2, mig("api", "V6")), item(3, 3, mig("web", "V1"))])
    assert.deepEqual(got, { order: [3, 2], chains: [] })
  })

  test("모듈 둘에 걸친 PR 은 두 묶음을 합친다", () => {
    const got = queueOrder([item(1, 1, mig("api", "V5")), item(2, 2, mig("api", "V6"), mig("web", "V2")), item(3, 3, mig("web", "V3")), item(4, 4)])
    assert.deepEqual(got, { order: [1, 2, 3, 4], chains: [[1, 2, 3]] })
  })

  test("따로 있던 두 묶음을 뒤 PR 이 함께 잇는 경우에도 먼저 온 PR 을 묶음에서 빠뜨리지 않는다", () => {
    const got = queueOrder([item(1, 1, mig("api", "V5")), item(2, 2, mig("web", "V2")), item(3, 3, mig("api", "V6"), mig("web", "V3"))])
    assert.deepEqual(got, { order: [1, 2, 3], chains: [[1, 2, 3]] })
  })

  test("out_of_order 면 번호로 순서를 바꾸거나 묶거나 빼지 않는다", () => {
    const items = [item(1, 1, mig("api", "V5"), mig("web", "V2")), item(2, 2, mig("api", "V4")), item(3, 3, mig("web", "V1"))]
    assert.deepEqual(queueOrder(items, true), { order: [1, 2, 3], chains: [] })
  })

  test("준비 시각이 같으면 PR 번호 순이고 빈 목록은 빈 순서다", () => {
    assert.deepEqual(queueOrder([item(9, 1), item(7, 1)]), { order: [7, 9], chains: [] })
    assert.deepEqual(queueOrder([]), { order: [], chains: [] })
  })
})

describe("sweepArgs", () => {
  test("--run 다음 값을 큐의 Run 으로 바꾼다", () => {
    assert.deepEqual(sweepArgs(["--run", "old", "--kill-holders"], "run_x"), ["--run", "run_x", "--kill-holders"])
  })

  test("--run 이 없으면 끝에 더한다", () => {
    assert.deepEqual(sweepArgs(["--kill-holders"], "run_x"), ["--kill-holders", "--run", "run_x"])
    assert.deepEqual(sweepArgs([], "run_x"), ["--run", "run_x"])
  })

  test("문자열 목록이 아니면 null 이다", () => {
    assert.equal(sweepArgs(undefined, "run_x"), null)
    assert.equal(sweepArgs("--run x", "run_x"), null)
    assert.equal(sweepArgs([1], "run_x"), null)
  })
})

describe("judgeReview", () => {
  const receipt = (bot: string, commit: string): ReviewNote => ({ body: "", at: "2026-11-24T00:00:00Z", commit, receiptBot: bot })
  const config: ReviewConfig = { checks: ["claude-review"] }

  test("지금 HEAD 의 봇 영수증이 있으면 통과하고 근거를 낸다", () => {
    assert.deepEqual(judgeReview({ receipts: [receipt("codex", "a".repeat(40))], passedChecks: [] }, config), { ok: true, basis: ["봇 영수증 codex(커밋 aaaaaaaa, 2026-11-24T00:00:00Z)"] })
  })

  test("리뷰 체크가 success 면 통과한다. 설정에 없는 체크 이름은 세지 않는다", () => {
    assert.deepEqual(judgeReview({ receipts: [], passedChecks: ["claude-review"] }, config), { ok: true, basis: ["리뷰 체크 claude-review success"] })
    assert.deepEqual(judgeReview({ receipts: [], passedChecks: ["other"] }, config), { ok: false, wait: "리뷰 대기", missing: true })
  })

  test("영수증도 리뷰 체크 성공도 없으면 리뷰 대기이고 missing 이다. 리뷰 댓글 문구는 보지 않는다", () => {
    assert.deepEqual(judgeReview({ receipts: [], passedChecks: [] }, config), { ok: false, wait: "리뷰 대기", missing: true })
  })
})
