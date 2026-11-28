// Classifies an agent failure so the caller knows whether to retry the same model or switch (plan A5).
//
//   transient : the runtime itself says to retry, or the provider is momentarily overloaded → retry once now
//   cooldown  : the subscription credential is briefly on hold (seen right after a gateway restart) → wait, retry once
//   limit     : usage/rate limit reached → switch (never buy extra usage)
//   blocked   : policy change, extra credits or paid route demanded, auth refused, model removed → switch
//   timeout   : no answer within the step's time budget → switch
//   invalid   : the model answered, but not in the required format or within limits → ask again once, then switch
//   other     : anything else → switch

const RULES = [
  ['cooldown', /No route-compatible authentication source|requires api-key authentication/i],
  ['transient', /retry the request|process was retired|started without the OpenClaw MCP server|\b503\b|overloaded|temporarily unavailable|ECONNRESET|socket hang up/i],
  ['limit', /usage limit|rate.?limit|\b429\b|quota|limit (reached|exceeded)|too many requests|weekly limit|5h limit/i],
  ['blocked', /extra usage|purchase (more )?credits|billing|payment required|\b402\b|\b401\b|\b403\b|forbidden|not allowed|unauthori[sz]ed|policy|model was not found|\b404\b|subscription (expired|inactive)/i],
  ['timeout', /time(d)? ?out|deadline|timeout/i],
  ['invalid', /no result block|not json|format error|length limit|validation failed/i],
];

export function classifyError(message) {
  const m = String(message ?? '');
  for (const [cls, re] of RULES) if (re.test(m)) return cls;
  return 'other';
}

// Whether a class means "this model cannot be used right now; move to the next path".
export const isSwitchClass = (cls) => ['limit', 'blocked', 'timeout', 'other', 'invalid'].includes(cls);
