// 글자 수 계산. 방식 이름은 rules/limits.json의 "counting" 값과 같다.
//
// utf16      : JavaScript 문자열 길이(UTF-16 코드 단위). 텔레그램 상한 계산용.
//              영어 본문은 글자 수와 같고, 이모지는 보통 2 이상으로 세어 보수적이다.
// codepoints : 유니코드 코드 포인트 수.
// x-weighted : X의 가중 글자 수(twitter-text 설정 v3를 따른 근사).
//              라틴 문자·일반 구두점 1, 그 밖의 문자(한글·한자 등) 2, 이모지 1개 2, URL 23.
//              URL은 http(s)://·www.로 시작하는 것과, X가 화면에 보여 주는 프로토콜 없는 표시 주소
//              (예: foredex.io/report…)를 인식한다. 후자는 흔한 최상위 도메인 목록으로 판단한다.
//              이모지 판정은 ©·®·™ 같은 기호도 2로 세므로 실제보다 같거나 많게 센다(상한 검사에 안전한 쪽).

const X_WEIGHT_1_RANGES = [
  [0x0000, 0x10ff],
  [0x2000, 0x200d],
  [0x2010, 0x201f],
  [0x2032, 0x2037],
];
export const X_URL_LENGTH = 23;
const TLDS = 'com|net|org|io|co|ai|xyz|app|dev|me|info|biz|gg|so|fi|finance|exchange|money|news|tv|us|uk|kr|jp|cn|hk|tw|sg|de|fr|tr|ru|in|vc|ly|to|link|site|online|tech|club|pro|global|world|live|ws|cc|eu|ca|au|br|id|vn|th|ph|my|es|it|nl|ch';
const URL_RE = new RegExp(
  `\\bhttps?:\\/\\/\\S+|\\bwww\\.\\S+|(?<![@\\w.\\/-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+(?:${TLDS})(?![\\w-])(?:\\/\\S*)?`,
  'giu',
);
const URL_TRAILING_PUNCT_RE = /[.,!?;:)\]'"]+$/u;
const EMOJI_RE = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;
const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });

export function countXWeighted(text) {
  let total = 0;
  const withoutUrls = text.normalize('NFC').replace(URL_RE, (url) => {
    total += X_URL_LENGTH;
    // 문장 끝 마침표처럼 URL 뒤에 붙은 구두점은 본문 글자로 센다.
    return url.match(URL_TRAILING_PUNCT_RE)?.[0] ?? '';
  });
  for (const { segment } of segmenter.segment(withoutUrls)) {
    if (EMOJI_RE.test(segment)) {
      total += 2;
      continue;
    }
    for (const ch of segment) {
      const cp = ch.codePointAt(0);
      total += X_WEIGHT_1_RANGES.some(([a, b]) => cp >= a && cp <= b) ? 1 : 2;
    }
  }
  return total;
}

export const COUNTERS = {
  utf16: (text) => text.length,
  codepoints: (text) => [...text].length,
  'x-weighted': countXWeighted,
};

export function countChars(text, method) {
  const counter = COUNTERS[method];
  if (!counter) throw new Error(`알 수 없는 글자 수 계산 방식: ${method}`);
  return counter(text);
}
