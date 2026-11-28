// 표준 입력을 받아 비밀 값으로 보이는 부분을 가린 뒤 출력한다. 로그와 화면에 토큰이 남지 않게 한다.
// 사용: <명령> 2>&1 | node24 platform\scripts\redact.mjs
// 가리는 것: "token"/"secret"/"password"/"apiKey"/"credential"이 들어간 키의 값(JSON·key=value 형태),
//            Bearer 값, 32자 이상의 연속된 16진수·base64url 문자열, sk-로 시작하는 키.

const KEY = '(?:[\\w.-]*(?:token|secret|password|passwd|api[_-]?key|credential)[\\w.-]*)';
const rules = [
  [new RegExp(`("${KEY}"\\s*:\\s*)"[^"]*"`, 'gi'), '$1"[REDACTED]"'],
  [new RegExp(`(\\b${KEY}\\s*[=:]\\s*)([^\\s,;"']+)`, 'gi'), '$1[REDACTED]'],
  [/(\bBearer\s+)[\w.~+/=-]+/gi, '$1[REDACTED]'],
  [/\bsk-[\w-]{16,}/g, '[REDACTED]'],
  [/\b[A-Fa-f0-9]{32,}\b/g, '[REDACTED-HEX]'],
  [/\b[A-Za-z0-9_-]{40,}\b/g, '[REDACTED-LONG]'],
];

export function redact(text) {
  return rules.reduce((t, [re, rep]) => t.replace(re, rep), text);
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}`) {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => (buf += d));
  process.stdin.on('end', () => process.stdout.write(redact(buf)));
}
