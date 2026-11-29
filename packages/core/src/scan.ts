/**
 * Local, zero-dependency secret & credential leak scanner.
 *
 * Known service prefixes are derived directly from the API catalogue
 * (`brand/apis.ts`) so every catalogued service is detected automatically
 * alongside private keys, database URLs, Passhold machine tokens, JWTs, and
 * high-entropy secret assignments. Matched secrets are NEVER returned in full —
 * every finding carries only a masked preview.
 */
import { API_SERVICES } from './brand/apis.js';

export type ScanSeverity = 'high' | 'medium';

export interface ScanFinding {
  file: string;
  line: number;
  column: number;
  rule: string;
  service: string | null;
  severity: ScanSeverity;
  preview: string;
}

export interface ScanOptions {
  file?: string;
  /** Skip lines containing `passhold:ignore` (default true). */
  allowIgnoreComment?: boolean;
}

interface PatternRule {
  rule: string;
  service: string | null;
  severity: ScanSeverity;
  regex: RegExp;
  /** Optional capture group index carrying the secret token (defaults to 0). */
  secretGroup?: number;
  /** Optional minimum Shannon entropy for the matched token body. */
  minEntropy?: number;
  /** Require at least two character classes (letters + digits / mixed case). */
  requireMixed?: boolean;
}

/** Public/publishable or ambiguous short prefixes that should not trigger leak alerts. */
const SKIP_PREFIXES = new Set(['pk_live_', 'pk_test_', 'sb_publishable_', 'EAAA', 'sl.']);
/** Test-only prefixes flagged at medium severity rather than high. */
const MEDIUM_PREFIXES = new Set(['sk_test_', 'rk_test_']);

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildCatalogueRules(): PatternRule[] {
  const rules: PatternRule[] = [];
  for (const service of API_SERVICES) {
    for (const prefix of service.prefixes ?? []) {
      if (SKIP_PREFIXES.has(prefix)) continue;
      const escaped = escapeRegex(prefix);
      const severity: ScanSeverity = MEDIUM_PREFIXES.has(prefix) ? 'medium' : 'high';
      const ruleName = severity === 'medium' ? `api-key:${service.slug}-test` : `api-key:${service.slug}`;

      if (prefix === 'AKIA' || prefix === 'ASIA') {
        rules.push({ rule: ruleName, service: service.slug, severity, regex: new RegExp(`\\b${escaped}[0-9A-Z]{16}\\b`, 'g') });
      } else if (prefix === 'AIza') {
        rules.push({ rule: ruleName, service: service.slug, severity, regex: new RegExp(`\\b${escaped}[0-9A-Za-z_-]{35}\\b`, 'g') });
      } else if (prefix === 'SG.') {
        rules.push({
          rule: ruleName,
          service: service.slug,
          severity,
          regex: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g,
        });
      } else if (prefix === 're_') {
        rules.push({
          rule: ruleName,
          service: service.slug,
          severity,
          regex: /\bre_[A-Za-z0-9]{8,}(?:_[A-Za-z0-9]{12,}|[A-Za-z0-9]{16,})\b/g,
          minEntropy: 3.3,
          requireMixed: true,
        });
      } else if (prefix.startsWith('do') && prefix.endsWith('_v1_')) {
        rules.push({ rule: ruleName, service: service.slug, severity, regex: new RegExp(`\\b${escaped}[0-9a-f]{32,}\\b`, 'g') });
      } else if (prefix === 'pypi-') {
        rules.push({ rule: ruleName, service: service.slug, severity, regex: new RegExp(`\\b${escaped}[A-Za-z0-9_-]{32,}\\b`, 'g') });
      } else if (prefix.length <= 4) {
        rules.push({
          rule: ruleName,
          service: service.slug,
          severity,
          regex: new RegExp(`\\b${escaped}[A-Za-z0-9]{20,}\\b`, 'g'),
          minEntropy: 3.0,
          requireMixed: true,
        });
      } else {
        rules.push({
          rule: ruleName,
          service: service.slug,
          severity,
          regex: new RegExp(`\\b${escaped}[A-Za-z0-9_-]{16,}\\b`, 'g'),
        });
      }
    }
  }
  return rules;
}

const STRUCTURAL_RULES: readonly PatternRule[] = [
  // Private key PEM headers
  {
    rule: 'private-key',
    service: null,
    severity: 'high',
    regex: /-----BEGIN (?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED|PGP) )?PRIVATE KEY-----/g,
  },
  // Connection URLs with embedded credentials (postgres, mysql, mongodb, redis, amqp, mssql)
  {
    rule: 'connection-url',
    service: null,
    severity: 'high',
    regex: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|mssql):\/\/[^\s'"`<>:@/]{1,128}:([^\s'"`<>@/]{4,256})@[^\s'"`<>]+/gi,
    secretGroup: 1,
  },
  // Passhold machine tokens & enrollment invitations
  {
    rule: 'api-key:passhold',
    service: 'passhold',
    severity: 'high',
    regex: /\b(?:phm|phi)_[A-Za-z0-9_-]{20,}\b/g,
  },
  // Bot tokens formatted as digits:AA...
  {
    rule: 'api-key:telegram',
    service: 'telegram',
    severity: 'high',
    regex: /\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/g,
  },
  // Hardcoded signed JWTs (three base64url segments starting with eyJ)
  {
    rule: 'jwt-token',
    service: null,
    severity: 'medium',
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16,}\b/g,
    minEntropy: 3.5,
  },
];

const KNOWN_RULES: readonly PatternRule[] = [...STRUCTURAL_RULES, ...buildCatalogueRules()];

// Matches ENV/YAML/JSON/JS assignments to sensitive variable names:
//   API_KEY=..., "client_secret": "...", password: '...'
const GENERIC_ASSIGNMENT =
  /(?:^|[\s{,;])(?:export\s+)?['"]?([A-Za-z0-9_.-]*(?:api[_-]?key|secret(?:[_-]?key)?|access[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret|db[_-]?pass(?:word)?|database[_-]?password|passwd|password|signing[_-]?secret|webhook[_-]?secret|bearer[_-]?token|refresh[_-]?token|service[_-]?role[_-]?key))['"]?\s*[:=]\s*['"]?([A-Za-z0-9+/=_.:-]{16,256})['"]?/gi;

const PLACEHOLDER_WORDS =
  /(?:your[_-]?|my[_-]?|example|sample|dummy|fake|placeholder|changeme|change[_-]?me|replace[_-]?me|insert[_-]?|todo|fixme|redacted|not[_-]?a[_-]?secret|test[_-]?secret|test[_-]?token|test[_-]?key|test[_-]?pass|demo[_-]?|localhost|undefined|null)/i;

const UUID_ONLY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REPEATED_CHAR = /^(.)\1{7,}$/;

/** Shannon entropy in bits per character. */
export function shannonEntropy(text: string): number {
  if (!text) return 0;
  const counts = new Map<string, number>();
  for (const ch of text) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / text.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/** True when a candidate value is clearly a Passhold reference, template, or placeholder rather than a live secret. */
export function isPlaceholderSecret(raw: string): boolean {
  const value = raw.trim();
  if (!value) return true;
  if (/^passhold:\/\//i.test(value)) return true;
  if (/^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(value)) return true;
  if (/^\{\{.*\}\}$/.test(value)) return true;
  if (/^<[^>]+>$/.test(value)) return true;
  if (/^[*•xX0]{4,}$/.test(value)) return true;
  if (REPEATED_CHAR.test(value)) return true;
  if (PLACEHOLDER_WORDS.test(value)) return true;
  return false;
}

/** Masks a secret value so finding reports and CI logs never echo plaintext credentials. */
export function redactSecretPreview(secret: string): string {
  const text = secret.trim();
  if (text.startsWith('-----BEGIN ')) {
    const end = text.indexOf('-----', 11);
    return end > 0 ? text.slice(0, end + 5) : '-----BEGIN PRIVATE KEY-----';
  }
  if (text.length <= 6) return '••••';
  if (text.length <= 12) return `${text.slice(0, 2)}••••${text.slice(-2)}`;
  const headLen = Math.min(8, Math.floor(text.length / 4));
  const tailLen = Math.min(4, Math.floor(text.length / 4));
  return `${text.slice(0, headLen)}••••${text.slice(-tailLen)}`;
}

function isEnvLikeFile(file: string): boolean {
  const lower = file.toLowerCase();
  const base = lower.slice(lower.lastIndexOf('/') + 1);
  return base === '.env' || base.startsWith('.env.') || base.endsWith('.env');
}

function isLikelyCodeReference(value: string): boolean {
  if (value.startsWith('/') || value.startsWith('./') || value.startsWith('../')) return true;
  if (/^[a-z][a-z0-9_]*(?:\.[a-zA-Z0-9_]+){1,}$/.test(value)) return true;
  if (/^[A-Z][A-Z0-9_]+$/.test(value)) return true;
  if (UUID_ONLY.test(value)) return true;
  return false;
}

/**
 * Scans a UTF-8 text document for hardcoded secrets, private keys, database
 * credentials, and high-entropy secret assignments.
 */
export function scanText(text: string, options: ScanOptions = {}): ScanFinding[] {
  const file = options.file ?? '<input>';
  const allowIgnore = options.allowIgnoreComment !== false;
  const envFile = isEnvLikeFile(file);
  const findings: ScanFinding[] = [];
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    if (allowIgnore && /passhold:ignore\b/i.test(line)) continue;

    // Track character spans matched by specific rules so generic assignment won't duplicate them.
    const covered: [number, number][] = [];
    const overlaps = (start: number, end: number) => covered.some(([s, e]) => start < e && end > s);

    for (const rule of KNOWN_RULES) {
      rule.regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = rule.regex.exec(line)) !== null) {
        const full = match[0]!;
        const token = rule.secretGroup !== undefined ? (match[rule.secretGroup] ?? full) : full;
        const start = match.index;
        const end = start + full.length;
        if (overlaps(start, end)) continue;

        if (rule.rule !== 'private-key' && isPlaceholderSecret(token)) continue;
        if (rule.minEntropy !== undefined && shannonEntropy(token) < rule.minEntropy) continue;
        if (rule.requireMixed) {
          const classes =
            (/[a-z]/.test(token) ? 1 : 0) +
            (/[A-Z]/.test(token) ? 1 : 0) +
            (/[0-9]/.test(token) ? 1 : 0);
          if (classes < 2) continue;
        }

        covered.push([start, end]);
        findings.push({
          file,
          line: i + 1,
          column: start + 1,
          rule: rule.rule,
          service: rule.service,
          severity: rule.severity,
          preview: redactSecretPreview(token),
        });
      }
    }

    // Generic secret assignment check (skip commented lines in source files)
    const trimmed = line.trimStart();
    if (trimmed.startsWith('#') || trimmed.startsWith('//') || trimmed.startsWith('*')) continue;

    GENERIC_ASSIGNMENT.lastIndex = 0;
    let gen: RegExpExecArray | null;
    while ((gen = GENERIC_ASSIGNMENT.exec(line)) !== null) {
      const value = gen[2]!;
      const valueOffset = gen.index + gen[0]!.lastIndexOf(value);
      const valueEnd = valueOffset + value.length;
      if (overlaps(valueOffset, valueEnd)) continue;
      if (isPlaceholderSecret(value) || isLikelyCodeReference(value)) continue;
      const cleaned = value.replace(/[,;)]+$/, '');
      if (cleaned.length < 16 || isPlaceholderSecret(cleaned) || isLikelyCodeReference(cleaned)) continue;

      const entropy = shannonEntropy(cleaned);
      const minEntropy = envFile && cleaned.length >= 20 ? 3.0 : 3.4;
      if (entropy < minEntropy) continue;

      const classes =
        (/[a-z]/.test(cleaned) ? 1 : 0) +
        (/[A-Z]/.test(cleaned) ? 1 : 0) +
        (/[0-9]/.test(cleaned) ? 1 : 0) +
        (/[^A-Za-z0-9]/.test(cleaned) ? 1 : 0);
      if (classes < 2) continue;

      covered.push([valueOffset, valueEnd]);
      findings.push({
        file,
        line: i + 1,
        column: valueOffset + 1,
        rule: 'generic-secret',
        service: null,
        severity: 'medium',
        preview: redactSecretPreview(cleaned),
      });
    }
  }

  return findings;
}
