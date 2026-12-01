/**
 * Derives an *approximate average interval* from a cron expression — how often a schedule fires,
 * not when it fires next.
 *
 * ## Why this is hand-written rather than a library
 *
 * A security review of the obvious candidates decided against taking a dependency, on three
 * grounds. (No candidate had a known advisory — `cron-parser`, `croner` and `cron-schedule` all
 * came back clean from npm's advisory database, all MIT, all actively maintained. The objection
 * isn't that they're unsafe today.)
 *
 * 1. **Supply chain, on a shipped artifact.** This app is installed into customer Cribl orgs, so
 *    every runtime dependency ships to them. The app has 7 direct runtime dependencies today.
 *    `cron-parser`, the most popular option, pulls in `luxon` — an entire datetime library — to
 *    compute what amounts to a division. Adding two packages and ~150KB of third-party code to a
 *    customer-installed bundle for that is a poor trade.
 * 2. **The two real risk classes are both structurally avoided here.** A cron string arrives from
 *    Cribl config — semi-trusted, but still API-response data this app must treat as untrusted.
 *    The realistic attacks on a cron parser are (a) ReDoS via catastrophic regex backtracking and
 *    (b) algorithmic DoS via occurrence-iteration that never terminates — the classic case being
 *    an expression like `0 0 30 2 *` (February 30th), which a naive "find the next occurrence"
 *    loop will grind through years of candidate dates looking for. This module iterates over
 *    nothing time-related at all: it counts matching field values and divides. Every regex below
 *    is anchored, alternation-free, and bounded, so neither class applies. Worst case is a linear
 *    scan of a capped-length token list.
 * 3. **Full cron fidelity would be wasted.** Per-source metrics retain ~1.7 days (confirmed live —
 *    7d/30d/90d/365d queries all return the same ~40h). Any cadence longer than about a day is
 *    therefore *unverifiable no matter how precisely we parse it* — the caller routes it to
 *    "can't verify" regardless. The expressions that need exact interpretation are the sub-daily
 *    ones, which are exactly the simple shapes. Precision we can't act on isn't worth a
 *    dependency.
 *
 * If exact next-run *times* are ever wanted (for display rather than for a threshold), revisit —
 * `croner` is the one to take, being zero-dependency, and this note should be updated rather than
 * quietly contradicted.
 *
 * ## What it returns, and the approximation it makes
 *
 * The average gap between firings, not the exact gap. For the overwhelmingly common shapes
 * (`*​/5 * * * *`, `0 * * * *`, `0 2 * * *`) average and exact are the same number. They diverge
 * for clustered schedules: `0 9,17 * * *` fires twice a day, so this reports 12h, while the real
 * gaps alternate 8h and 16h. That's acceptable precisely because the caller only ever compares
 * against `2 ×` this value — 24h clears the real 16h gap — but it is an approximation, and a
 * caller wanting exact next-run semantics must not use this.
 *
 * Returns `undefined` for anything it cannot confidently interpret. That is a deliberate,
 * load-bearing default: the caller's rule is never to flag a Source overdue without confidence,
 * so an unparsed expression degrades to "no cadence known" and nothing is claimed about it.
 */

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
/** Average Gregorian month, good enough for a threshold that's already past the point of being
 *  verifiable against retained metrics. */
const MONTH_MS = 30.44 * DAY_MS;
const YEAR_MS = 365.25 * DAY_MS;

/** Hard cap on comma-list length. Real cron never approaches this; it exists so a hostile or
 *  corrupted config value can't turn field parsing into a long scan. */
const MAX_LIST_ITEMS = 64;

const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** `@`-macros, expanded to their standard 5-field equivalents before parsing. */
const MACROS: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
};

/** Anchored, alternation-free, and bounded — see this module's own doc comment on ReDoS. Matches
 *  a single cron term: `*`, `*​/n`, `a`, `a/n`, `a-b`, or `a-b/n`. */
const TERM = /^(\*|\d{1,4}|\d{1,4}-\d{1,4})(?:\/(\d{1,4}))?$/;

/** Resolves a `JAN`/`MON`-style name to its numeric value, or `undefined` if it isn't a name. */
function namedValue(token: string, names: readonly string[], offset: number): number | undefined {
  const idx = names.indexOf(token.toLowerCase());
  return idx === -1 ? undefined : idx + offset;
}

/**
 * How many distinct values in `[min, max]` this one cron field matches — the only thing this
 * module needs from a field, since frequency is a counting problem, not a scheduling one.
 * `undefined` for anything unrecognized, which propagates all the way out to "no cadence known".
 */
function countMatches(field: string, min: number, max: number, names?: readonly string[]): number | undefined {
  const span = max - min + 1;
  const parts = field.split(',');
  if (parts.length > MAX_LIST_ITEMS) return undefined;

  const matched = new Set<number>();
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (part === '') return undefined;

    // Named single values (JAN, MON) and named ranges (MON-FRI). Resolved to numbers first so the
    // numeric path below is the only place ranges/steps are actually interpreted.
    let normalized = part;
    if (names) {
      const dashIdx = part.indexOf('-');
      if (dashIdx > 0) {
        const lo = namedValue(part.slice(0, dashIdx), names, min);
        const hi = namedValue(part.slice(dashIdx + 1), names, min);
        if (lo !== undefined && hi !== undefined) normalized = `${lo}-${hi}`;
      } else {
        const single = namedValue(part, names, min);
        if (single !== undefined) normalized = String(single);
      }
    }

    const m = TERM.exec(normalized);
    if (!m) return undefined;
    const [, base, stepRaw] = m;
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (!Number.isFinite(step) || step < 1 || step > span) return undefined;

    let lo: number;
    let hi: number;
    if (base === '*') {
      lo = min;
      hi = max;
    } else if (base.includes('-')) {
      const dash = base.indexOf('-');
      lo = Number(base.slice(0, dash));
      hi = Number(base.slice(dash + 1));
    } else {
      lo = Number(base);
      hi = stepRaw === undefined ? lo : max; // `a/n` means "from a, stepping by n, to max".
    }

    if (!Number.isFinite(lo) || !Number.isFinite(hi)) return undefined;
    if (lo < min || hi > max || lo > hi) return undefined;
    for (let v = lo; v <= hi; v += step) matched.add(v);
  }

  return matched.size > 0 ? matched.size : undefined;
}

/**
 * Average interval in ms between firings of `expr`, or `undefined` when it can't be determined
 * confidently. Total and side-effect-free; see the module doc comment for the security rationale
 * and the nature of the approximation.
 */
export function cronIntervalMs(expr: string | undefined): number | undefined {
  if (typeof expr !== 'string') return undefined;
  const trimmed = expr.trim().toLowerCase();
  if (trimmed === '' || trimmed.length > 256) return undefined;

  const expanded = trimmed.startsWith('@') ? MACROS[trimmed] : trimmed;
  if (expanded === undefined) return undefined;

  const fields = expanded.split(/\s+/);
  // Cribl writes standard 5-field cron. A 6-field expression (leading seconds) is accepted by
  // dropping the seconds field rather than rejected outright, but anything else is not guessed at.
  const parts = fields.length === 6 ? fields.slice(1) : fields;
  if (parts.length !== 5) return undefined;

  const [minuteF, hourF, domF, monthF, dowF] = parts;
  const minutes = countMatches(minuteF, 0, 59);
  const hours = countMatches(hourF, 0, 23);
  const dom = countMatches(domF, 1, 31);
  const month = countMatches(monthF, 1, 12, MONTH_NAMES);
  // Cron allows 7 for Sunday as well as 0; counting over 0-7 would double-count it, so the range
  // stops at 6 and a literal `7` is rejected rather than silently miscounted. Real schedules use
  // names or 0-6.
  const dow = countMatches(dowF, 0, 6, DAY_NAMES);
  if (minutes === undefined || hours === undefined || dom === undefined || month === undefined || dow === undefined) {
    return undefined;
  }

  const perDay = minutes * hours;
  const domRestricted = domF !== '*';
  const dowRestricted = dowF !== '*';
  const monthRestricted = monthF !== '*';

  // Widest applicable cycle, in the order cron itself narrows: month restriction implies a yearly
  // cycle, a day restriction implies monthly/weekly, otherwise daily.
  if (monthRestricted) {
    const perYear = perDay * (domRestricted ? dom : 30.44) * (month / 12) * 12;
    return perYear > 0 ? YEAR_MS / perYear : undefined;
  }
  if (domRestricted && dowRestricted) {
    // Cron ORs day-of-month with day-of-week when both are restricted; an upper bound on
    // occurrences is the safer direction here, since over-counting shortens the derived interval
    // and a shorter interval only makes the caller *less* willing to declare something overdue.
    const perMonth = perDay * (dom + (dow * 30.44) / 7);
    return perMonth > 0 ? MONTH_MS / perMonth : undefined;
  }
  if (domRestricted) {
    const perMonth = perDay * dom;
    return perMonth > 0 ? MONTH_MS / perMonth : undefined;
  }
  if (dowRestricted) {
    const perWeek = perDay * dow;
    return perWeek > 0 ? WEEK_MS / perWeek : undefined;
  }
  return perDay > 0 ? DAY_MS / perDay : MINUTE_MS;
}
