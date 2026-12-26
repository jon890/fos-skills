// lib/pr/reservations.ts 의 예약 판정을 본다. 판정 함수는 입력만 받으므로 가짜 프로세스 없이 함수만 부른다.
// 파일 읽기와 쓰기는 git 밖의 임시 폴더를 ORCH_DIR 로 두고 본다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { adrDateName } from "../../core/reservations.ts"
import { ConfigError } from "../config.ts"
import {
  adrDirs,
  adrOf,
  adrSlug,
  addedPaths,
  pullRequestFiles,
  choose,
  localDateDigits,
  migrationName,
  migrationPath,
  nextVersion,
  prune,
  readReservations,
  reservationsFile,
  ReserveRejected,
  slug,
  writeReservations,
} from "./reservations.ts"
import { migrationOf, type Migration } from "./auto-merge.ts"
import type { Reservation } from "./migration-reservations.schema.ts"

const AT = "2026-10-27T00:00:00.000Z"
const NOW = "2026-10-27T01:00:00.000Z"

function mig(module: string, label: string): Migration {
  return { module, version: label.slice(1).split(/[._]/).map(Number), label, path: `db/${module}/${label}__x.sql` }
}

function res(branch: string, label: string, name = "x", module = "api"): Reservation {
  return { module, version: label.slice(1).split(/[._]/).map(Number), label, branch, name, path: `db/${module}/${label}__${name}.sql`, at: AT }
}

// 파일에서 읽은 마이그레이션. 자릿수가 많은 번호는 실제로 읽는 함수로 만든다
function fileMig(label: string): Migration {
  const found = migrationOf(`db/api/${label}__x.sql`, { api: "db/api" })
  assert.ok(found, label)
  return found
}

// base 최고 V12, 다른 브랜치 feat-b 의 열린 PR V13, 다른 브랜치 feat-c 의 예약 V14
function input(extra: Partial<Parameters<typeof choose>[0]> = {}): Parameters<typeof choose>[0] {
  return {
    module: "api",
    name: "add index",
    branch: "feat-a",
    again: false,
    dir: "db/api",
    at: NOW,
    baseMax: mig("api", "V12"),
    open: [{ branch: "feat-b", migrations: [mig("api", "V13")] }],
    reservations: [res("feat-c", "V14")],
    ...extra,
  }
}

describe("slug", () => {
  test("공백은 _ 로, 대문자는 소문자로 바꾼다", () => {
    assert.equal(slug("Add user index"), "add_user_index")
  })

  test("- 는 _ 로 바꾸고 그 밖의 글자는 지운다", () => {
    assert.equal(slug("drop-old (table)!"), "drop_old_table")
  })

  test("한글만 있으면 비어 Error 다", () => {
    assert.throws(() => slug("한글만"), /빈다/)
  })
})

describe("migrationName", () => {
  test("sql 은 slug 다", () => {
    assert.equal(migrationName("Add user index", "sql"), "add_user_index")
  })

  test("java 는 대소문자를 지킨다", () => {
    assert.equal(migrationName("GroupSettingModelBackfill", "java"), "GroupSettingModelBackfill")
    assert.equal(migrationName("_Backfill2", "java"), "_Backfill2")
  })

  test("java 이름이 식별자가 아니면 Error 다", () => {
    for (const name of ["2Backfill", "Group Setting", "drop-old", "Backfill$", "한글", ""]) {
      assert.throws(() => migrationName(name, "java"), /Java 식별자/, name)
    }
  })

  test("경로는 종류에 맞는 확장자를 붙인다", () => {
    assert.equal(migrationPath("db/api", "V3", "add_index", "sql"), "db/api/V3__add_index.sql")
    assert.equal(migrationPath("src/main/java/db/migration", "V3", "Backfill", "java"), "src/main/java/db/migration/V3__Backfill.java")
  })
})

describe("adrSlug", () => {
  test("공백과 _ 는 - 로, 대문자는 소문자로 바꾸고 그 밖의 글자는 지운다", () => {
    assert.equal(adrSlug("Reserve ADR_number (orch)!"), "reserve-adr-number-orch")
    assert.equal(migrationName("Keep  -- one", "adr"), "keep-one")
  })

  test("한글만 있으면 비어 Error 다", () => {
    assert.throws(() => adrSlug("한글만"), /빈다/)
  })

  test("ADR 경로는 label 의 번호 뒤에 설명을 붙인 .md 다", () => {
    assert.equal(migrationPath("docs/adr", "ADR-084", "keep-one", "adr"), "docs/adr/084-keep-one.md")
    assert.equal(migrationPath("docs/adr", "ADR-B30", "keep-one", "adr"), "docs/adr/ADR-B30-keep-one.md")
  })
})

describe("adrOf", () => {
  const dirs = { root: "docs/adr", api: "modules/api/docs/adr" }

  test("폴더 바로 아래의 <숫자>-<설명>.md 만 센다", () => {
    assert.deepEqual(adrOf("docs/adr/017-sample.md", dirs), {
      module: "root",
      version: [17],
      label: "ADR-017",
      path: "docs/adr/017-sample.md",
    })
    assert.equal(adrOf("modules/api/docs/adr/084-x.md", dirs)?.module, "api")
  })

  test("INDEX.md, 하위 폴더, 다른 확장자, 다른 폴더는 세지 않는다", () => {
    for (const path of ["docs/adr/INDEX.md", "docs/adr/img/001-a.md", "docs/adr/001-a.png", "docs/adr/001.md", "other/docs/adr/001-a.md", "docs/adr2/001-a.md"]) {
      assert.equal(adrOf(path, dirs), null, path)
    }
  })
})

describe("adrDirs", () => {
  test("끝의 / 를 떼고 모듈마다 폴더를 낸다. 절이 없으면 빈 객체다", () => {
    assert.deepEqual(adrDirs({ adr: { dirs: { root: "docs/adr/" } } }), { root: "docs/adr" })
    assert.deepEqual(adrDirs({}), {})
  })

  test("객체가 아니거나 폴더가 비었거나 모르는 키가 있으면 ConfigError 다", () => {
    for (const adr of [{ dirs: ["docs/adr"] }, { dirs: { root: "" } }, { dirs: { root: 3 } }, { dirs: {}, width: 4 }]) {
      assert.throws(() => adrDirs({ adr }), ConfigError, JSON.stringify(adr))
    }
  })
})

describe("nextVersion", () => {
  test("그 모듈의 첫 자리 최대값에 1 을 더한다. 다른 모듈은 세지 않는다", () => {
    assert.deepEqual(nextVersion("api", [mig("api", "V12"), mig("api", "V3"), mig("web", "V40")]), { version: [13], label: "V13" })
  })

  test("그 모듈 것이 없으면 V1 이다", () => {
    assert.deepEqual(nextVersion("api", [mig("web", "V40")]), { version: [1], label: "V1" })
  })

  test("V1_2 만 있으면 V2 다", () => {
    assert.deepEqual(nextVersion("api", [mig("api", "V1_2")]), { version: [2], label: "V2" })
  })

  test("14자리 UTC 시각은 1초 뒤로 올리고 초, 분, 시, 날, 달을 넘긴다", () => {
    const cases: [string, string][] = [
      ["V20261201234859", "V20261201234900"],
      ["V20261201125959", "V20261201130000"],
      ["V20261201235959", "V20261202000000"],
      ["V20261231235959", "V20270101000000"],
      ["V20240228235959", "V20240229000000"],
      ["V20240229235959", "V20240301000000"],
      ["V20260228235959", "V20260301000000"],
      ["V19000228235959", "V19000301000000"],
      ["V20000228235959", "V20000229000000"],
      ["V20261201234860", "V20261201234901"],
    ]
    for (const [from, to] of cases) {
      assert.deepEqual(nextVersion("api", [mig("api", "V3"), mig("api", from)]), { version: [Number(to.slice(1))], label: to }, from)
    }
  })

  test("14자리가 아니면 1 을 더한다", () => {
    assert.deepEqual(nextVersion("api", [mig("api", "V9999999999999")]), { version: [10_000_000_000_000], label: "V10000000000000" })
  })

  test("자릿수가 많은 번호도 정확히 1 을 더한다", () => {
    const cases: [string, string][] = [
      ["V20261201234859123", "V20261201234859124"],
      ["V20261201234859124", "V20261201234859125"],
      ["V9007199254740990", "V9007199254740991"],
      ["V9007199254740991", "V9007199254740992"],
      ["V9007199254740992", "V9007199254740993"],
      ["V999999999999999999999999", "V1000000000000000000000000"],
    ]
    for (const [from, to] of cases) assert.equal(nextVersion("api", [fileMig("V3"), fileMig(from)]).label, to, from)
  })
})

describe("choose", () => {
  test("시각형 열린 PR 보다 1초 뒤를 받는다", () => {
    const got = choose(
      input({
        baseMax: mig("api", "V20261201234859"),
        open: [{ branch: "feat-b", migrations: [mig("api", "V20261201235959")] }],
        reservations: [],
      }),
    )
    assert.equal(got.reservation.label, "V20261202000000")
    assert.deepEqual(got.reservation.version, [20261202000000])
  })

  test("17자리 번호에서도 차례로 예약한 브랜치마다 다른 번호를 준다", () => {
    const base = { baseMax: fileMig("V20261201234859123"), open: [] }
    const first = choose(input({ ...base, branch: "feat-a", reservations: [] }))
    const second = choose(input({ ...base, branch: "feat-b", reservations: first.list }))
    const third = choose(input({ ...base, branch: "feat-c", open: [{ branch: "feat-d", migrations: [fileMig("V20261201234859126")] }], reservations: second.list }))
    assert.deepEqual(
      third.list.map((r) => `${r.branch} ${r.path}`),
      ["feat-a db/api/V20261201234859124__add_index.sql", "feat-b db/api/V20261201234859125__add_index.sql", "feat-c db/api/V20261201234859127__add_index.sql"],
    )
    // 바로 앞 번호가 base 에 있어도 내 번호는 유효하다
    const again = choose(input({ ...base, branch: "feat-b", baseMax: fileMig("V20261201234859124"), reservations: second.list }))
    assert.deepEqual([again.reused, again.reservation.label], [true, "V20261201234859125"])
  })

  test("base 최고, 다른 브랜치의 열린 PR, 다른 브랜치의 예약을 모두 넘는다", () => {
    const got = choose(input())
    assert.deepEqual(got.reservation, {
      module: "api",
      version: [15],
      label: "V15",
      branch: "feat-a",
      name: "add_index",
      path: "db/api/V15__add_index.sql",
      at: NOW,
    })
    assert.equal(got.reused, false)
    assert.equal(got.renewed, false)
    assert.deepEqual(got.list, [res("feat-c", "V14"), got.reservation])
  })

  test("같은 브랜치, 모듈, 설명이면 그 예약을 그대로 준다", () => {
    const mine = res("feat-a", "V15", "add_index")
    const reservations = [res("feat-c", "V14"), mine]
    const got = choose(input({ reservations }))
    assert.equal(got.reused, true)
    assert.equal(got.renewed, false)
    assert.deepEqual(got.reservation, mine)
    assert.equal(got.list, reservations)
  })

  test("again 이면 그 예약을 빼고 다시 정한다. 다른 것이 그대로면 같은 번호가 나온다", () => {
    const mine = res("feat-a", "V15", "add_index")
    const got = choose(input({ again: true, reservations: [res("feat-c", "V14"), mine] }))
    assert.equal(got.reused, false)
    assert.equal(got.renewed, false)
    assert.equal(got.reservation.label, "V15")
    assert.equal(got.reservation.at, NOW)
    assert.deepEqual(got.list, [res("feat-c", "V14"), got.reservation])
  })

  test("again 에서 같은 브랜치 PR 이 그 예약으로 만든 파일 하나는 세지 않는다", () => {
    const mine = res("feat-a", "V15", "add_index")
    const open = [...input().open, { branch: "feat-a", migrations: [mig("api", "V15")] }]
    const got = choose(input({ again: true, open, reservations: [res("feat-c", "V14"), mine] }))
    assert.equal(got.reservation.label, "V15")
  })

  test("같은 브랜치 PR 이 예약 없이 만든 파일은 센다", () => {
    const mine = res("feat-a", "V15", "add_index")
    const open = [...input().open, { branch: "feat-a", migrations: [mig("api", "V15"), mig("api", "V16")] }]
    const got = choose(input({ again: true, open, reservations: [res("feat-c", "V14"), mine] }))
    assert.equal(got.reservation.label, "V17")
  })

  test("같은 브랜치의 다른 설명 예약도 세어 다음 번호를 받는다", () => {
    const other = res("feat-a", "V15", "other")
    const got = choose(input({ reservations: [res("feat-c", "V14"), other] }))
    assert.equal(got.reservation.label, "V16")
    assert.deepEqual(got.list, [res("feat-c", "V14"), other, got.reservation])
  })

  test("again 으로 설명만 바꾸면 예약이 하나이고 번호가 유효할 때 번호를 유지한다", () => {
    const mine = res("feat-a", "V15", "add_index")
    const got = choose(input({ again: true, name: "add user", open: [], reservations: [mine] }))
    assert.equal(got.reused, false)
    assert.equal(got.renewed, false)
    assert.equal(got.reservation.label, "V15")
    assert.equal(got.reservation.name, "add_user")
    assert.equal(got.reservation.path, "db/api/V15__add_user.sql")
    assert.equal(got.reservation.at, mine.at)
    assert.deepEqual(got.list, [got.reservation])
  })

  test("again 없이 설명만 바꾸면 새 번호를 받고 옛 예약이 남는다", () => {
    const mine = res("feat-a", "V15", "add_index")
    const got = choose(input({ name: "add user", open: [], reservations: [mine] }))
    assert.equal(got.reservation.label, "V16")
    assert.equal(got.reservation.name, "add_user")
    assert.equal(got.list[0], mine)
  })

  test("again 으로 설명만 바꿔도 번호가 base 이하이면 새 번호를 받는다", () => {
    const mine = res("feat-a", "V12", "add_index")
    const got = choose(input({ again: true, name: "add user", open: [], reservations: [mine] }))
    assert.equal(got.reservation.label, "V13")
    assert.equal(got.reservation.name, "add_user")
    assert.deepEqual(
      got.list.map((r) => r.name),
      ["add_user"],
    )
  })

  test("다시 줄 예약이 base 최고 이하가 됐으면 새로 정하고 renewed 다", () => {
    const mine = res("feat-a", "V13", "add_index")
    const got = choose(input({ baseMax: mig("api", "V13"), open: [], reservations: [mine] }))
    assert.equal(got.reused, false)
    assert.equal(got.renewed, true)
    assert.equal(got.reservation.label, "V14")
    assert.deepEqual(got.list, [got.reservation])
  })

  describe("out_of_order", () => {
    const base = { baseMax: mig("api", "V30"), baseFiles: [mig("api", "V12"), mig("api", "V30")], open: [], outOfOrder: true }

    test("base 최고보다 낮은 예약도 다시 준다", () => {
      const mine = res("feat-a", "V13", "add_index")
      const got = choose(input({ ...base, reservations: [mine] }))
      assert.deepEqual([got.reused, got.reservation.label], [true, "V13"])
      assert.deepEqual([choose(input({ ...base, outOfOrder: false, reservations: [mine] })).renewed], [true])
    })

    test("again 으로 설명만 바꾸면 base 최고보다 낮은 번호를 유지한다", () => {
      const got = choose(input({ ...base, again: true, name: "add user", reservations: [res("feat-a", "V13", "add_index")] }))
      assert.equal(got.reservation.path, "db/api/V13__add_user.sql")
    })

    test("base 최고가 아닌 파일과 같은 번호의 예약은 새로 정하고, 새 번호는 최고의 다음이다", () => {
      const got = choose(input({ ...base, reservations: [res("feat-a", "V12.0", "add_index")] }))
      assert.deepEqual([got.renewed, got.reservation.label], [true, "V31"])
    })

    test("다른 브랜치의 열린 PR 이나 예약과 같은 번호는 새로 정한다", () => {
      const mine = res("feat-a", "V13", "add_index")
      assert.equal(choose(input({ ...base, open: [{ branch: "feat-b", migrations: [mig("api", "V13")] }], reservations: [mine] })).renewed, true)
      assert.equal(choose(input({ ...base, reservations: [res("feat-c", "V13"), mine] })).renewed, true)
    })
  })

  test("다시 줄 예약이 다른 브랜치의 열린 PR 과 같은 번호면 renewed 다", () => {
    const mine = res("feat-a", "V13", "add_index")
    const got = choose(input({ reservations: [mine] }))
    assert.equal(got.renewed, true)
    assert.equal(got.reservation.label, "V14")
  })

  test("다시 줄 예약이 다른 예약과 같은 번호면 renewed 다", () => {
    const mine = res("feat-a", "V14", "add_index")
    const got = choose(input({ reservations: [res("feat-c", "V14"), mine] }))
    assert.equal(got.renewed, true)
    assert.equal(got.reservation.label, "V15")
  })

  test("같은 브랜치의 열린 PR 에 같은 번호가 있는 것은 그 예약의 파일이라 다시 준다", () => {
    const mine = res("feat-a", "V15", "add_index")
    const open = [...input().open, { branch: "feat-a", migrations: [mig("api", "V15")] }]
    const got = choose(input({ open, reservations: [res("feat-c", "V14"), mine] }))
    assert.equal(got.reused, true)
    assert.deepEqual(got.reservation, mine)
  })

  test("java 면 받은 폴더에 대소문자를 지킨 .java 경로를 낸다", () => {
    const got = choose(input({ name: "GroupSettingBackfill", kind: "java", dir: "src/main/java/db/migration" }))
    assert.equal(got.reservation.name, "GroupSettingBackfill")
    assert.equal(got.reservation.path, "src/main/java/db/migration/V15__GroupSettingBackfill.java")
  })

  test("같은 이름의 SQL 예약을 java 로 다시 부르면 경로가 달라 새로 정하고 renewed 다", () => {
    const mine = res("feat-a", "V15", "backfill")
    const got = choose(input({ name: "backfill", kind: "java", dir: "src/main/java/db/migration", reservations: [res("feat-c", "V14"), mine] }))
    assert.equal(got.reused, false)
    assert.equal(got.renewed, true)
    assert.equal(got.reservation.path, "src/main/java/db/migration/V15__backfill.java")
    assert.deepEqual(got.list, [res("feat-c", "V14"), got.reservation])
  })

  test("같은 브랜치가 다른 모듈에 같은 설명으로 예약했어도 그 예약을 주거나 지우지 않는다", () => {
    const web = res("feat-a", "V7", "add_index", "web")
    const got = choose(input({ reservations: [res("feat-c", "V14"), web] }))
    assert.equal(got.reservation.path, "db/api/V15__add_index.sql")
    assert.deepEqual(got.list, [res("feat-c", "V14"), web, got.reservation])
  })

  test("again 은 이 브랜치에 예약이 없으면 거부하지 않고 새 번호를 준다", () => {
    const got = choose(input({ again: true }))
    assert.equal(got.reservation.label, "V15")
    assert.equal(got.renewed, false)
  })

  test("again 은 예약이 여럿이어도 설명이 같은 예약만 다시 정하고, 옛 번호를 함께 줘도 자기 설명과 겹친다고 막지 않는다", () => {
    const mine = res("feat-a", "V15", "add_index")
    const other = res("feat-a", "V16", "other")
    const open = [{ branch: "feat-b", migrations: [mig("api", "V15")] }]
    for (const againLabel of [undefined, "V15"]) {
      const got = choose(input({ again: true, againLabel, open, reservations: [mine, other] }))
      assert.equal(got.reservation.path, "db/api/V17__add_index.sql", String(againLabel))
      assert.deepEqual(got.list, [other, got.reservation], String(againLabel))
    }
  })

  test("같은 브랜치 PR 에 같은 번호의 파일이 둘이면 again 은 그 번호를 다시 주지 않는다", () => {
    const mine = res("feat-a", "V15", "add_index")
    const open = [{ branch: "feat-a", migrations: [mig("api", "V15"), { ...mig("api", "V15"), path: "db/api/V15__second.sql" }] }]
    assert.equal(choose(input({ again: true, open, reservations: [mine] })).reservation.label, "V16")
  })

  test("다른 모듈의 번호는 세지 않는다", () => {
    const got = choose(input({ baseMax: null, open: [{ branch: "feat-b", migrations: [mig("web", "V40")] }], reservations: [res("feat-c", "V9", "x", "web")] }))
    assert.equal(got.reservation.label, "V1")
  })
})

describe("choose 의 ADR", () => {
  function adr(label: string, module = "root"): Migration {
    return { module, version: [Number(label.slice(4))], label, path: `docs/adr/${label.slice(4)}-x.md` }
  }
  function adrRes(branch: string, label: string, name = "x"): Reservation {
    return { module: "root", version: [Number(label.slice(4))], label, branch, name, path: `docs/adr/${label.slice(4)}-${name}.md`, at: AT }
  }
  function adrInput(extra: Partial<Parameters<typeof choose>[0]> = {}): Parameters<typeof choose>[0] {
    return input({
      module: "root",
      name: "Reserve ADR number",
      kind: "adr",
      dir: "docs/adr",
      baseMax: adr("ADR-017"),
      open: [{ branch: "feat-b", migrations: [adr("ADR-018")] }],
      reservations: [adrRes("feat-c", "ADR-019")],
      ...extra,
    })
  }

  test("base 최고, 열린 PR, 남은 예약을 넘는 번호를 자릿수를 맞춰 낸다", () => {
    const got = choose(adrInput())
    assert.deepEqual(got.reservation, {
      module: "root",
      version: [20],
      label: "ADR-020",
      branch: "feat-a",
      name: "reserve-adr-number",
      path: "docs/adr/020-reserve-adr-number.md",
      at: NOW,
    })
  })

  test("센 번호가 없으면 001 이고, 네 자리 번호가 있으면 네 자리로 낸다", () => {
    assert.equal(choose(adrInput({ baseMax: null, open: [], reservations: [] })).reservation.label, "ADR-001")
    assert.equal(choose(adrInput({ baseMax: adr("ADR-0042"), open: [], reservations: [] })).reservation.path, "docs/adr/0043-reserve-adr-number.md")
  })

  test("기준 브랜치 형식으로 쓰고 번호는 모든 형식의 열린 PR 과 예약을 센다", () => {
    const baseMax = adrOf("docs/adr/ADR-Ab029-x.md", { root: "docs/adr" })
    const got = choose(adrInput({ baseMax, open: [{ branch: "feat-b", migrations: [adr("ADR-000031")] }], reservations: [] }))
    assert.deepEqual(baseMax, { module: "root", version: [29], label: "ADR-Ab029", path: "docs/adr/ADR-Ab029-x.md" })
    assert.equal(got.reservation.label, "ADR-Ab032")
    assert.equal(got.reservation.path, "docs/adr/ADR-Ab032-reserve-adr-number.md")
  })

  test("영역 문자가 없는 ADR- 접두사도 파일에 남기고 같은 예약을 다시 준다", () => {
    const baseMax = adrOf("docs/adr/ADR-07-x.md", { root: "docs/adr" })
    const args = adrInput({ baseMax, open: [], reservations: [] })
    const { reservation } = choose(args)
    assert.equal(reservation.label, "ADR-08")
    assert.equal(reservation.path, "docs/adr/ADR-08-reserve-adr-number.md")
    assert.equal(choose({ ...args, reservations: [reservation] }).reused, true)
  })

  test("세 자리를 넘으면 그 길이를 쓴다", () => {
    assert.equal(choose(adrInput({ baseMax: adr("ADR-999"), open: [], reservations: [] })).reservation.label, "ADR-1000")
  })

  test("같은 브랜치, 폴더, 설명이면 그 예약을 다시 준다", () => {
    const mine = adrRes("feat-a", "ADR-020", "reserve-adr-number")
    const got = choose(adrInput({ reservations: [adrRes("feat-c", "ADR-019"), mine] }))
    assert.equal(got.reused, true)
    assert.deepEqual(got.reservation, mine)
  })

  test("다시 줄 예약이 base 최고 이하가 됐으면 renewed 다", () => {
    const mine = adrRes("feat-a", "ADR-017", "reserve-adr-number")
    const got = choose(adrInput({ open: [], reservations: [mine] }))
    assert.equal(got.renewed, true)
    assert.equal(got.reservation.label, "ADR-018")
  })

  test("again 으로 설명만 바꾸면 예약이 하나이고 번호가 유효할 때 ADR 번호를 유지한다", () => {
    const mine = adrRes("feat-a", "ADR-020", "old-title")
    const got = choose(adrInput({ again: true, name: "New title", baseMax: adr("ADR-017"), open: [], reservations: [mine] }))
    assert.equal(got.reused, false)
    assert.equal(got.renewed, false)
    assert.equal(got.reservation.label, "ADR-020")
    assert.equal(got.reservation.name, "new-title")
    assert.equal(got.reservation.path, "docs/adr/020-new-title.md")
    assert.equal(got.reservation.at, mine.at)
    assert.deepEqual(got.list, [got.reservation])
  })

  test("접두사가 있는 ADR 도 설명만 바꾸면 번호와 접두사를 유지한다", () => {
    const baseMax = adrOf("docs/adr/ADR-B29-x.md", { root: "docs/adr" })
    const mine: Reservation = {
      module: "root",
      version: [31],
      label: "ADR-B31",
      branch: "feat-a",
      name: "old",
      path: "docs/adr/ADR-B31-old.md",
      at: AT,
    }
    const got = choose(adrInput({ again: true, name: "new title", baseMax, open: [], reservations: [mine] }))
    assert.equal(got.reservation.label, "ADR-B31")
    assert.equal(got.reservation.path, "docs/adr/ADR-B31-new-title.md")
  })

  test("again 없이 ADR 설명만 바꾸면 새 번호를 받고 옛 예약이 남는다", () => {
    const mine = adrRes("feat-a", "ADR-020", "old-title")
    const got = choose(adrInput({ name: "New title", baseMax: adr("ADR-017"), open: [], reservations: [mine] }))
    assert.equal(got.reservation.label, "ADR-021")
    assert.equal(got.list[0], mine)
  })

  test("again 으로 설명을 바꿀 때 같은 브랜치 예약이 여럿이고 옛 번호가 없으면 새 번호를 잡지 않고 후보와 함께 거부한다", () => {
    const first = adrRes("feat-a", "ADR-020", "old-title")
    const second = adrRes("feat-a", "ADR-021", "other")
    assert.throws(
      () => choose(adrInput({ again: true, name: "New title", baseMax: adr("ADR-017"), open: [], reservations: [first, second] })),
      (e: unknown) => e instanceof ReserveRejected && /--again <옛 번호>/.test(e.message) && /ADR-020 docs\/adr\/020-old-title\.md/.test(e.message) && /ADR-021/.test(e.message),
    )
  })

  test("again 에 옛 번호를 주면 예약이 여럿이어도 그 예약만 번호를 유지한 채 설명을 바꾼다", () => {
    const first = adrRes("feat-a", "ADR-020", "old-title")
    const second = adrRes("feat-a", "ADR-021", "other")
    const got = choose(adrInput({ again: true, againLabel: "020", name: "New title", baseMax: adr("ADR-017"), open: [], reservations: [first, second] }))
    assert.equal(got.reservation.label, "ADR-020")
    assert.equal(got.reservation.path, "docs/adr/020-new-title.md")
    assert.deepEqual(got.list.map((r) => r.name).sort(), ["new-title", "other"])
  })

  test("again 에 준 옛 번호가 이 브랜치 예약에 없거나 새 설명을 다른 예약이 쓰면 거부한다", () => {
    const first = res("feat-a", "V20", "old")
    const second = res("feat-a", "V21", "other")
    const rejects = (extra: Partial<Parameters<typeof choose>[0]>, pattern: RegExp) =>
      assert.throws(
        () => choose(input({ again: true, reservations: [first, second], ...extra })),
        (e: unknown) => e instanceof ReserveRejected && pattern.test(e.message),
      )
    rejects({ againLabel: "V99", name: "new" }, /V99 이 없다\. 후보: V20 db\/api\/V20__old\.sql, V21/)
    rejects({ againLabel: "V20", name: "other" }, /이미 V21 예약이 쓴다/)
    // V 를 빼고 준 번호도 같은 예약이다
    assert.equal(choose(input({ again: true, againLabel: "21", name: "renamed", baseMax: null, open: [], reservations: [first, second] })).reservation.path, "db/api/V21__renamed.sql")
  })

  test("again 으로 설명만 바꿔도 다른 브랜치가 같은 번호를 쓰면 새 번호를 받는다", () => {
    const mine = adrRes("feat-a", "ADR-018", "old-title")
    const got = choose(adrInput({ again: true, name: "New title", reservations: [mine] }))
    assert.equal(got.reservation.label, "ADR-019")
    assert.equal(
      got.list.some((r) => r.name === "old-title"),
      false,
    )
  })

  test("again 으로 설명만 바꿔도 번호가 base 이하이면 새 ADR 번호를 받는다", () => {
    const mine = adrRes("feat-a", "ADR-017", "old-title")
    const got = choose(adrInput({ again: true, name: "New title", open: [], reservations: [mine] }))
    assert.equal(got.reservation.label, "ADR-018")
    assert.equal(got.reservation.name, "new-title")
    assert.deepEqual(
      got.list.map((r) => r.name),
      ["new-title"],
    )
  })

  function dated(digits: string, slugName: string, module = "root"): Migration {
    const label = `ADR-${digits}`
    return { module, version: [Number(digits)], label, path: `docs/adr/${label}-${slugName}.md` }
  }

  function datedRes(branch: string, digits: string, name: string): Reservation {
    const label = `ADR-${digits}`
    return { module: "root", version: [Number(digits)], label, branch, name, path: `docs/adr/${label}-${name}.md`, at: AT }
  }

  test("여덟 자리 ADR-YYYYMMDD 만 날짜 꼴이다", () => {
    assert.deepEqual(adrDateName("docs/adr/ADR-20261208-cache-key.md"), { digits: "20261208", slug: "cache-key" })
    assert.equal(adrDateName("docs/adr/ADR-07-x.md"), null)
    assert.equal(adrDateName("docs/adr/ADR-B30-x.md"), null)
    assert.equal(adrDateName("docs/adr/20261208-cache-key.md"), null)
    assert.equal(adrDateName("docs/adr/017-a.md"), null)
  })

  test("날짜 꼴은 같은 날의 다른 설명도 결정한 날을 유지한다", () => {
    const baseMax = dated("20261208", "cache-key")
    const earlier = datedRes("feat-c", "20261208", "other")
    const got = choose(adrInput({ name: "New decision", decided: "20261208", baseMax, open: [], reservations: [earlier] }))
    assert.equal(got.reservation.label, "ADR-20261208")
    assert.equal(got.reservation.name, "new-decision")
    assert.equal(got.reservation.path, "docs/adr/ADR-20261208-new-decision.md")
    assert.deepEqual(got.reservation.version, [20261208])
    assert.deepEqual(
      got.list.map((r) => [r.label, r.name]),
      [
        ["ADR-20261208", "other"],
        ["ADR-20261208", "new-decision"],
      ],
    )
  })

  test("날짜 꼴에서 같은 날의 같은 설명은 다음 날로 밀지 않고 거부한다", () => {
    const baseMax = dated("20261208", "cache-key")
    assert.throws(
      () => choose(adrInput({ name: "cache key", decided: "20261208", baseMax, open: [], reservations: [] })),
      (error: unknown) => error instanceof ReserveRejected && /ADR-20261208 \/ cache-key/.test((error as Error).message),
    )
    const earlier = datedRes("feat-c", "20261208", "cache-key")
    assert.throws(() => choose(adrInput({ name: "cache key", decided: "20261208", baseMax: dated("20261209", "other"), open: [], reservations: [earlier] })), ReserveRejected)
  })

  test("받은 결정한 날은 예약 시각의 날짜보다 앞선다", () => {
    const got = choose(
      adrInput({
        name: "later",
        decided: "20261208",
        at: "2026-12-10T15:00:00.000Z",
        baseMax: dated("20261208", "cache-key"),
        open: [],
        reservations: [],
      }),
    )
    assert.equal(got.reservation.label, "ADR-20261208")
    assert.equal(got.renewed, false)
  })

  test("결정한 날을 생략하면 같은 날의 다른 설명도 예약 시각의 로컬 날짜다", () => {
    const at = "2026-12-08T12:00:00.000Z"
    const baseMax = dated("20261208", "cache-key")
    const first = choose(adrInput({ name: "one", at, baseMax, open: [], reservations: [] }))
    const second = choose(adrInput({ name: "two", at, baseMax, open: [], reservations: [first.reservation] }))
    const label = `ADR-${localDateDigits(at)}`
    assert.equal(first.reservation.label, label)
    assert.equal(second.reservation.label, label)
    assert.equal(second.reservation.path, `docs/adr/${label}-two.md`)
  })

  test("번호 꼴 폴더에 결정한 날을 주면 거부한다", () => {
    assert.throws(
      () => choose(adrInput({ decided: "20261208" })),
      (error: unknown) => {
        return error instanceof ReserveRejected && /번호로 이름을 짓는다/.test((error as Error).message)
      },
    )
    assert.throws(() => choose(adrInput({ decided: "20261208", baseMax: null, open: [], reservations: [] })), ReserveRejected)
    const baseMax = adrOf("docs/adr/ADR-07-x.md", { root: "docs/adr" })
    assert.equal(choose(adrInput({ baseMax, open: [], reservations: [] })).reservation.label, "ADR-08")
    assert.throws(() => choose(adrInput({ decided: "20261208", baseMax, open: [], reservations: [] })), ReserveRejected)
  })

  test("같은 브랜치와 설명이면 저장된 날짜를 다시 준다", () => {
    const mine = datedRes("feat-a", "20261208", "new-decision")
    const got = choose(
      adrInput({
        name: "new decision",
        at: "2026-12-10T00:00:00.000Z",
        baseMax: dated("20261209", "other"),
        open: [],
        reservations: [mine],
      }),
    )
    assert.equal(got.reused, true)
    assert.equal(got.reservation, mine)
  })

  test("again 으로 설명만 바꾸면 날짜를 유지하고 설명만 바꾼다", () => {
    const mine = datedRes("feat-a", "20261208", "old-title")
    const got = choose(
      adrInput({
        again: true,
        name: "New title",
        at: "2026-12-10T00:00:00.000Z",
        baseMax: dated("20261208", "cache-key"),
        open: [],
        reservations: [mine],
      }),
    )
    assert.equal(got.reused, false)
    assert.equal(got.renewed, false)
    assert.equal(got.reservation.label, "ADR-20261208")
    assert.equal(got.reservation.name, "new-title")
    assert.equal(got.reservation.path, "docs/adr/ADR-20261208-new-title.md")
    assert.equal(got.reservation.at, mine.at)
  })

  test("again 으로 바꾼 설명이 그 날에 있으면 날짜를 밀지 않고 거부한다", () => {
    const mine = datedRes("feat-a", "20261208", "old-title")
    assert.throws(
      () =>
        choose(
          adrInput({
            again: true,
            name: "cache key",
            at: "2026-12-10T00:00:00.000Z",
            baseMax: dated("20261208", "cache-key"),
            open: [],
            reservations: [mine],
          }),
        ),
      (error: unknown) => error instanceof ReserveRejected && /ADR-20261208 \/ cache-key/.test((error as Error).message),
    )
  })

  test("저장된 날짜와 다른 결정한 날을 주면 그 날로 다시 정한다", () => {
    const mine = datedRes("feat-a", "20261208", "new-decision")
    const got = choose(
      adrInput({
        name: "new decision",
        decided: "20261210",
        baseMax: dated("20261208", "cache-key"),
        open: [],
        reservations: [mine],
      }),
    )
    assert.equal(got.renewed, true)
    assert.equal(got.reused, false)
    assert.equal(got.reservation.label, "ADR-20261210")
    assert.equal(got.reservation.path, "docs/adr/ADR-20261210-new-decision.md")
    assert.equal(
      got.list.some((r) => r.name === "new-decision" && r.label === "ADR-20261208"),
      false,
    )
  })

  test("같은 날의 다른 설명이 열린 PR 에 있어도 새 설명은 그 날을 받는다", () => {
    const got = choose(
      adrInput({
        name: "another",
        decided: "20261208",
        baseMax: dated("20261208", "cache-key"),
        open: [{ branch: "feat-b", migrations: [dated("20261208", "from-pr")] }],
        reservations: [],
      }),
    )
    assert.equal(got.reservation.label, "ADR-20261208")
    assert.equal(got.reservation.name, "another")
  })

  test("열린 PR 이 같은 날의 같은 설명을 쓰면 거부한다", () => {
    assert.throws(
      () =>
        choose(
          adrInput({
            name: "cache key",
            decided: "20261208",
            baseMax: dated("20261208", "older"),
            open: [{ branch: "feat-b", migrations: [dated("20261208", "cache-key")] }],
            reservations: [],
          }),
        ),
      ReserveRejected,
    )
  })

  test("base 가 없고 가장 높은 열린 PR 이 날짜 꼴이면 그 꼴을 따른다", () => {
    const got = choose(
      adrInput({
        name: "another",
        decided: "20261208",
        baseMax: null,
        open: [{ branch: "feat-b", migrations: [dated("20261208", "from-pr")] }],
        reservations: [],
      }),
    )
    assert.equal(got.reservation.path, "docs/adr/ADR-20261208-another.md")
  })

  test("기준 브랜치의 더 낮은 날짜 파일도 같은 설명을 거부한다", () => {
    const older = dated("20261208", "cache-key")
    const newer = dated("20261209", "other")
    assert.throws(
      () =>
        choose(
          adrInput({
            name: "cache key",
            decided: "20261208",
            baseMax: newer,
            baseFiles: [older, newer],
            open: [],
            reservations: [],
          }),
        ),
      ReserveRejected,
    )
  })

  test("다시 줄 예약과 같은 경로를 다른 브랜치의 열린 PR 이 쓰면 거부한다", () => {
    const mine = datedRes("feat-a", "20261208", "cache-key")
    assert.throws(
      () =>
        choose(
          adrInput({
            name: "cache key",
            at: "2026-12-10T00:00:00.000Z",
            baseMax: dated("20261209", "other"),
            open: [{ branch: "feat-b", migrations: [dated("20261208", "cache-key")] }],
            reservations: [mine],
          }),
        ),
      ReserveRejected,
    )
  })

  test("우리 브랜치의 열린 PR 에 같은 경로가 있으면 그 예약을 다시 준다", () => {
    const mine = datedRes("feat-a", "20261208", "cache-key")
    const got = choose(
      adrInput({
        name: "cache key",
        at: "2026-12-10T00:00:00.000Z",
        baseMax: dated("20261209", "other"),
        open: [{ branch: "feat-a", migrations: [dated("20261208", "cache-key")] }],
        reservations: [mine],
      }),
    )
    assert.equal(got.reused, true)
    assert.equal(got.reservation, mine)
  })

  test("다시 줄 예약과 같은 날의 같은 설명이 다른 브랜치에 있으면 거부한다", () => {
    const mine = datedRes("feat-a", "20261208", "cache-key")
    const other = datedRes("feat-c", "20261208", "cache-key")
    assert.throws(
      () =>
        choose(
          adrInput({
            name: "cache key",
            at: "2026-12-10T00:00:00.000Z",
            baseMax: dated("20261209", "other"),
            open: [],
            reservations: [other, mine],
          }),
        ),
      ReserveRejected,
    )
  })

  test("같은 브랜치 PR 에 예약과 번호는 같고 경로가 다른 ADR 이 있으면 again 은 그 번호를 다시 주지 않는다", () => {
    const mine = adrRes("feat-a", "ADR-020", "reserve-adr-number")
    const open = [{ branch: "feat-a", migrations: [adr("ADR-020")] }]
    assert.equal(choose(adrInput({ again: true, open, reservations: [mine] })).reservation.label, "ADR-021")
  })

  test("날짜 꼴에서 다른 날이나 다른 모듈의 같은 설명은 겹친다고 막지 않는다", () => {
    const api: Reservation = { ...datedRes("feat-c", "20261210", "cache-key"), module: "api", path: "modules/api/docs/adr/ADR-20261210-cache-key.md" }
    const got = choose(adrInput({ name: "cache key", decided: "20261210", baseMax: dated("20261208", "cache-key"), open: [], reservations: [api] }))
    assert.equal(got.reservation.path, "docs/adr/ADR-20261210-cache-key.md")
    assert.deepEqual(got.list, [api, got.reservation])
  })

  test("날짜 꼴 폴더의 위치가 바뀌면 옛 폴더의 예약을 다시 주지 않고 새 폴더의 경로로 정한다", () => {
    const mine = datedRes("feat-a", "20261208", "cache-key")
    const got = choose(adrInput({ name: "cache key", dir: "docs/decisions", baseMax: dated("20261207", "other"), open: [], reservations: [mine] }))
    assert.equal(got.reused, false)
    assert.equal(got.reservation.path, `docs/decisions/ADR-${localDateDigits(NOW)}-cache-key.md`)
    assert.deepEqual(got.list, [got.reservation])
  })

  test("날짜 꼴에서 again 은 저장된 날이 겹쳐도 예약 시각의 날로 다시 정하고, 결정한 날을 주면 그 날을 쓴다", () => {
    const at = "2026-12-10T12:00:00.000Z"
    const mine = datedRes("feat-a", "20261208", "cache-key")
    const open = [{ branch: "feat-b", migrations: [dated("20261208", "cache-key")] }]
    const args = adrInput({ again: true, name: "cache key", at, baseMax: dated("20261209", "other"), open, reservations: [mine] })
    const today = choose(args)
    assert.equal(today.reservation.label, `ADR-${localDateDigits(at)}`)
    assert.equal(today.renewed, false)
    assert.deepEqual(today.list, [today.reservation])
    const renamed = choose({ ...args, name: "new title", decided: "20261205" })
    assert.equal(renamed.reservation.path, "docs/adr/ADR-20261205-new-title.md")
  })

  test("날짜 꼴에서 again 은 우리 브랜치 PR 에 이미 올린 그 파일과 겹친다고 막지 않는다", () => {
    const mine = datedRes("feat-a", "20261208", "cache-key")
    const open = [{ branch: "feat-a", migrations: [dated("20261208", "cache-key")] }]
    const got = choose(adrInput({ again: true, name: "cache key", decided: "20261208", baseMax: dated("20261207", "other"), open, reservations: [mine] }))
    assert.equal(got.reservation.path, mine.path)
  })

  test("같은 날의 예약이 한 브랜치에 둘이면 again 에 준 날짜만으로 아무거나 고르지 않고 거부한다", () => {
    const reservations = [datedRes("feat-a", "20261208", "first"), datedRes("feat-a", "20261208", "second")]
    assert.throws(
      () => choose(adrInput({ again: true, againLabel: "ADR-20261208", name: "new title", baseMax: dated("20261207", "other"), open: [], reservations })),
      (error: unknown) => error instanceof ReserveRejected && /여럿이다.*-first\.md.*-second\.md/.test((error as Error).message),
    )
  })

  test("같은 날의 예약이 한 브랜치에 둘이면 옛 설명이나 경로로 하나를 골라 날짜를 유지한 채 설명을 바꾼다", () => {
    const first = datedRes("feat-a", "20261208", "first-title")
    const second = datedRes("feat-a", "20261208", "second")
    const args = adrInput({ again: true, name: "new title", baseMax: dated("20261207", "other"), open: [], reservations: [first, second] })
    for (const againLabel of ["first-title", "First title", first.path]) {
      const got = choose({ ...args, againLabel })
      assert.equal(got.reservation.path, "docs/adr/ADR-20261208-new-title.md", againLabel)
      assert.deepEqual(got.list, [second, got.reservation], againLabel)
    }
    assert.throws(() => choose({ ...args, againLabel: "third" }), /third 이 없다/)
    assert.throws(() => choose({ ...args, againLabel: "third", reservations: [] }), /third 이 없다\. 후보 없음$/)
  })

  // 거절 안내의 명령 줄에서 옵션 값을 읽는다
  function commandsIn(message: string): Record<string, string>[] {
    return message
      .split("\n")
      .filter((line) => / queue reserve /.test(line))
      .map((line) => Object.fromEntries([...line.matchAll(/--([a-z]+) (?:'([^']*)'|(\S+))/g)].map((m) => [m[1], m[2] ?? m[3]])))
  }

  function rejection(args: Parameters<typeof choose>[0]): string {
    try {
      choose(args)
    } catch (e) {
      assert.ok(e instanceof ReserveRejected)
      return e.message
    }
    return assert.fail("거절하지 않았다")
  }

  test("같은 날의 예약이 여럿이라 거절할 때 안내한 명령을 그대로 쓰면 그 예약만 바뀐다", () => {
    const reservations = [datedRes("feat-a", "20261208", "first"), datedRes("feat-a", "20261208", "second")]
    const args = adrInput({ again: true, name: "new title", baseMax: dated("20261207", "other"), open: [], reservations })
    for (const againLabel of ["ADR-20261208", undefined]) {
      const given = commandsIn(rejection({ ...args, againLabel }))
      assert.deepEqual(
        given,
        reservations.map((r) => ({ module: "root", kind: "adr", name: "new-title", branch: "feat-a", again: r.path })),
      )
      for (const [i, options] of given.entries()) {
        const got = choose({ ...args, name: options.name, againLabel: options.again })
        assert.deepEqual(got.list, [reservations[1 - i], got.reservation])
        assert.equal(got.reservation.label, "ADR-20261208")
      }
    }
  })

  test("바꿀 설명을 같은 날의 다른 예약이 쓰면 그 예약을 다시 정하는 명령만 안내한다", () => {
    const reservations = [datedRes("feat-a", "20261208", "first"), datedRes("feat-a", "20261208", "second")]
    const args = adrInput({ again: true, name: "second", baseMax: dated("20261207", "other"), open: [], reservations })
    for (const againLabel of ["first", "ADR-20261208"]) {
      const message = rejection({ ...args, againLabel })
      assert.match(message, /설명 second 은 이미 ADR-20261208 예약이 쓴다/, againLabel)
      assert.deepEqual(
        commandsIn(message).map((options) => options.again),
        [reservations[1].path],
        againLabel,
      )
      assert.deepEqual(choose({ ...args, againLabel: reservations[1].path }).list[0], reservations[0])
    }
  })

  test("안내한 명령은 종류와 폴더를 담고 셸에 특별한 글자는 따옴표로 감싼다", () => {
    const java = { ...res("feat-a", "V15", "Old"), path: "src/db migration/V15__Old.java" }
    const message = rejection(input({ again: true, name: "NewTitle", kind: "java", branch: "feat-a", dir: "src/db migration", reservations: [java, res("feat-a", "V16", "other")] }))
    assert.deepEqual(commandsIn(message), [
      { module: "api", kind: "java", dir: "src/db migration", name: "NewTitle", branch: "feat-a", again: java.path },
      { module: "api", name: "NewTitle", branch: "feat-a", again: "db/api/V16__other.sql" },
    ])
  })

  test("기준 브랜치에 ADR 이 없으면 이 모듈의 예약으로만 날짜 꼴과 접두사를 정한다", () => {
    const empty = { baseMax: null, open: [] }
    const same = choose(adrInput({ ...empty, name: "another", decided: "20261208", reservations: [datedRes("feat-c", "20261208", "first")] }))
    assert.equal(same.reservation.path, "docs/adr/ADR-20261208-another.md")
    for (const name of ["ADR-20261208", "ADR-B07"]) {
      const api: Reservation = { ...datedRes("feat-c", "20261208", "x"), module: "api", version: [Number(name.replace(/\D/g, ""))], label: name, path: `modules/api/docs/adr/${name}-x.md` }
      assert.equal(choose(adrInput({ ...empty, reservations: [api] })).reservation.path, "docs/adr/001-reserve-adr-number.md", name)
    }
  })

  test("예약 시각을 날짜로 읽지 못하면 거부한다", () => {
    assert.throws(() => choose(adrInput({ name: "x", at: "not-a-date", baseMax: dated("20261208", "a"), open: [], reservations: [] })), ReserveRejected)
  })
})

describe("prune", () => {
  test("gone 이 true 인 항목만 지우고 false 와 null 은 남긴다", () => {
    const list = [res("gone", "V1"), res("live", "V2"), res("unknown", "V3")]
    const verdict: Record<string, boolean | null> = { gone: true, live: false, unknown: null }
    const got = prune(list, (r) => verdict[r.branch])
    assert.deepEqual(got.removed, [res("gone", "V1")])
    assert.deepEqual(got.kept, [res("live", "V2"), res("unknown", "V3")])
  })
})

describe("addedPaths", () => {
  test("MODIFIED 와 DELETED 는 빠지고 changeType 이 없는 행은 든다", () => {
    const files = [
      { path: "a.sql", changeType: "ADDED" },
      { path: "b.sql", changeType: "MODIFIED" },
      { path: "c.sql" },
      { path: "d.sql", changeType: "RENAMED" },
      { path: "e.sql", changeType: "COPIED" },
      { path: "f.sql", changeType: "DELETED" },
      { changeType: "ADDED" },
    ]
    assert.deepEqual(addedPaths(files), ["a.sql", "c.sql", "d.sql", "e.sql"])
  })

  test("목록이 아니면 빈 목록이다", () => {
    assert.deepEqual(addedPaths(null), [])
  })
})

describe("pullRequestFiles", () => {
  test("REST status 를 changeType 으로 맞추고 모르는 status 는 더한 파일로 남긴다", () => {
    const rows = [
      { filename: "a.sql", status: "added" },
      { filename: "b.sql", status: "renamed" },
      { filename: "c.sql", status: "copied" },
      { filename: "d.sql", status: "modified" },
      { filename: "e.sql", status: "removed" },
      { filename: "f.sql" },
      { filename: "g.sql", status: "weird" },
      { status: "added" },
    ]
    assert.deepEqual(addedPaths(pullRequestFiles(rows)), ["a.sql", "b.sql", "c.sql", "f.sql", "g.sql"])
  })

  test("목록이 아니면 빈 목록이다", () => {
    assert.deepEqual(pullRequestFiles(null), [])
  })
})

describe("readReservations 와 writeReservations", () => {
  let tmp: string
  let saved: string | undefined
  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "lib-reservations-")))
    saved = process.env.ORCH_DIR
    process.env.ORCH_DIR = join(tmp, "orch")
  })
  afterEach(() => {
    if (saved === undefined) delete process.env.ORCH_DIR
    else process.env.ORCH_DIR = saved
    rmSync(tmp, { recursive: true, force: true })
  })

  function put(text: string): void {
    mkdirSync(dirname(String(reservationsFile(tmp))), { recursive: true })
    writeFileSync(String(reservationsFile(tmp)), text)
  }

  test("파일이 없으면 빈 목록이다", () => {
    assert.deepEqual(readReservations(tmp), { list: [], skipped: 0 })
  })

  test("쓴 목록을 그대로 읽고 옆 파일을 남기지 않는다", () => {
    const list = [res("feat-a", "V3"), res("feat-b", "V1_2")]
    writeReservations(tmp, list)
    assert.deepEqual(readReservations(tmp), { list, skipped: 0 })
    assert.deepEqual(JSON.parse(readFileSync(String(reservationsFile(tmp)), "utf8")), { reservations: list })
    assert.equal(existsSync(`${String(reservationsFile(tmp))}.${process.pid}.tmp`), false)
  })

  test("rename 이 실패하면 옆 파일을 지우고 오류를 던진다", () => {
    // 예약 파일 자리에 비지 않은 폴더가 있으면 rename 이 실패한다
    mkdirSync(join(String(reservationsFile(tmp)), "x"), { recursive: true })
    assert.throws(
      () => writeReservations(tmp, [res("feat-a", "V3")]),
      (e: NodeJS.ErrnoException) => typeof e.code === "string",
    )
    assert.equal(existsSync(`${String(reservationsFile(tmp))}.${process.pid}.tmp`), false, "옆 파일이 남았다")
  })

  test("형식이 틀린 항목은 건너뛰고 센다", () => {
    put(JSON.stringify({ reservations: [res("feat-a", "V3"), { module: "api" }, { ...res("feat-b", "V4"), version: [] }] }))
    assert.deepEqual(readReservations(tmp), { list: [res("feat-a", "V3")], skipped: 2 })
  })

  test("17자리 번호의 예약을 쓰고 다시 읽어도 번호가 그대로다", () => {
    const base = { baseMax: fileMig("V20261201234859124"), open: [] }
    const { list } = choose(input({ ...base, reservations: [] }))
    writeReservations(tmp, list)
    const read = readReservations(tmp)
    assert.deepEqual(read, { list, skipped: 0 })
    assert.equal(choose(input({ ...base, reservations: read.list })).reused, true)
    assert.equal(choose(input({ ...base, branch: "feat-b", reservations: read.list })).reservation.label, "V20261201234859126")
  })

  test("큰 번호를 숫자로 적은 옛 예약은 파일 이름에 쓴 번호로 읽는다", () => {
    // 옛 기록의 숫자는 JSON 에서 읽을 때 어림된다. 파일 이름의 번호가 실제로 준 번호다
    const old = (label: string, digits: string) => JSON.stringify({ ...res("feat-a", label), version: ["숫자"] }).replace('"숫자"', digits)
    put(`{"reservations":[${old("V20261201234859125", "20261201234859125")},${old("V1_20261201234859125", "1,20261201234859125")},${old("V3", "3")}]}`)
    const { list, skipped } = readReservations(tmp)
    assert.equal(skipped, 0)
    assert.deepEqual(
      list.map((r) => r.version),
      ["V20261201234859125", "V1_20261201234859125", "V3"].map((label) => fileMig(label).version),
    )
    assert.equal(nextVersion("api", list).label, "V20261201234859126")
  })

  test("이름에서 번호를 읽지 못하는 큰 번호의 예약은 짐작하지 않고 형식이 틀린 것으로 센다", () => {
    put(
      JSON.stringify({
        reservations: [
          { ...res("feat-a", "V3"), label: "V1e+21", version: [1e21] },
          { ...res("feat-a", "V3"), version: ["12a"] },
        ],
      }),
    )
    assert.deepEqual(readReservations(tmp), { list: [], skipped: 2 })
  })

  test("ADR 예약은 따로 된 파일에 쓰고, 기본(마이그레이션) 읽기는 그것을 보지 않는다", () => {
    const adr: Reservation = { module: "root", version: [20], label: "ADR-020", branch: "feat-a", name: "x", path: "docs/adr/020-x.md", at: AT }
    writeReservations(tmp, [adr], "adr")
    assert.notEqual(String(reservationsFile(tmp, "adr")), String(reservationsFile(tmp)))
    assert.deepEqual(readReservations(tmp, "adr"), { list: [adr], skipped: 0 })
    assert.deepEqual(readReservations(tmp), { list: [], skipped: 0 })
  })

  test("JSON 이 아니거나 최상위가 틀리면 Error 다", () => {
    put("{")
    assert.throws(() => readReservations(tmp), /JSON 이 아니다/)
    put("[]")
    assert.throws(() => readReservations(tmp), /최상위/)
  })
})
