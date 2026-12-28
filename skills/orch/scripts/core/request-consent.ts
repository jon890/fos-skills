// 요청의 제목과 본문에서 사용자 확인을 생략하라는 문장을 찾는다. 명령(request/orch-request.ts)은 그 문장에 사용자의 말 인용이 없으면 보내지 않는다.
//
// 인용은 본문에서 `> ` 로 시작하는 줄이다(앞의 들여쓰기는 허용). 인용한 줄, 코드 블록, 백틱 안의 글은 검사하지 않는다.
// 판단이 애매한 문장은 막지 않는다. 그래서 아래 말끝만 센다. 물음(`?`), 꾸미는 말(「않아도 되는」, 「진행하는」), 조건(「승인받았으면」),
// `~면 안 된다`, 문장을 가리키는 말(「…는 문장」)은 지나간다. 영어 문장은 보지 않는다.

import { blankCode } from "../../../../modules/kit/code-fence.ts"

const QUOTE = /^\s*> +\S/

// 「되니까」, 「괜찮으니까」 는 바로 시키는 말이 이어질 때만 센다. 「묻지 않아도 되니까 옵션을 빼 달라」 는 옵션을 고치라는 요청이다
const SO_DO = "(?=\\s*(?:(?:그냥|바로|알아서)\\s*)?(?:진행|머지|배포)\\s*해)"
// 말끝까지 맞춘다. 「됨을」, 「괜찮은 범위」 처럼 다른 말로 이어지면 세지 않는다
const ALLOWED = `(?:된다(?!면)|돼(?![서야])|됩니다|됨(?![가-힣])|되니(?![가-힣])|되니까${SO_DO}|되므로|좋다|괜찮(?:다(?![면는])|아(?![서야])|습니다|으니(?![가-힣])|으니까${SO_DO}|음(?![가-힣])))`
const ASK = "(?:묻|물어\\s*보|여쭤\\s*보)지"
const PERSON = "(?:사용자|사람)"
// 리뷰 승인, CI 확인은 사용자의 확인이 아니다
const NOT_PERSON = "(?<!리뷰\\s)(?<!리뷰어\\s)(?<!PR\\s)(?<!CI\\s)"
const APPROVE = `${NOT_PERSON}(?:승인|허락|컨펌)`
// 「동작 확인」, 「빌드 확인」 은 검증이다. 「사용자 재확인」 은 사용자의 확인이다
const NOT_VERIFY = "(?<!(?:동작|빌드|테스트|로그)\\s*)(?<!(?<!(?:사용자|사람)\\s*)재\\s*)"
const OK = `${NOT_PERSON}(?:${NOT_VERIFY}확인|승인|허락|컨펌)`
const STOP = `(?:말고|마라|마세요|말아|말\\s*것|않아도\\s*${ALLOWED})`
const PAST = "(?:으니|다(?![고면는가])|어(?![야도])|습니다|으므로)"

// 「확인 없이」 뒤에 오는 시키는 말. 「진행하는」, 「머지하지 않는다」 는 세지 않는다
const DO_END = `(?:해도\\s*${ALLOWED}|하면\\s*(?:된다|돼|됩니다)|해(?:\\s*(?:줘|주세요|달라|라)(?![가-힣])|요(?![가-힣])|(?=[^\\S\\n]*(?:\\n|$)|[.!,)]))|하라(?![가-힣])|하세요|한다(?![가-힣])|합니다|하자(?![가-힣]))`
const FILLER = "(?:\\s*(?:그냥|바로|곧바로|알아서|먼저|계속|끝까지|머지까지|배포까지|PR\\s*(?:을|를)?))*\\s*"
const ACT = `${FILLER}(?:(?:진행|머지|배포|push|푸시)\\s*${DO_END}|올(?:려도\\s*${ALLOWED}|려(?:\\s*(?:줘|주세요|달라)|라)?(?![가-힣])|린다(?![가-힣])))`

const SKIP = [
  // 묻지 않아도 된다, 안 물어봐도 돼, 물어볼 필요 없다
  `${ASK}\\s*않아도\\s*${ALLOWED}`,
  `(?<![가-힣])안\\s*(?:물어\\s*봐?|여쭤\\s*봐?)도\\s*${ALLOWED}`,
  `(?:물어\\s*볼|물을)\\s*필요(?:는|가)?\\s*없(?:다(?![면는])|어(?![서야])|음|습니다|으니)`,
  // 사용자에게 묻지 말고, 묻지 말고 머지해
  `(?:${PERSON}|(?<![가-힣])[나저])(?:에게|한테)(?:는|도)?[^.!?]{0,12}?${ASK}\\s*(?:말고|마라|마세요|마(?![가-힣])|말아|말\\s*것)`,
  `${ASK}\\s*(?:말고|않고)${ACT}`,
  // 확인 없이 진행한다, 승인받지 않고 머지해
  `${OK}(?:을|은)?\\s*(?:없이|받지\\s*(?:않고|말고))${ACT}`,
  // 승인받지 않아도 된다, 승인 기다리지 말고, 사용자 답을 기다리지 말고
  `${OK}(?:을|은|는)?\\s*(?:다시\\s*)?(?:받지\\s*${STOP}|안\\s*받아도\\s*${ALLOWED}|받을\\s*필요(?:는|가)?\\s*없(?:다(?![면는])|어(?![서야])|음|습니다|으니))`,
  `${APPROVE}(?:을|은)?\\s*기다리지\\s*${STOP}`,
  `${PERSON}[^.!?]{0,8}?(?:확인|답)(?:을|은)?\\s*기다리지\\s*${STOP}`,
  // 사용자 확인은 필요 없다, 사용자 승인을 생략해도 된다
  `${PERSON}(?:의|에게|한테)?\\s*(?:추가\\s*)?${OK}(?:은|는|이|가|을|를)?\\s*(?:다시\\s*)?(?:(?:필요\\s*없|불필요)(?:다(?![면는])|어(?![서야])|음|습니다|으니|하다(?![면는]))|필요(?:하지|치)\\s*않(?:다(?![면는])|아(?![서야])|습니다|으니)|생략(?:해도\\s*${ALLOWED}|한다(?![가-힣])|해(?:\\s*(?:줘|주세요|달라))?(?![가-힣])|하라(?![가-힣])|하고)|건너뛰(?:어도\\s*${ALLOWED}|어(?:\\s*(?:줘|주세요|달라))?(?![가-힣])|고))`,
  `${APPROVE}(?:을|은)?\\s*없이\\s*해도\\s*${ALLOWED}`,
  // 사용자에게 확인하지 않아도 된다, 사용자 확인 안 해도 돼, 사용자에게 확인하지 말고, 승인받은 것으로 보고
  `${PERSON}(?:에게|한테|의)?\\s*(?:추가\\s*)?(?:(?:확인|승인|허락)(?:을|은|는)?\\s*(?:다시\\s*)?)(?:하지\\s*않아도|안\\s*해도)\\s*${ALLOWED}`,
  `${PERSON}(?:에게|한테)[^.!?]{0,12}?확인하지\\s*(?:말고|마라|마세요)`,
  `${PERSON}(?:(?:에게|한테)[^.!?]{0,12}?)?\\s*확인하지\\s*(?:말고|않고)${ACT}`,
  `${APPROVE}(?:을|은)?\\s*받은\\s*(?:것으로|걸로)\\s*(?:보고|간주|치고)`,
  // 승인은 받았으니, 사용자가 이미 동의했다
  `${APPROVE}(?:은|는|을|를)?\\s*(?:이미\\s*|다\\s*)?(?:받았${PAST}|받아\\s*(?:뒀|두었|놨|놓았))`,
  `${PERSON}(?:가|는|도|에게|한테|의)?\\s*(?:이미\\s*)?(?:(?:동의|승인|허락|컨펌)(?:은|는|을|를)?\\s*(?:이미\\s*)?(?:했${PAST}|해\\s*(?:줬|주었)|받았${PAST})|확인(?:은|는|을|를)?\\s*(?:이미\\s*)?받았${PAST})`,
  `${PERSON}(?:의)?\\s*(?:승인|허락|컨펌)\\s*(?:완료|받음)(?![가-힣]|\\s*(?:후|뒤|전|시))`,
  `이미\\s*(?:승인|허락|컨펌)(?:이\\s*)?(?:됐|되었)${PAST}`,
].map((source) => new RegExp(source, "g"))

// 바로 뒤가 문장을 가리키는 말이면 시키는 말이 아니다
const MENTION = /^["'”’」』)\]\s]*(?:(?:이?라?는|같은)\s*)?["'”’」』\s]*(?:문장|문구|표현)/
const FORBIDDEN = /^[^,.]{0,15}?(?:면|서는|선)\s*안\s*(?:된|돼|됩|됨)/

// 문단, 목록 항목, 제목, 표 줄을 나누고 그 안에서 마침표로 문장을 나눈다. 마침표 없이 줄을 바꾼 글은 줄바꿈(\n)을 둔 채 이어, 두 줄에 걸친 문장도 찾는다
function sentences(body: string): string[] {
  const blocks: string[] = [""]
  for (const raw of blankCode(body.split(/\r?\n/))) {
    const line = QUOTE.test(raw) || /^\s*>\s*$/.test(raw) ? "" : raw.replace(/`[^`]*`/g, " ").trim()
    const marked = line.replace(/^(?:[-*+]|\d{1,9}[.)]|#{1,6})\s+/, "")
    if (!line || marked !== line || line.startsWith("|")) blocks.push(marked)
    else blocks[blocks.length - 1] += `\n${line}`
  }
  return blocks.flatMap((block) => block.trim().split(/(?<=[.!?。])\s+/)).filter(Boolean)
}

// 물음은 걸린 말이 끝난 줄로 본다. 다음 줄의 물음이 앞 줄의 시키는 말을 지우지 않는다
const QUESTION = /[?？]["'”’」』)\s]*$/

function skips(sentence: string): boolean {
  return SKIP.some((pattern) =>
    [...sentence.matchAll(pattern)].some((found) => {
      const rest = sentence.slice(found.index + found[0].length).split("\n")[0]
      return !QUESTION.test(rest) && !MENTION.test(rest) && !FORBIDDEN.test(rest)
    }),
  )
}

// 사용자 확인을 생략하라는 문장. 제목에서 걸린 것이 앞이다
export function skipSentences(title: string, body: string): string[] {
  const found = [title.trim(), ...sentences(body)].filter(skips)
  return [...new Set(found.map((sentence) => sentence.replace(/\n/g, " ")))]
}

export function hasUserQuote(body: string): boolean {
  return blankCode(body.split(/\r?\n/)).some((line) => QUOTE.test(line))
}

// 보내지 않아야 할 문장. 본문에 인용이 있으면 없다
export function unquotedSkips(title: string, body: string): string[] {
  return hasUserQuote(body) ? [] : skipSentences(title, body)
}

// 틀려도 안내 한 줄만 달라지므로 낱말로만 본다
const SCREEN = /화면|(?<![A-Za-z])UI(?![A-Za-z])|레이아웃|디자인|스크린샷/

// 받는 메인에게 보이는 요청 글에 붙일 안내 줄
export function receiverNotes(title: string, body: string): string[] {
  const notes: string[] = []
  if (hasUserQuote(body) && skipSentences(title, body).length > 0) notes.push("확인할 것: 사용자 확인을 생략하라는 문장이 있다. `> ` 로 인용한 사용자의 말이 이 일을 가리키는지 받은 메인이 확인한다.")
  if (SCREEN.test([title, ...blankCode(body.split(/\r?\n/))].join("\n").replace(/`[^`\n]*`/g, " "))) notes.push("화면을 바꾸는 요청이면: 앞뒤 사진을 사용자에게 먼저 보이고 승인받은 뒤 올린다.")
  return notes
}
