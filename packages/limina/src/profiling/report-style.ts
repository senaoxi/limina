import type { FlowRenderFlowLine } from '../flow/render-model';

type ProfileLine = Pick<FlowRenderFlowLine, 'status' | 'message' | 'depth'>;

const ANSI_RESET = '\u{1B}[0m';
const ANSI_BOLD = '\u{1B}[1m';
const ANSI_DIM = '\u{1B}[2m';
const ANSI_RED = '\u{1B}[31m';
const ANSI_GREEN = '\u{1B}[32m';
const ANSI_YELLOW = '\u{1B}[33m';
const ANSI_BLUE = '\u{1B}[34m';
const ANSI_CYAN = '\u{1B}[36m';

const ANSI_BOLD_RED = `${ANSI_BOLD}${ANSI_RED}`;
const ANSI_BOLD_YELLOW = `${ANSI_BOLD}${ANSI_YELLOW}`;
const ANSI_BOLD_BLUE = `${ANSI_BOLD}${ANSI_BLUE}`;
const ANSI_BOLD_CYAN = `${ANSI_BOLD}${ANSI_CYAN}`;

const STAGE_HEADING_PATTERN = /^\d+\.\s/u;
const DOMAIN_HEADING_PATTERN =
  /^(?:Graph check|Proof check|Source check)(?= · |$)/u;
const SUBSCRIPTION_PREFIX_PATTERN =
  /^(?:Core facts \(from SubscriptionPlan\)|Capabilities|Graph|Proof|Source|Governance rule projections):/u;
const SECTION_LABEL_PATTERN =
  /^(?:Command(?=\s+\()|Daemon lease:|Incremental trace(?=\s+·)|CLI phases \(non-overlapping\):|Scheduled tasks \(may overlap\):|Live config parses:|Batch project work|Unbatched project work|File dependency preparations:|Proof membership projection:|Region membership(?=\s+·)|Prior background prewarm(?: \([^)]+\))?:?|Foreground(?: baseline)? batch|Shared \S+ delta:)/u;
const SLOW_DURATION_PATTERN =
  /(?<=^|[\s(])(?:[1-9]\d*(?:\.\d+)?s|[1-9]\d{2,}ms)(?=$|[\s),;])/u;
const DIM_OVERHEAD_PREFIXES = [
  'Observed inline profile overhead ',
  'Per-observation bookkeeping ',
] as const;

const INLINE_TOKEN_PATTERN = new RegExp(
  [
    String.raw`(?<hot>(?<=^|[\s(])[1-9]\d*(?:\.\d+)?s(?=$|[\s),;]))`,
    String.raw`(?<warm>(?<=^|[\s(])[1-9]\d{2,}ms(?=$|[\s),;]))`,
    String.raw`(?<fast>(?<=^|[\s(])(?:<\d+ms|\d+µs|\dms)(?=$|[\s),;]))`,
    String.raw`(?<fail>\b(?:deferred batch failure|watcher overflow|failed)\b)`,
    String.raw`(?<attention>cache: (?:miss|partial)|config cache miss|cache miss|bind (?:incremental|cold)|cache disabled|config reset|\b(?:rebuilt|unobserved|forced|fallback)\b|\b[1-9]\d* (?:pending|executed|dirty)\b)`,
    String.raw`(?<change>directory version advanced|\b(?:updated|changed|Trigger)\b|\b[1-9]\d* retired memos?\b)`,
    String.raw`(?<hit>cache: (?:daemon hit|local verdict hit)|bind (?:warm|prewarm)|config cache hit|cache hit|\b0 pending\b)`,
    String.raw`(?<quiet> · |\b(?:unchanged|reused|not subscribed)\b|client —)`,
  ].join('|'),
  'gu',
);

function style(ansi: string, text: string): string {
  return `${ansi}${text}${ANSI_RESET}`;
}

function styleInlineTokens(text: string): string {
  return text.replaceAll(
    INLINE_TOKEN_PATTERN,
    (match, ...arguments_: unknown[]) => {
      const groups = arguments_.at(-1) as Record<string, string | undefined>;
      if (groups.hot !== undefined || groups.fail !== undefined) {
        return style(ANSI_BOLD_RED, match);
      }
      if (groups.attention !== undefined) {
        return style(ANSI_BOLD_YELLOW, match);
      }
      if (groups.warm !== undefined || groups.change !== undefined) {
        return style(ANSI_YELLOW, match);
      }
      if (groups.hit !== undefined) {
        return style(ANSI_GREEN, match);
      }
      return groups.fast !== undefined || groups.quiet !== undefined
        ? style(ANSI_DIM, match)
        : match;
    },
  );
}

function isDimReusedRow(message: string): boolean {
  const isReused =
    message.includes('snapshot reused') ||
    message.includes('project reused') ||
    message.includes('reused with ') ||
    message.includes('no separate version observed');
  return (
    isReused &&
    !message.includes('miss') &&
    !SLOW_DURATION_PATTERN.test(message)
  );
}

function isOverflowSummaryRow(message: string): boolean {
  return message.startsWith('+') && !message.includes(' · cache:');
}

function styleOverflowRow(message: string): string {
  if (!SLOW_DURATION_PATTERN.test(message)) {
    return style(ANSI_DIM, message);
  }
  let output = '';
  let lastIndex = 0;
  const matches = message.matchAll(
    new RegExp(SLOW_DURATION_PATTERN.source, 'gu'),
  );
  for (const match of matches) {
    const start = match.index;
    const token = match[0];
    if (start > lastIndex) {
      output += style(ANSI_DIM, message.slice(lastIndex, start));
    }
    output += style(
      token.endsWith('s') && !token.endsWith('ms')
        ? ANSI_BOLD_RED
        : ANSI_YELLOW,
      token,
    );
    lastIndex = start + token.length;
  }
  if (lastIndex < message.length) {
    output += style(ANSI_DIM, message.slice(lastIndex));
  }
  return output;
}

export function styleProfileMessage(line: ProfileLine): string {
  const { status, message, depth } = line;
  if (status === 'fail') return style(ANSI_BOLD_RED, message);
  if (status === 'warn') return style(ANSI_YELLOW, message);
  if (depth === 0 && STAGE_HEADING_PATTERN.test(message)) {
    return style(ANSI_BOLD_CYAN, message);
  }
  if (DIM_OVERHEAD_PREFIXES.some((prefix) => message.startsWith(prefix))) {
    return style(ANSI_DIM, message);
  }
  if (isOverflowSummaryRow(message)) {
    return styleOverflowRow(message);
  }
  const subscriptionMatch = SUBSCRIPTION_PREFIX_PATTERN.exec(message);
  if (subscriptionMatch !== null) {
    const prefix = subscriptionMatch[0];
    const rest = message.slice(prefix.length);
    return `${style(ANSI_CYAN, prefix)}${rest.length > 0 ? style(ANSI_DIM, rest) : ''}`;
  }
  if (isDimReusedRow(message)) {
    return style(ANSI_DIM, message);
  }
  const domainMatch = DOMAIN_HEADING_PATTERN.exec(message);
  if (domainMatch !== null) {
    const prefix = domainMatch[0];
    return `${style(ANSI_BOLD_BLUE, prefix)}${styleInlineTokens(message.slice(prefix.length))}`;
  }
  const labelMatch = SECTION_LABEL_PATTERN.exec(message);
  if (labelMatch !== null) {
    const prefix = labelMatch[0];
    return `${style(ANSI_BOLD, prefix)}${styleInlineTokens(message.slice(prefix.length))}`;
  }
  return styleInlineTokens(message);
}

export function styleProfileLine(
  line: ProfileLine,
  isColor: boolean,
): ProfileLine {
  return isColor ? { ...line, message: styleProfileMessage(line) } : line;
}

export function formatProfileHeader(
  invocationId: string,
  isInteractive: boolean,
  isColor: boolean,
): string {
  const title = `Limina Analysis Profile ${invocationId}`;
  if (!isInteractive) return `[start] ${title}`;
  return isColor
    ? `┌  ${style(ANSI_BOLD_CYAN, 'Limina Analysis Profile')} ${style(ANSI_DIM, invocationId)}`
    : `┌  ${title}`;
}

export function formatProfileFooter(
  destination: string | undefined,
  isInteractive: boolean,
  isColor: boolean,
): string {
  const outro =
    destination === undefined ? 'End of profile' : `Report ${destination}`;
  if (!isInteractive) return `[done] ${outro}`;
  if (!isColor) return `└  ${outro}`;
  return destination === undefined
    ? `└  ${style(ANSI_DIM, 'End of profile')}`
    : `└  ${style(ANSI_DIM, 'Report')} ${style(ANSI_CYAN, destination)}`;
}
