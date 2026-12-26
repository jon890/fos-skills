// 개선 후보를 정해진 칸으로만 적는다. migrate 는 미리보기가 기본이고 --apply 일 때만 원본을 휴지통으로 옮긴다.
// 종료 코드: 0 성공, 1 중복·없는 후보·옮기기 실패, 2 사용법 오류.
import { createHash } from "node:crypto"
import { constants, copyFileSync, existsSync, realpathSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { basename, join, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { writeFileAtomic } from "../../../../modules/kit/atomic-write.ts"
import { expandArgs } from "../lib/args.ts"
import { usageError } from "../lib/help/format.ts"
import { FEEDBACK_HELP, feedbackNext, recordHelp } from "../lib/help/records.ts"
import { ensure, pathOf } from "../lib/paths.ts"
import { isOpen, judgment, parse, parseLegacy, render, scan, targetOf, TARGETS, validStatus, type Field } from "../lib/records/feedback.ts"
import { collectFeedback, feedbackTrash, notifyFeedback } from "../lib/records/feedback-loop.ts"
import { oneLine, validSlug } from "../lib/records/study.ts"

const OPTIONS = {
  ...Object.fromEntries(
    ["slug", "title", "target", "skill", "file", "situation", "problem", "want", "evidence", "cause", "times", "lost", "unguarded", "status", "repo", "trash"].map((key) => [
      key,
      { type: "string" as const },
    ]),
  ),
  open: { type: "boolean" as const },
  apply: { type: "boolean" as const },
  help: { type: "boolean" as const, short: "h" },
}

class Usage extends Error {}

class Refused extends Error {}

function migratedSlug(file: string, index: number): string {
  const name =
    basename(file, ".md")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 45)
      .replace(/-$/, "") || "memo"
  const hash = createHash("sha256").update(basename(file)).digest("hex").slice(0, 8)
  return `migrated-${name}-${hash}-${index + 1}`
}

// 적는 기준. 빠진 것을 한 번에 알리고 파일을 만들지 않는다
function criteriaOf(values: Record<string, unknown>): Parameters<typeof judgment>[0] {
  const given = (key: string): string | undefined => {
    const value = values[key]
    return typeof value === "string" && value.trim() ? oneLine(value) : undefined
  }
  const [cause, count, lost, unguarded] = ["cause", "times", "lost", "unguarded"].map(given)
  if (count !== undefined && !/^[1-9]\d*$/.test(count)) throw new Usage("--times 는 1 이상의 정수다")
  const times = count === undefined ? undefined : Number(count)
  const missing = [
    ...(cause ? [] : ["확인한 원인(--cause)"]),
    ...(lost || (times ?? 0) >= 2 ? [] : ["두 번 이상의 발생 횟수(--times)나 잃은 작업, 자료(--lost)"]),
    ...(unguarded ? [] : ["이미 막는 검사가 없다는 확인(--unguarded)"]),
  ]
  if (!cause || !unguarded || missing.length) throw new Usage(`빠진 기준: ${missing.join(", ")}. 채울 수 없으면 후보로 적지 않고 완료 보고에 한 줄로만 남긴다`)
  return { cause, times, lost, unguarded }
}

export function main(argv: string[]): number {
  try {
    let parsed
    try {
      parsed = parseArgs({
        args: expandArgs(argv, OPTIONS, ["title", "skill", "file", "situation", "problem", "want", "evidence", "cause", "times", "lost", "unguarded", "status"]),
        options: OPTIONS,
        allowPositionals: true,
      })
    } catch (error) {
      throw new Usage((error as Error).message)
    }
    const { values, positionals } = parsed
    if (values.help) {
      process.stdout.write(`${recordHelp(FEEDBACK_HELP, "feedback", positionals[0])}\n`)
      return 0
    }
    const [command, ...rest] = positionals
    if (!["add", "list", "set", "migrate", "collect", "notify"].includes(command) || rest.length) throw new Usage("add, list, set, migrate, collect, notify 가운데 하나를 준다")
    const allowed: Record<string, string[]> = {
      add: ["slug", "title", "target", "skill", "file", "situation", "problem", "want", "evidence", "cause", "times", "lost", "unguarded"],
      list: ["open"],
      set: ["slug", "status", "target"],
      migrate: ["apply", "trash"],
      collect: ["trash"],
      notify: ["trash"],
    }
    for (const key of Object.keys(values)) if (!["repo", ...allowed[command]].includes(key)) throw new Usage(`${command} 에 --${key} 를 쓸 수 없다`)
    const need = (key: string): string => {
      const value = values[key]
      if (typeof value !== "string" || !value.trim()) throw new Usage(`--${key} 를 준다`)
      return oneLine(value)
    }
    if (command === "collect" || command === "notify") {
      if (values.repo) throw new Usage(`${command} 에 --repo 를 쓸 수 없다`)
      const trash = resolve(typeof values.trash === "string" ? values.trash : feedbackTrash())
      const collected = collectFeedback(undefined, trash)
      if (command === "collect") {
        for (const group of ["판정할 core 후보", "저장소 몫", "보낼 알림", "버전 대기", "PR 머지 대기", "닫힌 PR", "조회 실패", "보류", "받은 알림"]) {
          const rows = collected.rows.filter((row) => row.group === group)
          if (!rows.length) continue
          process.stdout.write(`[${group}]\n`)
          for (const row of rows)
            process.stdout.write(
              `${row.repo.name}\t${targetOf(row.candidate)}\t${row.candidate.values.상태}\t${row.candidate.title}${row.version ? `\t${row.version}` : ""}${row.detail ? `\t${row.detail}` : ""}\t${row.candidate.slug}\t${resolve(row.candidate.file)}\n`,
            )
        }
        for (const error of collected.errors) process.stdout.write(`${feedbackNext(`READ-FAIL ${error}`)}\n`)
      } else {
        for (const line of notifyFeedback(collected, trash)) process.stdout.write(`${line}\n`)
        for (const error of collected.errors) process.stdout.write(`${feedbackNext(`READ-FAIL ${error}`)}\n`)
      }
      return 0
    }
    const repo = typeof values.repo === "string" ? values.repo : process.cwd()
    const dir = pathOf("feedback", repo)
    const found = scan(dir)
    if (command === "list") {
      for (const candidate of found.candidates) {
        if (!values.open || isOpen(candidate)) process.stdout.write(`${candidate.slug}\t${candidate.values.상태}\t${candidate.title}\n`)
      }
      for (const file of found.legacy) process.stderr.write(`옛 메모는 feedback migrate 로 미리 본다: ${file}\n`)
    } else if (command === "add" || command === "set") {
      const slug = need("slug")
      if (!validSlug(slug)) throw new Usage("--slug 는 영문 소문자, 숫자, 하이픈으로 80자 안이다")
      const file = join(dir, `${slug}.md`)
      if (command === "add") {
        const criteria = criteriaOf(values)
        const title = need("title")
        const target = need("target")
        if (!TARGETS.includes(target as (typeof TARGETS)[number])) throw new Usage('--target 은 "core 스킬" 또는 "이 저장소" 다')
        const fields: Record<Field, string> = {
          스킬: `${need("skill")} (${need("file")})`,
          대상: target,
          상황: need("situation"),
          문제: need("problem"),
          "바라는 기능": need("want"),
          근거: need("evidence"),
          판단: judgment(criteria),
          상태: "후보",
        }
        if (existsSync(file)) throw new Refused(`파일이 이미 있다: ${file}`)
        ensure("feedback", repo)
        writeFileSync(file, render(title, fields), { flag: "wx" })
        process.stdout.write(`ADDED ${slug} ${file}\n`)
      } else {
        const status = need("status")
        if (/^보류(?:\(|$)/.test(status)) throw new Usage("보류는 쓰지 않는다. 적는 기준을 채우면 후보, 하나라도 못 채우면 기각(이유) 으로 정한다")
        if (!validStatus(status) || status.startsWith("반영됨 ")) throw new Usage("--status 는 후보, 채택 #PR, 기각(이유) 가운데 하나다")
        const target = values.target === undefined ? undefined : need("target")
        if (target !== undefined && !TARGETS.includes(target as (typeof TARGETS)[number])) throw new Usage('--target 은 "core 스킬" 또는 "이 저장소" 다')
        const candidate = found.candidates.find((c) => c.slug === slug)
        if (!candidate) throw new Refused(`${slug} 후보가 없다. feedback list 로 이름을 본다`)
        writeFileAtomic(
          file,
          render(candidate.title, {
            ...candidate.values,
            ...(target === undefined ? {} : { 대상: target }),
            상태: status,
          }),
        )
        process.stdout.write(`SET ${slug} ${status}\n`)
      }
    } else {
      const trash = resolve(typeof values.trash === "string" ? values.trash : feedbackTrash())
      if (trash === resolve(dir) || trash.startsWith(`${resolve(dir)}${sep}`)) throw new Usage("--trash 는 후보 폴더 밖에 둔다")
      const parsed = found.legacy.map((file) => ({
        file,
        dest: join(trash, basename(file)),
        candidates: parseLegacy(readFileSync(file, "utf8"), join(trash, basename(file))).map((candidate, i) => ({
          file: join(dir, `${migratedSlug(file, i)}.md`),
          text: render(candidate.title, candidate.values),
        })),
      }))
      // 옮긴 후보를 같은 파서로 다시 읽지 못하면 그 원본은 옮기지 않고 다른 원본은 계속 옮긴다.
      const refused = parsed.filter((plan) => plan.candidates.some((candidate) => !parse(candidate.text)))
      for (const plan of refused) {
        const bad = plan.candidates.filter((candidate) => !parse(candidate.text)).map((candidate) => candidate.file)
        process.stderr.write(`${feedbackNext(`REFUSED ${plan.file} 옮긴 후보를 다시 읽지 못해 원본을 남긴다: ${bad.join(", ")}`)}\n`)
      }
      const plans = parsed.filter((plan) => !refused.includes(plan))
      // 쓰기 전에 모두 확인하고 기존 후보와 휴지통 파일을 덮어쓰지 않는다.
      for (const plan of plans) {
        if (existsSync(plan.dest)) throw new Refused(`휴지통에 같은 이름이 있다: ${plan.dest}`)
        for (const candidate of plan.candidates)
          if (existsSync(candidate.file) && readFileSync(candidate.file, "utf8") !== candidate.text) throw new Refused(`옮길 파일이 이미 있다: ${candidate.file}`)
      }
      for (const plan of plans) {
        const created: string[] = []
        try {
          if (values.apply) mkdirSync(trash, { recursive: true })
          for (const candidate of plan.candidates) {
            if (values.apply && !existsSync(candidate.file)) {
              writeFileSync(candidate.file, candidate.text, { flag: "wx" })
              created.push(candidate.file)
            }
          }
          if (values.apply) {
            try {
              renameSync(plan.file, plan.dest)
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error
              copyFileSync(plan.file, plan.dest, constants.COPYFILE_EXCL)
              try {
                unlinkSync(plan.file)
              } catch (error) {
                rmSync(plan.dest)
                throw error
              }
            }
          }
        } catch (error) {
          for (const file of created) rmSync(file, { force: true })
          throw new Refused(`옮기지 못했다. 원본을 남겼으니 같은 명령으로 다시 실행한다: ${plan.file}: ${(error as Error).message}`)
        }
        for (const candidate of plan.candidates) process.stdout.write(`${values.apply ? "MIGRATED" : "PREVIEW"} ${plan.file} -> ${candidate.file}\n${candidate.text}`)
        if (values.apply) process.stdout.write(`TRASHED ${plan.file} ${plan.dest}\n`)
      }
      process.stdout.write(`${feedbackNext(`${values.apply ? "APPLIED" : "DRY-RUN"} ${plans.length} files ${plans.reduce((n, p) => n + p.candidates.length, 0)} candidates`)}\n`)
      if (refused.length) return 1
    }
    return 0
  } catch (error) {
    return failure(error, argv[0])
  }
}

// 실패를 종료 코드와 안내 줄로 바꾼다. 같은 이름을 동시에 적어 wx 쓰기가 EEXIST 로 지면 스택 없이 안내하고 1 이다
export function failure(error: unknown, verb?: string): number {
  if (error instanceof Usage) {
    const doc = FEEDBACK_HELP[`feedback ${verb}`]
    process.stderr.write(`${doc ? usageError(doc, error.message) : `${recordHelp(FEEDBACK_HELP, "feedback", undefined)}\n${error.message}`}\n`)
    return 2
  }
  if ((error as NodeJS.ErrnoException).code === "EEXIST") {
    process.stderr.write(`다른 실행이 같은 이름을 먼저 저장했다. feedback list 로 확인한다: ${(error as NodeJS.ErrnoException).path ?? ""}\n`)
    return 1
  }
  if (error instanceof Refused) {
    process.stderr.write(`${feedbackNext(error.message)}\n`)
    return 1
  }
  process.stderr.write(`feedback: ${(error as Error).message}\n`)
  return 1
}

// 테스트는 main 을 함수로 부른다. 직접 실행할 때만 스스로 부른다
if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
