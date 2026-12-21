/**
 * S1 minimal write-time credential guard.
 *
 * Only high-confidence credential shapes are matched. This is deliberately a
 * small, predictable rule set (not a full DLP engine): a false negative is a
 * known S1 limitation, and a false positive is rejected with a generic error
 * that never echoes the matched text.
 */
const RULES = Object.freeze([
  // Fine-grained GitHub personal access tokens.
  { id: 'github_fine_grained_pat', pattern: /\bgithub_pat_[A-Za-z0-9_]{6,}\b/ },
  // Classic GitHub tokens: ghp_ (PAT), gho_ (OAuth), ghu_ (user), ghs_ (server), ghr_ (refresh).
  { id: 'github_token', pattern: /\bgh[pousr]_[A-Za-z0-9]{6,}\b/ },
  // PEM private-key armour for RSA, EC, DSA, OPENSSH, ENCRYPTED and generic PKCS#8 keys.
  { id: 'pem_private_key', pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/ },
  // OpenAI/Anthropic-style secret keys, including sk-proj-, sk-svcacct-, sk-ant-, sk-admin-.
  { id: 'sk_api_key', pattern: /\bsk-[A-Za-z0-9_-]{6,}/ },
])

/**
 * True when any supplied string contains a high-confidence credential shape.
 * Scans raw field values only; callers must never echo these values.
 */
export function hasHighConfidenceCredential(...values) {
  for (const value of values) {
    if (typeof value !== 'string' || value.length === 0) continue
    for (const rule of RULES) {
      if (rule.pattern.test(value)) return true
    }
  }
  return false
}

/** Number of active rules (diagnostics only; rule ids are never sent to clients). */
export const DLP_RULE_COUNT = RULES.length
