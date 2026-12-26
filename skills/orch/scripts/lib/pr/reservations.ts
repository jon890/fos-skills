// 마이그레이션 번호 예약(이유는 docs/features/merge/migration-reserve/flow.md)과 ADR 번호 예약의 파일, 잠금, 번호 판정을 이 모듈 한 곳이 소유한다.
// 명령은 reserve-migration.ts, 읽기만 하는 쪽은 상주 루프의 자동 머지다. 자동 머지는 마이그레이션 예약만 읽는다.
//
// 파일: 예약 종류(ReservationStore)마다 하나다. 마이그레이션은 <orch 루트>/state/migration-reservations.json,
//   ADR 은 같은 폴더의 adr-reservations.json 이다. ADR 예약을 따로 두는 것은 자동 머지가 ADR 번호를 마이그레이션 번호로 세지 않게 하려는 것이다.
//   칸의 뜻과 어느 값이 한 항목에만 있는지는 migration-reservations.schema.ts 와 adr-reservations.schema.ts 가 정의한다. 같은 예약인지는 name 으로 가린다.
//   again 이고 그 브랜치와 모듈의 예약이 하나면 설명이 달라도 그 예약을 다시 정한다. 여럿이면 옛 번호, 경로, 설명(againLabel)으로 고른 것만
//   다시 정하고, 하나로 고르지 못하면 ReserveRejected 로 후보와 예약마다의 명령을 보인다.
//   쓰는 쪽은 잠금 안에서 옆 파일(<파일>.<pid>.tmp)에 쓰고 rename 한다. 읽는 쪽은 잠금 없이 읽어도 반쯤 쓴 파일을 보지 않는다.
//   쓰기나 rename 이 실패하면 옆 파일을 지우고(실패는 무시) 그 오류를 다시 던진다.
//   최상위가 틀리면(JSON 이 아님, reservations 목록이 없음) Error 다. 부르는 쪽은 읽지 못한 것으로 다룬다.
//   형식이 맞지 않는 항목은 건너뛰고 skipped 로 센다. 다음 쓰기에서 빠진다.
//
// 잠금: 같은 폴더의 migration-reservations.lock 하나가 두 파일을 함께 지킨다. 경로는 lockFile 이 정하고, 잡고 푸는 일은 reserve-migration.ts 가
//   lib/coordinator/events.ts 의 acquireLock, ownsLock, releaseLock 으로 한다(wx 로 만들고 pid 를 적는다. 죽은 pid 는 reclaim 으로 회수한다).
//   보장 범위도 그 파일의 「잠금」 과 같다.
//
// ADR 번호(adrOf): ADR 폴더 바로 아래의 `084-x.md`, `ADR-084-x.md`, `ADR-B30-x.md` 같은 파일을 센다.
//   폴더마다 번호가 따로다. label 은 파일의 번호(`084` 만 있으면 `ADR-084`)다.
//   파일 이름의 접두사는 base 최고 ADR 을 따른다. base 에 ADR 이 없으면 열린 PR 과 다른 예약의 최고 번호를 따른다.
//   새 번호는 접두사를 가리지 않고 모두 세며, 자릿수는 센 항목 중 같은 접두사의 가장 긴 자릿수를 따른다. 빈 폴더의 기본값은 001 이다.
//   날짜 꼴(ADR-YYYYMMDD-<설명>.md, plan adr-docs.ts 의 DATE_NAME 과 같은 식. core/reservations.ts 의 adrDateName)은 번호에 1 을 더하지 않는다.
//   base 파일이 그 꼴이면 날짜 꼴이다. base 가 없으면 그 모듈에서 가장 높은 열린 PR 이나 예약의 경로가 그 꼴일 때 날짜 꼴이다.
//   빈 폴더와 번호 꼴, 영역 꼴(ADR-B30)은 다음 번호다. 여덟 자리가 아닌 ADR-07 도 번호 꼴이다.
//   날짜 꼴의 새 예약은 받은 결정한 날(decided, YYYYMMDD)이고, 없으면 at 의 로컬 달력 날짜다. 경로는 ADR- 접두사를 유지한다.
//   같은 날의 다른 설명은 허용한다. 같은 날의 같은 설명은 ReserveRejected 이고 다음 날로 밀지 않는다.
//   같은 (branch, module, name) 을 다시 부르면 저장된 날짜를 유지한다. decided 가 그 날짜와 다르면 받은 날로 다시 정한다.
//   번호 꼴 폴더에 decided 를 주면 ReserveRejected 다.
//
// 판정:
//   - nextVersion  그 모듈의 version[0] 최대를 올린 [n] 과 V<n>. 없으면 [1], V1.
//                  최대가 14자리 UTC 시각(YYYYMMDDHHMMSS)이면 1초 뒤다. 초, 분, 시, 날, 달을 넘긴다.
//                  초가 이미 60 이상이어도 넘긴 뒤의 시각을 낸다. 그 밖에는 1 을 더한다.
//                  자릿수가 많은 번호도 어림하지 않는다(core/auto-merge.ts 의 versionPart). 17자리 시각도 1 만 더한다
//                  V1_2 처럼 자리가 여럿이어도 새 번호는 첫 자리만 보고 V2 다. Flyway 는 V2 를 V1_2 보다 뒤로 정렬한다
//   - choose       같은 (branch, module, name) 예약이 있고 again 이 아니면 그 예약을 다시 쓴다(reused).
//                  again 이고 설명이 다르면, 다시 정할 예약(ownReservation)의 번호가 아직 유효할 때만 번호를 유지하고 설명과 경로만 바꾼다.
//                  그 번호가 무효면 새로 정한다. 예약이 여럿인데 againLabel 로 하나를 고르지 못하면 ReserveRejected 다(새 번호를 잡지 않는다).
//                  설명이 같은 예약의 번호가 base 최고 이하가 됐거나 다른 브랜치의 열린 PR 이나 다른 예약과 같은 번호면 새로 정한다(renewed).
//                  outOfOrder(migrations.out_of_order)면 base 최고보다 낮은 것은 무효가 아니고 base 에 같은 번호가 있을 때만 무효다.
//                  예약의 경로가 이번에 받은 폴더와 종류로 만든 경로와 다르면(SQL 로 받고 Java 로 다시 부름) 새로 정한다(renewed).
//                  새로 정할 때는 base 최고, 열린 PR 이 더한 그 모듈 파일, 다시 정하는 예약을 뺀 남은 예약을 모두 센다.
//                  같은 브랜치의 열린 PR 파일도 세되, 다시 정하는 예약과 같은 (모듈, 번호)인 마이그레이션이나 같은 경로의 ADR 하나는 뺀다.
//                  kind 가 adr 이면 label 과 경로를 위 「ADR 번호」 꼴로 만든다. 부르는 쪽은 ADR 예약 파일의 목록을 넘긴다.
//                  날짜 꼴이면 위 날짜 규칙을 따르고 nextVersion 으로 내려가지 않는다. 같은 날의 같은 설명이면 ReserveRejected 다.
//   - prune        gone 이 true 인 항목만 지운다. null(판정 못 함)과 false 는 남긴다. 지우면 그 번호가 다시 나가기 때문이다

import { isObject } from "../../core/json.ts"
import { blockedByBase, compareVersion, compareVersionPart, sameVersion, versionPart } from "./auto-merge.ts"
import type { Migration, VersionPart } from "./auto-merge.ts"
import { adrDateName, adrDirs, adrFileNumber } from "../../core/reservations.ts"
import { orchWord } from "../commands.ts"
import { savedText, saveText } from "../fs.ts"
import { shQuote } from "../py.ts"
import { stateFile, type StateFile } from "../state-layout.ts"
import { parseReservations, type Reservation, type Reservations } from "./migration-reservations.schema.ts"

// gh 의 files 행 가운데 더한 파일로 보는 changeType. 없는 행도 더한 파일로 본다
const ADDED_CHANGES: ReadonlySet<string> = new Set(["ADDED", "RENAMED", "COPIED"])

// 예약 파일의 종류. 마이그레이션 예약은 자동 머지가 읽고, ADR 예약은 reserve-migration.ts 만 읽는다
export type ReservationStore = "migration" | "adr"

const STORE_FILES = { migration: "migration-reservations.json", adr: "adr-reservations.json" } as const satisfies Record<ReservationStore, string>

export function reservationsFile(repo: string, store: ReservationStore = "migration"): StateFile {
  return stateFile(repo, STORE_FILES[store])
}

export function lockFile(repo: string): StateFile {
  return stateFile(repo, "migration-reservations.lock")
}

export function readReservations(repo: string, store: ReservationStore = "migration"): { list: Reservation[]; skipped: number } {
  const file = reservationsFile(repo, store)
  const text = savedText(file)
  if (text === null) return { list: [], skipped: 0 }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (e) {
    throw new Error(`${file} 가 JSON 이 아니다: ${(e as Error).message}`)
  }
  const found = parseReservations(parsed)
  if (!found) throw new Error(`${file} 의 최상위는 {"reservations": [...]} 여야 한다`)
  return found
}

export function writeReservations(repo: string, list: Reservation[], store: ReservationStore = "migration"): void {
  const saved: Reservations = { reservations: list }
  saveText(reservationsFile(repo, store), `${JSON.stringify(saved, null, 2)}\n`)
}

export function addedPaths(files: unknown): string[] {
  const found: string[] = []
  if (!Array.isArray(files)) return found
  for (const file of files) {
    if (!isObject(file) || typeof file.path !== "string") continue
    if (typeof file.changeType === "string" && !ADDED_CHANGES.has(file.changeType)) continue
    found.push(file.path)
  }
  return found
}

// gh api repos/.../pulls/N/files 의 status(소문자)를 gh pr list --json files 의 changeType 으로 맞춘다.
// 모르거나 없는 status 는 changeType 을 두지 않는다. addedPaths 가 그 행을 더한 파일로 본다.
const REST_STATUS: Record<string, string> = {
  added: "ADDED",
  renamed: "RENAMED",
  copied: "COPIED",
  modified: "MODIFIED",
  removed: "REMOVED",
  changed: "CHANGED",
  unchanged: "UNCHANGED",
}

export function pullRequestFiles(rows: unknown): { path: string; changeType?: string }[] {
  const found: { path: string; changeType?: string }[] = []
  if (!Array.isArray(rows)) return found
  for (const row of rows) {
    if (!isObject(row) || typeof row.filename !== "string") continue
    const status = typeof row.status === "string" ? REST_STATUS[row.status.toLowerCase()] : undefined
    found.push(status ? { path: row.filename, changeType: status } : { path: row.filename })
  }
  return found
}

export type MigrationKind = "sql" | "java"
// 예약 종류. adr 은 마이그레이션이 아니라 ADR 문서 번호다
export type ReserveKind = MigrationKind | "adr"

const EXTENSIONS: Record<MigrationKind, string> = { sql: ".sql", java: ".java" }
const ADR_WIDTH = 3
// Java 마이그레이션의 설명 조각. 파일 이름이 클래스 이름(V<버전>__<이름>)이라 ASCII Java 식별자만 받는다
const JAVA_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

// 공백과 - 는 _ 로 바꾸고 영문 소문자, 숫자, _ 밖의 글자는 지운다. 이어진 _ 는 하나로 줄이고 앞뒤의 _ 는 뗀다
export function slug(name: string): string {
  const out = name
    .toLowerCase()
    .replace(/[\s-]/g, "_")
    .replace(/[^a-z0-9_]/g, "")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "")
  if (!out) throw new Error(`설명을 파일 이름 조각으로 바꾸면 빈다: ${JSON.stringify(name)}. 영문이나 숫자로 준다`)
  return out
}

// ADR 파일 이름 조각. 공백과 _ 는 - 로 바꾸고 영문 소문자, 숫자, - 밖의 글자는 지운다. 이어진 - 는 하나로 줄이고 앞뒤의 - 는 뗀다
export function adrSlug(name: string): string {
  const out = name
    .toLowerCase()
    .replace(/[\s_]/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
  if (!out) throw new Error(`설명을 파일 이름 조각으로 바꾸면 빈다: ${JSON.stringify(name)}. 영문이나 숫자로 준다`)
  return out
}

// SQL 은 slug 로 바꾸고, Java 는 대소문자를 지킨 채 식별자인지만 보고, ADR 은 adrSlug 로 바꾼다. 아니면 Error
export function migrationName(name: string, kind: ReserveKind): string {
  if (kind === "sql") return slug(name)
  if (kind === "adr") return adrSlug(name)
  if (!JAVA_NAME.test(name)) {
    throw new Error(`Java 마이그레이션 이름은 영문자나 _ 로 시작하고 영문자, 숫자, _ 만 쓰는 Java 식별자여야 한다: ${JSON.stringify(name)}. 예: GroupSettingBackfill`)
  }
  return name
}

export function migrationPath(dir: string, label: string, name: string, kind: ReserveKind, keepAdrPrefix = /^ADR-[A-Za-z]/.test(label)): string {
  if (kind === "adr") return `${dir}/${keepAdrPrefix ? label : label.slice("ADR-".length)}-${name}.md`
  return `${dir}/${label}__${name}${EXTENSIONS[kind]}`
}

// ADR 폴더 바로 아래의 번호 붙은 ADR. dirs 는 모듈 이름에서 폴더로 간다. 머리 주석의 「ADR 번호」
export function adrOf(path: string, dirs: Record<string, string>): Migration | null {
  const slash = path.lastIndexOf("/")
  const parent = slash < 0 ? "" : path.slice(0, slash)
  for (const [module, dir] of Object.entries(dirs)) {
    if (parent !== dir) continue
    const number = adrFileNumber(path)
    return number ? { module, version: [versionPart(number.digits)], label: `${number.prefix || "ADR-"}${number.digits}`, path } : null
  }
  return null
}

// 같은 번호의 이름이 여럿이면 경로 순서로 고른다. 열린 PR 조회 순서에 따라 접두사가 바뀌지 않는다
function adrFormat(module: string, taken: Migration[], base: Migration | null, mine: Reservation | null): { prefix: string; width: number } {
  const widths = new Map<string, number>()
  let highest: Migration | null = null
  for (const m of taken) {
    if (m.module !== module) continue
    const number = adrFileNumber(m.path)
    if (!number) continue
    widths.set(number.prefix, Math.max(widths.get(number.prefix) ?? 0, number.digits.length))
    const diff = highest ? compareVersionPart(m.version[0], highest.version[0]) : 1
    if (!highest || diff > 0 || (diff === 0 && m.path < highest.path)) highest = m
  }
  const source = base ?? highest
  // 비어 있던 폴더에서도 접두사가 붙은 옛 예약을 다시 잡을 때는 그 형식을 이어 쓴다
  const previous = mine ? adrFileNumber(mine.path) : null
  const format = source ? adrFileNumber(source.path) : previous?.prefix ? previous : null
  const prefix = format?.prefix ?? ""
  return { prefix, width: widths.get(prefix) ?? format?.digits.length ?? ADR_WIDTH }
}

export { adrDirs }

// 14자리(YYYYMMDDHHMMSS)만 시각으로 본다. 그 번호에 정수를 더하면 초가 60 이상이 된다.
const TIMESTAMP_MIN = 10_000_000_000_000
const TIMESTAMP_MAX = 100_000_000_000_000
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

function isTimestampVersion(n: number): boolean {
  return Number.isSafeInteger(n) && n >= TIMESTAMP_MIN && n < TIMESTAMP_MAX
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
}

function daysInMonth(year: number, month: number): number {
  const days = MONTH_DAYS[month - 1]
  if (days === undefined) return 31
  return month === 2 && isLeapYear(year) ? 29 : days
}

// 14자리 시각에 1초를 더한다. 초가 이미 60 이상이어도 분, 시, 날, 달로 넘겨 뒤 시각을 낸다.
function bumpTimestamp(n: number): number {
  let year = Math.floor(n / 10_000_000_000)
  let month = Math.floor(n / 100_000_000) % 100
  let day = Math.floor(n / 1_000_000) % 100
  let hour = Math.floor(n / 10_000) % 100
  let minute = Math.floor(n / 100) % 100
  let second = (n % 100) + 1

  minute += Math.floor(second / 60)
  second %= 60
  hour += Math.floor(minute / 60)
  minute %= 60
  day += Math.floor(hour / 24)
  hour %= 24

  if (month < 1) {
    const back = Math.ceil((1 - month) / 12)
    year -= back
    month += back * 12
  }
  year += Math.floor((month - 1) / 12)
  month = ((month - 1) % 12) + 1

  while (day > daysInMonth(year, month)) {
    day -= daysInMonth(year, month)
    month += 1
    if (month > 12) {
      month = 1
      year += 1
    }
  }

  return year * 10_000_000_000 + month * 100_000_000 + day * 1_000_000 + hour * 10_000 + minute * 100 + second
}

export function nextVersion(module: string, taken: Migration[]): { version: VersionPart[]; label: string } {
  let max: VersionPart = 0
  for (const m of taken) if (m.module === module && compareVersionPart(m.version[0], max) > 0) max = m.version[0]
  const next = typeof max === "number" && isTimestampVersion(max) ? bumpTimestamp(max) : versionPart(String(BigInt(max) + 1n))
  return { version: [next], label: `V${next}` }
}

// 다시 정할 예약. again 에 값(label)을 주면 그 브랜치와 모듈에서 옛 번호, 경로, 설명 순서로 맞는 예약이다. 없거나 둘 이상이면 ReserveRejected 다.
// 날짜 꼴 ADR 은 같은 날의 예약이 번호까지 같아 경로나 설명으로 고른다.
// 값이 없으면 설명이 같은 항목이다. again 이고 설명이 다르면, 그 브랜치와 모듈의 예약이 하나일 때만 그 항목이다.
// 여럿이면 어느 파일을 바꿀지 정하지 않고 ReserveRejected 로 후보와 그대로 쓸 명령을 보인다. 새 번호를 잡으면 쓰지 않는 예약이 남기 때문이다.
export function ownReservation(reservations: Reservation[], branch: string, module: string, name: string, again: boolean, label?: string): Reservation | null {
  const slot = reservations.filter((r) => r.branch === branch && r.module === module)
  const exact = slot.find((r) => r.name === name) ?? null
  if (again && label !== undefined) {
    const picked = pickedBy(slot, label)
    if (picked.length === 1 && (exact === null || exact === picked[0])) return picked[0]
    const why = picked.length === 1 ? "" : `${picked.length === 0 ? `이 브랜치의 ${module} 예약에 ${label} 이 없다` : `${label} 예약이 여럿이다`}. ${candidates(slot)}`
    // 새 설명을 이미 쓰는 예약이 있으면 다른 예약을 고르는 명령은 모두 거절된다
    if (exact) {
      throw new ReserveRejected(
        `${why && `${why}. `}설명 ${name} 은 이미 ${exact.label} 예약이 쓴다. 다른 예약을 바꾸려면 --name 을 다르게 주고, 이 예약을 다시 정하려면 아래 명령을 쓴다.${againCommands([exact], name)}`,
      )
    }
    throw new ReserveRejected(`${why}${chooseOne(picked.length === 0 ? slot : picked, name)}`)
  }
  if (exact || !again || slot.length === 0) return exact
  if (slot.length === 1) return slot[0]
  throw new ReserveRejected(`이 브랜치의 ${module} 예약이 여럿이라 어느 것을 바꿀지 정하지 못했다. --again <옛 번호> 로 고른다. ${candidates(slot)}${chooseOne(slot, name)}`)
}

// --again 에 준 값에 맞는 예약. 번호로 맞는 것이 있으면 경로와 설명은 보지 않는다
function pickedBy(slot: Reservation[], given: string): Reservation[] {
  const text = given.trim()
  for (const same of [(r: Reservation) => sameLabel(r.label, text), (r: Reservation) => r.path === text, (r: Reservation) => sameName(r, text)]) {
    const found = slot.filter(same)
    if (found.length > 0) return found
  }
  return []
}

function kindOfPath(path: string): ReserveKind {
  if (path.endsWith(".md")) return "adr"
  return path.endsWith(".java") ? "java" : "sql"
}

// 처음 예약할 때 준 설명 그대로도, 파일 이름 조각으로도 고를 수 있다
function sameName(reservation: Reservation, given: string): boolean {
  try {
    return reservation.name === migrationName(given, kindOfPath(reservation.path))
  } catch {
    return false
  }
}

function chooseOne(reservations: Reservation[], name: string): string {
  if (reservations.length === 0) return ""
  return `. 옛 설명이나 경로로도 고를 수 있다. 바꿀 예약의 명령을 쓴다. --rename, --date, --base 를 줬으면 함께 붙인다.${againCommands(reservations, name)}`
}

// 예약마다 그것 하나만 다시 정하는 명령. 번호와 달리 경로는 예약마다 다르다
function againCommands(reservations: Reservation[], name: string): string {
  return reservations
    .map((r) => {
      const kind = kindOfPath(r.path)
      const args = ["--module", r.module, ...(kind === "sql" ? [] : ["--kind", kind]), ...(kind === "java" ? ["--dir", reservationDir(r.path)] : [])]
      return `\n  ${orchWord()} queue reserve ${[...args, "--name", name, "--branch", r.branch, "--again", r.path].map(shQuote).join(" ")}`
    })
    .join("")
}

// V13 과 13, ADR-084 와 084 를 같은 번호로 본다
function sameLabel(stored: string, given: string): boolean {
  const bare = (text: string) =>
    text
      .trim()
      .replace(/^(V|ADR-)/i, "")
      .toLowerCase()
  return stored === given.trim() || bare(stored) === bare(given)
}

function candidates(slot: Reservation[]): string {
  if (slot.length === 0) return "후보 없음"
  const sorted = [...slot].sort((a, b) => compareVersion(a.version, b.version) || a.path.localeCompare(b.path))
  return `후보: ${sorted.map((r) => `${r.label} ${r.path}`).join(", ")}`
}

function reservationDir(path: string): string {
  const slash = path.lastIndexOf("/")
  return slash < 0 ? "" : path.slice(0, slash)
}

function sameFileKind(path: string, kind: ReserveKind): boolean {
  if (kind === "adr") return path.endsWith(".md")
  if (kind === "java") return path.endsWith(".java")
  return path.endsWith(".sql")
}

// 날짜 꼴이 아니라서, 또는 같은 날의 같은 설명이라 예약하지 않는다. reserve-migration.ts 가 사용법 오류(2)로 돌린다.
export class ReserveRejected extends Error {}

// at 의 로컬 달력 날짜. UTC 로 자르면 한국 저녁이 전날이 된다.
export function localDateDigits(at: string): string {
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) throw new ReserveRejected(`예약 시각을 날짜로 읽지 못했다: ${at}`)
  const month = String(date.getMonth() + 1).padStart(2, "0")
  const day = String(date.getDate()).padStart(2, "0")
  return `${date.getFullYear()}${month}${day}`
}

type VersionedPath = { version: VersionPart; path: string }

// 번호가 더 크거나, 같으면 경로가 앞서는 쪽을 남긴다. 다른 모듈은 그대로 둔다.
function higherPath(best: VersionedPath | null, module: string, mod: string, version: VersionPart, path: string): VersionedPath | null {
  if (mod !== module) return best
  const diff = best ? compareVersionPart(version, best.version) : 1
  if (!best || diff > 0 || (diff === 0 && path < best.path)) return { version, path }
  return best
}

// base 가 있으면 그 파일만 본다. 없으면 가장 높은 열린 PR 이나 예약의 경로를 본다.
function dateFolder(module: string, base: Migration | null, open: { migrations: Migration[] }[], reservations: Reservation[]): boolean {
  if (base) return adrDateName(base.path) !== null
  let best: VersionedPath | null = null
  for (const row of open) for (const found of row.migrations) best = higherPath(best, module, found.module, found.version[0], found.path)
  for (const reservation of reservations) best = higherPath(best, module, reservation.module, reservation.version[0], reservation.path)
  return best !== null && adrDateName(best.path) !== null
}

function sameDateSlug(path: string, ymd: string, slug: string): boolean {
  const dated = adrDateName(path)
  return dated !== null && dated.digits === ymd && dated.slug === slug
}

// skipPath 는 다시 쓰는 우리 예약의 경로다. 기준 브랜치의 그 경로와, 우리 브랜치의 열린 PR 만 뺀다.
// 다른 브랜치의 열린 PR 은 경로가 같아도 충돌이다. 날짜 꼴은 같은 날의 같은 설명이 같은 경로를 만들기 때문이다.
// 다른 예약은 경로가 같아도 충돌이다.
function dateTaken(
  module: string,
  ymd: string,
  slug: string,
  skipPath: string | null,
  ownBranch: string,
  baseFiles: Migration[],
  open: { branch: string; migrations: Migration[] }[],
  rest: Reservation[],
): boolean {
  const hit = (mod: string, path: string) => mod === module && path !== skipPath && sameDateSlug(path, ymd, slug)
  for (const found of baseFiles) if (hit(found.module, found.path)) return true
  for (const row of open) {
    for (const found of row.migrations) {
      if (found.module !== module || !sameDateSlug(found.path, ymd, slug)) continue
      if (row.branch === ownBranch && found.path === skipPath) continue
      return true
    }
  }
  const label = `ADR-${ymd}`
  for (const reservation of rest) {
    if (reservation.module !== module) continue
    if ((reservation.label === label && reservation.name === slug) || sameDateSlug(reservation.path, ymd, slug)) return true
  }
  return false
}

function storedYmd(reservation: Reservation): string | null {
  const fromLabel = /^ADR-(\d{8})$/.exec(reservation.label)
  if (fromLabel) return fromLabel[1]
  return adrDateName(reservation.path)?.digits ?? null
}

function rejectSameDate(ymd: string, slug: string): never {
  throw new ReserveRejected(`같은 날의 같은 설명이 이미 있다: ADR-${ymd} / ${slug}. 설명을 바꾼다.`)
}

export function choose(input: {
  module: string
  name: string
  branch: string
  again: boolean
  // --again 에 준 옛 번호, 경로, 설명. 같은 브랜치와 모듈의 예약 가운데 그것만 다시 정한다
  againLabel?: string
  dir: string
  // 기본 sql. java 면 name 을 대소문자 그대로 쓰고 .java 경로를, adr 이면 폴더의 ADR 형식에 맞춘 경로를 낸다
  kind?: ReserveKind
  // 날짜 꼴 ADR 의 결정한 날(YYYYMMDD). 없으면 at 의 로컬 날짜. 번호 꼴에 주면 ReserveRejected
  decided?: string
  at: string
  baseMax: Migration | null
  // 기준 브랜치의 그 모듈 파일 전부. 날짜 꼴은 최고만 보면 더 낮은 날의 같은 설명을 놓친다. 없으면 baseMax 만 본다.
  baseFiles?: Migration[]
  // migrations.out_of_order. true 면 예약의 번호가 base 최고보다 낮아도 유효하고, baseFiles 에 같은 번호가 있을 때만 무효다. ADR 에는 주지 않는다
  outOfOrder?: boolean
  open: { branch: string; migrations: Migration[] }[]
  reservations: Reservation[]
}): { reservation: Reservation; reused: boolean; renewed: boolean; list: Reservation[] } {
  const { module, branch, baseMax, open, reservations } = input
  const kind = input.kind ?? "sql"
  const name = migrationName(input.name, kind)
  const mine = ownReservation(reservations, branch, module, name, input.again, input.againLabel)
  const rest = reservations.filter((r) => r !== mine)
  const base = baseMax && baseMax.module === module ? baseMax : null
  const baseFiles = input.baseFiles ?? (base ? [base] : [])
  const dateMode = kind === "adr" && dateFolder(module, base, open, reservations)
  if (input.decided !== undefined && !/^\d{8}$/.test(input.decided)) {
    throw new ReserveRejected(`결정한 날은 YYYYMMDD 여덟 자리여야 한다: ${input.decided}`)
  }
  if (input.decided !== undefined && !dateMode) {
    throw new ReserveRejected("이 폴더는 번호로 이름을 짓는다. --date 는 ADR-YYYYMMDD-<설명>.md 꼴에서만 쓴다.")
  }
  // 날짜 꼴은 번호 비교로 낡았다고 보지 않는다. 나중 날짜가 base 에 있어도 저장된 날을 유지한다.
  if (dateMode) {
    const explicit = input.decided
    const ownFile = mine !== null && reservationDir(mine.path) === input.dir.replace(/\/+$/, "") && sameFileKind(mine.path, "adr")
    const stored = mine && ownFile ? storedYmd(mine) : null
    if (mine && stored && !input.again && (explicit === undefined || explicit === stored)) {
      if (dateTaken(module, stored, mine.name, mine.path, branch, baseFiles, open, rest)) rejectSameDate(stored, mine.name)
      return { reservation: mine, reused: true, renewed: false, list: reservations }
    }
    // --again 으로 설명만 바꾼다. 그 날의 설명이 이미 있으면 오늘로 밀지 않고 거부한다.
    if (mine && stored && input.again && mine.name !== name && explicit === undefined) {
      if (dateTaken(module, stored, name, mine.path, branch, baseFiles, open, rest)) rejectSameDate(stored, name)
      const label = `ADR-${stored}`
      const reservation: Reservation = {
        ...mine,
        name,
        label,
        version: [Number(stored)],
        path: migrationPath(input.dir, label, name, "adr", true),
      }
      return { reservation, reused: false, renewed: false, list: [...rest, reservation] }
    }
    const ymd = explicit ?? localDateDigits(input.at)
    if (dateTaken(module, ymd, name, mine?.path ?? null, branch, baseFiles, open, rest)) rejectSameDate(ymd, name)
    const label = `ADR-${ymd}`
    const reservation: Reservation = {
      module,
      version: [Number(ymd)],
      label,
      branch,
      name,
      path: migrationPath(input.dir, label, name, "adr", true),
      at: input.at,
    }
    return { reservation, reused: false, renewed: mine !== null && !input.again, list: [...rest, reservation] }
  }
  // 예약의 번호가 무효인가. base 가 막거나 다른 브랜치의 열린 PR 이나 다른 예약과 같다
  const invalid =
    mine !== null &&
    (blockedByBase(mine, baseFiles, input.outOfOrder === true) !== null ||
      open.some((o) => o.branch !== branch && o.migrations.some((m) => sameVersion(m, mine))) ||
      rest.some((r) => sameVersion(r, mine)))
  // 설명만 바뀐 --again. 번호가 아직 이 브랜치 것이면 유지하고 경로의 설명만 바꾼다. 무효면 아래 재배정으로 내려간다.
  if (mine && input.again && mine.name !== name && reservationDir(mine.path) === input.dir.replace(/\/+$/, "") && sameFileKind(mine.path, kind)) {
    if (!invalid) {
      const keepAdrPrefix = kind === "adr" ? Boolean(adrFileNumber(mine.path)?.prefix) : undefined
      const reservation: Reservation = { ...mine, name, path: migrationPath(input.dir, mine.label, name, kind, keepAdrPrefix) }
      return { reservation, reused: false, renewed: false, list: [...rest, reservation] }
    }
  }

  if (mine && !input.again) {
    const keepAdrPrefix = kind === "adr" ? Boolean(adrFileNumber(mine.path)?.prefix) : undefined
    const moved = mine.path !== migrationPath(input.dir, mine.label, name, kind, keepAdrPrefix)
    if (!invalid && !moved) return { reservation: mine, reused: true, renewed: false, list: reservations }
  }

  const taken: Migration[] = base ? [base] : []
  let skippedOwn = false
  for (const o of open) {
    for (const m of o.migrations) {
      if (!skippedOwn && mine && o.branch === branch && (kind === "adr" ? m.path === mine.path : sameVersion(m, mine))) {
        skippedOwn = true
        continue
      }
      taken.push(m)
    }
  }
  taken.push(...rest)
  const next = nextVersion(module, taken)
  const format = kind === "adr" ? adrFormat(module, taken, base, mine) : null
  const label = format ? `${format.prefix || "ADR-"}${String(next.version[0]).padStart(format.width, "0")}` : next.label
  const reservation: Reservation = {
    module,
    version: next.version,
    label,
    branch,
    name,
    path: migrationPath(input.dir, label, name, kind, Boolean(format?.prefix)),
    at: input.at,
  }
  return { reservation, reused: false, renewed: mine !== null && !input.again, list: [...rest, reservation] }
}

export function prune(list: Reservation[], gone: (r: Reservation) => boolean | null): { kept: Reservation[]; removed: Reservation[] } {
  const kept: Reservation[] = []
  const removed: Reservation[] = []
  for (const r of list) (gone(r) === true ? removed : kept).push(r)
  return { kept, removed }
}
