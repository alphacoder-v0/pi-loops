/**
 * Schedule specs for loops.
 *
 *   cron   : 5-field crontab ("0 9 * * *", "*\/30 * * * 1-5", "@daily"), local time
 *   every  : fixed interval ("every 30m", "every 1h30m")
 *   once   : one-shot ("in 10m", "at 2026-09-08T18:00")
 *
 * All computations are in local time, as crontab is.
 */

export type Schedule =
	| { kind: "cron"; expr: string }
	| { kind: "every"; ms: number }
	| { kind: "once"; at: number };

const ALIASES: Record<string, string> = {
	"@hourly": "0 * * * *",
	"@daily": "0 0 * * *",
	"@midnight": "0 0 * * *",
	"@weekly": "0 0 * * 0",
	"@monthly": "0 0 1 * *",
	"@yearly": "0 0 1 1 *",
	"@annually": "0 0 1 1 *",
};

const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DOW_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

const DURATION_RE = /^(\d+(?:\.\d+)?)(milliseconds|ms|seconds|second|minutes|minute|mins|min|hours|hour|weeks|week|days|day|m|s|h|d|w)$/;
/** The units a duration reads, the single letters and the words for them; a compound is several number-unit pairs. */
const UNIT_MS: Record<string, number> = {
	ms: 1, milliseconds: 1,
	s: 1000, second: 1000, seconds: 1000,
	m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000,
	h: 3_600_000, hour: 3_600_000, hours: 3_600_000,
	d: 86_400_000, day: 86_400_000, days: 86_400_000,
	w: 604_800_000, week: 604_800_000, weeks: 604_800_000,
};
/**
 * The minimum `every` interval: the tick is 30 s, so a sub-minute interval is due on every tick and
 * the stated interval stops matching the cadence the job actually runs at.
 */
const EVERY_MIN_MS = 60_000;

// Keep all complete number-unit pairs, even if the prompt starts with another number.
const unitWord = `(?:${Object.keys(UNIT_MS).join("|")})`;
const amount = "\\d+(?:\\.\\d+)? ?";
const durationStart = new RegExp(
	`^(?:every|in) (?:half (?:an? )?|an? |${amount})${unitWord}(?: ?${amount}${unitWord})*(?= |$)`,
);

/** "1h30m" → ms, in the single letters or the words for them (`2 hours`, `90 minutes`); spaces inside the duration read as nothing. A leading article is a one (`an hour`), and a leading `half` is the half of the unit that follows it (`half hour`, `half an hour`). Throws on malformed input. */
export function parseDuration(input: string): number {
	const text = input.trim().toLowerCase();
	if (!text) throw new Error("empty duration");
	const counted = text.replace(/^(?:a|an)\s+/, "1 ").replace(/^half\s+(?:an?\s+)?/, "0.5 ");
	const compact = counted.replace(/\s+/g, "");
	const parts = compact.match(/\d+(?:\.\d+)?(?:milliseconds|ms|seconds|second|minutes|minute|mins|min|hours|hour|weeks|week|days|day|m|s|h|d|w)/g);
	if (!parts || parts.join("") !== compact) {
		throw new Error(`invalid duration "${input}" (use e.g. 30s, 10m, 1h30m, 2d)`);
	}
	let total = 0;
	for (const part of parts) {
		const m = DURATION_RE.exec(part);
		if (!m) throw new Error(`invalid duration "${input}"`);
		total += Number(m[1]) * UNIT_MS[m[2]];
	}
	if (total <= 0) throw new Error("duration must be positive");
	return Math.round(total);
}

export function formatDuration(ms: number): string {
	if (ms % 86_400_000 === 0) return `${ms / 86_400_000}d`;
	if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
	if (ms % 60_000 === 0) return `${ms / 60_000}m`;
	if (ms % 1000 === 0) return `${ms / 1000}s`;
	return `${ms}ms`;
}

/** Schedule aliases (daily/weekly land on 09:00 local, Monday for weekly). The Chinese aliases fire only when the spec carries no time or day of its own: a spec that names one (`每天下午3点`, `每周三`) is the clocked shape `zhClockedWords` reads, and must never fall back to the alias's 09:00. */
function normalizeScheduleAlias(input: string): string | undefined {
	const trimmed = input.trim();
	const lower = trimmed.toLowerCase();
	if (["hourly", "every hour", "once an hour"].includes(lower)) return "0 * * * *";
	if (["daily", "every day", "once a day"].includes(lower)) return "0 9 * * *";
	if (["weekly", "every week", "once a week"].includes(lower)) return "0 9 * * 1";
	const carriesTime = /[0-9０-９点分半:：]/.test(trimmed) || /每[周週][一二三四五六日天]/.test(trimmed) || trimmed.includes("工作日") || trimmed.includes("周末") || trimmed.includes("週末");
	if (carriesTime) return undefined;
	if (trimmed.includes("每小时") || trimmed.includes("每個小時")) return "0 * * * *";
	if (trimmed.includes("每天") || trimmed.includes("每日")) return "0 9 * * *";
	if (trimmed.includes("每周") || trimmed.includes("每週")) return "0 9 * * 1";
	return undefined;
}

/** A `Schedule` that came from disk or an archive really is one; anything else is refused. */
export function isValidSchedule(value: unknown): value is Schedule {
	const candidate = value as any;
	if (!candidate || typeof candidate !== "object") return false;
	if (candidate.kind === "cron") return typeof candidate.expr === "string" && isValidCronExpr(candidate.expr);
	if (candidate.kind === "every") return Number.isFinite(candidate.ms) && candidate.ms >= EVERY_MIN_MS;
	if (candidate.kind === "once") return Number.isFinite(candidate.at);
	return false;
}

function isValidCronExpr(expr: string): boolean {
	try {
		parseCron(expr);
		return true;
	} catch {
		return false;
	}
}

const WORD_DAY: Record<string, number> = {
	sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tuesday: 2, wed: 3, wednesday: 3,
	thu: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6,
};

/**
 * A clock time as `HH:MM` in the shape `scheduleWords` prints it, or in the twelve-hour words a
 * person writes (`6pm`, `9:30am`; a bare hour reads as the hour), or undefined when the hour or
 * minute is not one a clock has: the shape already matched, so a bad time is a typo to refuse,
 * not a different schedule. A bare hour with no letters is ambiguous and is no clock time here.
 */
function clockFields(hh: string, mm: string | undefined, ampm: string | undefined): { h: number; m: number } | undefined {
	const h = Number(hh);
	if (!Number.isInteger(h)) return undefined;
	const m = mm === undefined ? 0 : Number(mm);
	if (!Number.isInteger(m) || m > 59) return undefined;
	if (ampm) {
		if (h < 1 || h > 12) return undefined;
		return { h: (h % 12) + (ampm === "pm" ? 12 : 0), m };
	}
	if (mm === undefined || h > 23) return undefined;
	return { h, m };
}

/** `every minute` and `every N min(s)/minutes`: the clock-aligned step the printer means when N divides the hour, the relative every otherwise (`every 45 min` is a gap, not a clock pattern). */
function stepWords(lower: string, text: string): Schedule | undefined {
	if (lower === "every minute") return { kind: "cron", expr: "*/1 * * * *" };
	const step = /^every (\d+) (?:min|mins|minutes)$/.exec(lower);
	if (!step) return undefined;
	const n = Number(step[1]);
	if (n < 1) throw new Error(`invalid schedule "${text}": the minimum every interval is 1m`);
	if (60 % n === 0) return { kind: "cron", expr: `*/${n} * * * *` };
	return { kind: "every", ms: n * 60_000 };
}

const CLOCKED_DOW: Record<string, string> = { daily: "*", weekdays: "1-5" };

/** The day-of-week field of a clocked shape: the word's own for daily and weekdays, the named day's for weekly; undefined when the words are not the printer's. */
function clockedDow(head: string, dayWord: string | undefined): string | undefined {
	if (head === "weekly") {
		if (!dayWord) return undefined;
		const day = WORD_DAY[dayWord];
		return day === undefined ? undefined : String(day);
	}
	if (dayWord) return undefined;
	return CLOCKED_DOW[head];
}

/**
 * The watch card's sentence register (src/watch-plan.ts) said in the panel's words: `every day at
 * HH:MM` is `daily HH:MM`, `weekdays at` drops its `at`, and `every <day> at` is `weekly <day>`.
 * `daily at` is the blend of the two registers a person actually writes, and drops its `at` the
 * same way. The order keeps `every day at` ahead of the day-name rule, which would read `day` as a day.
 */
function cardRegister(lower: string): string {
	return lower
		.replace(/^every day at\s+/, "daily ")
		.replace(/^daily at\s+/, "daily ")
		.replace(/^weekdays at\s+/, "weekdays ")
		.replace(/^every ([a-z]+) at\s+/, "weekly $1 ");
}

/** `every morning at 9`, `every evening at 6:30`: the part of day is the hour's am or pm — morning is am, afternoon and evening are pm — and night is the evening word with 晚上's own rule for twelve, midnight. The words with no time name none. */
function dayPartWords(lower: string, text: string): Schedule | undefined {
	const part = /^every (morning|afternoon|evening|night) at (\d{1,2})(?::(\d{2}))?$/.exec(lower);
	if (!part) return undefined;
	const ampm = part[1] === "morning" ? "am" : "pm";
	const time = clockFields(part[2], part[3], ampm);
	if (!time) throw new Error(`invalid schedule "${text}": no such time ${part[2]}${part[3] === undefined ? "" : `:${part[3]}`}${ampm}`);
	const h = part[1] === "night" && Number(part[2]) === 12 ? 0 : time.h;
	return { kind: "cron", expr: `${time.m} ${h} * * *` };
}

/** `daily HH:MM`, `weekdays HH:MM` (bare `weekdays` lands on 09:00 like `daily`) and `weekly <Day> HH:MM`, in either the abbreviated or the full day name, and the card's sentence register of the same. */
function clockedWords(lower: string, text: string): Schedule | undefined {
	if (lower === "weekdays") return { kind: "cron", expr: "0 9 * * 1-5" };
	const clocked = /^(daily|weekdays|weekly)(?:\s+([a-z]+))?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/.exec(cardRegister(lower));
	if (!clocked) return undefined;
	const [, head, dayWord, hh, mm, ampm] = clocked;
	if (!ampm && mm === undefined) return undefined;
	const time = clockFields(hh, mm, ampm);
	if (!time) throw new Error(`invalid schedule "${text}": no such time ${hh}${mm === undefined ? "" : `:${mm}`}${ampm ?? ""}`);
	const dow = clockedDow(head, dayWord);
	if (dow === undefined) return undefined;
	return { kind: "cron", expr: `${time.m} ${time.h} * * ${dow}` };
}

const ZH_HOUR_WORD: Record<string, number> = {
	一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十一: 11, 十二: 12,
};

const ZH_DOW: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0 };
const ZH_DAY = /^(?:每[天日]|工作日|[周週]末|每[周週][一二三四五六日天]?)/;

/** The day-of-week field of a Chinese clocked shape: 每天 every day, 工作日 the weekdays, 周末 the weekend, 每周X the named day, bare 每周 the Monday the weekly alias means. */
function zhDow(word: string): string | undefined {
	if (word === "每天" || word === "每日") return "*";
	if (word === "工作日") return "1-5";
	if (word === "周末" || word === "週末") return "0,6";
	const rest = word.replace(/^每[周週]/, "");
	if (!rest) return "1";
	const day = ZH_DOW[rest];
	return day === undefined ? undefined : String(day);
}

/** The minute a Chinese clock time carries after 点: nothing is the hour, 半 the half, and a number the minute itself. */
function zhMinute(word: string): number | undefined {
	if (!word) return 0;
	if (word === "半") return 30;
	const minutes = /^(\d{1,2})\s*分?$/.exec(word);
	if (!minutes) return undefined;
	const m = Number(minutes[1]);
	return m <= 59 ? m : undefined;
}

/**
 * The hour of a Chinese clock time in the clock's own counting. The afternoon and evening words add
 * twelve to a smaller hour, as the pm letters do; 晚上12点 is the midnight the words mean, not noon.
 * A period word with an hour past twelve is no time, as `13pm` is none.
 */
function zhClockHour(hour: number, period: string | undefined): number | undefined {
	if (!period) return hour <= 23 ? hour : undefined;
	if (hour > 12) return undefined;
	if (period === "下午" || period === "中午") return hour < 12 ? hour + 12 : 12;
	if (period === "晚上") return hour === 12 ? 0 : hour + 12;
	return hour;
}

/**
 * The clock time a Chinese clocked shape carries: `18:30`, `下午3点`, `上午9点15分`, `晚上8点半`.
 * An hour or minute no clock has is undefined, and the caller refuses: a spec that named a time
 * must never keep the alias's 09:00 instead.
 */
function zhClockTime(rest: string): { h: number; m: number } | undefined {
	const plain = /^(\d{1,2}):(\d{2})$/.exec(rest);
	if (plain) return clockFields(plain[1], plain[2], undefined);
	const clocked = /^(上午|早上|早晨|凌晨|中午|下午|晚上)?\s*(\d{1,2}|十[一二]?|[一二两三四五六七八九])\s*点\s*(.*)$/.exec(rest);
	if (!clocked) return undefined;
	const hour = /^\d+$/.test(clocked[2]) ? Number(clocked[2]) : ZH_HOUR_WORD[clocked[2]];
	if (hour === undefined) return undefined;
	const minute = zhMinute(clocked[3]);
	if (minute === undefined) return undefined;
	const h = zhClockHour(hour, clocked[1]);
	return h === undefined ? undefined : { h, m: minute };
}

/**
 * The clocked shapes a Chinese speaker writes: `每天下午3点`, `工作日18:30`, `每周一上午9点`, `周末晚上8点半`.
 * The day word alone keeps the alias's 09:00; a time the words carry must parse, and a malformed one
 * throws with what was read — the loose aliases once answered 09:00 for any of these, a silent wrong time.
 */
function zhClockedWords(lower: string, text: string): Schedule | undefined {
	const day = ZH_DAY.exec(lower)?.[0];
	if (!day) return undefined;
	const dow = zhDow(day);
	if (dow === undefined) return undefined;
	const rest = lower.slice(day.length).trim();
	if (!rest) return { kind: "cron", expr: `0 9 * * ${dow}` };
	const time = zhClockTime(rest);
	if (!time) throw new Error(`invalid schedule "${text}": no such time ${rest}`);
	return { kind: "cron", expr: `${time.m} ${time.h} * * ${dow}` };
}

/** 每N分钟 / 每N(个)小时: the clock-aligned step when the step divides its cycle, as the 每小时 alias is; the relative every when it does not, since an uneven gap across the boundary is no clock pattern. */
function zhStepWords(lower: string, text: string): Schedule | undefined {
	const minutes = /^每\s*(\d+(?:\.\d+)?)\s*分钟$/.exec(lower);
	if (minutes) return zhStep(Number(minutes[1]), 60, 60_000, text, (n) => `*/${n} * * * *`);
	const hours = /^每\s*(\d+(?:\.\d+)?)\s*(?:个)?小时$/.exec(lower);
	if (hours) return zhStep(Number(hours[1]), 24, 3_600_000, text, (n) => `0 */${n} * * *`);
	const days = /^每\s*(\d+(?:\.\d+)?)\s*天$/.exec(lower);
	if (days) return zhStep(Number(days[1]), 0, 86_400_000, text, (n) => `0 9 */${n} * *`);
	const weeks = /^每\s*(\d+(?:\.\d+)?)\s*(?:个)?周$/.exec(lower);
	if (weeks) return zhStep(Number(weeks[1]), 0, 604_800_000, text, (n) => `0 9 */${n} * *`);
	return undefined;
}

function zhStep(n: number, cycle: number, unitMs: number, text: string, cron: (n: number) => string): Schedule {
	const ms = Math.round(n * unitMs);
	if (!(ms >= EVERY_MIN_MS)) throw new Error(`invalid schedule "${text}": the minimum every interval is 1m`);
	if (cycle > 0 && Number.isInteger(n) && cycle % n === 0) return { kind: "cron", expr: cron(n) };
	return { kind: "every", ms };
}

/**
 * The words `scheduleWords` prints, parsed back — a person who copies the Loops panel's
 * `weekdays 09:00` or answers in the panel's own words types a schedule that parses. A time the
 * clock does not have throws, because the words matched: anything else returns undefined and the
 * caller's other forms decide.
 */
function parseScheduleWords(text: string): Schedule | undefined {
	const lower = text.trim().toLowerCase();
	return zhClockedWords(lower, text) ?? stepWords(lower, text) ?? dayPartWords(lower, text) ?? clockedWords(lower, text) ?? zhStepWords(lower, text);
}

/**
 * The panel's own once words, "once 2026-09-08 18:00" — a person copying them back, or writing
 * "at 2026-09-08 18:00" by hand, reads the same local wall-clock time. Fields are ranged by hand
 * because new Date() normalizes an overflow instead of refusing it; undefined when the tokens
 * are not the shape at all, so the caller's error can list what the schedule accepts.
 */
function spacedLocalTime(date: string, clock: string, spec: string): number | undefined {
	const local = /^([12]\d{3})-(\d{2})-(\d{2})$/.exec(date);
	const time = /^(\d{1,2}):(\d{2})$/.exec(clock);
	if (!local || !time) return undefined;
	const [, y, mo, d] = local.map(Number);
	const hh = Number(time[1]);
	const mm = Number(time[2]);
	const daysIn = new Date(y, mo, 0).getDate();
	if (mo >= 1 && mo <= 12 && d >= 1 && d <= daysIn && hh <= 23 && mm <= 59) return new Date(y, mo - 1, d, hh, mm).getTime();
	throw new Error(`invalid schedule "${spec}": no such local time ${date} ${clock}`);
}

/**
 * The clock a bare one-shot carries: `6pm`, `6:30pm`, `18:30`. Minutes or a meridiem must disambiguate
 * it, so `at 6` is not a shape at all. It reads as the next local occurrence — today's when the hour
 * is still ahead, tomorrow's once it has passed — never a silent guess: the added job echoes its
 * resolved `once <date> <time>`, and which day is the whole of what a one-shot means.
 */
function bareClockTime(word: string, spec: string, now: number): number | undefined {
	const clocked = /^(\d{1,2})(?::(\d{2}))?([ap]m)$/i.exec(word);
	const plain = /^(\d{1,2}):(\d{2})$/.exec(word);
	if (!clocked && !plain) return undefined;
	const h = Number((clocked ?? plain)![1]);
	const m = Number((clocked ?? plain)![2] ?? 0);
	const meridiem = clocked?.[3]?.toLowerCase();
	if ((meridiem ? h < 1 || h > 12 : h > 23) || m > 59) throw new Error(`invalid schedule "${spec}": no such time ${word}`);
	const hour = meridiem ? (h % 12) + (meridiem === "pm" ? 12 : 0) : h;
	const at = new Date(now);
	const today = new Date(at.getFullYear(), at.getMonth(), at.getDate(), hour, m);
	if (today.getTime() > now) return today.getTime();
	// The date constructor, not a millisecond addition: a day added across a DST boundary is still
	// the same wall-clock hour, which is what the person wrote.
	return new Date(at.getFullYear(), at.getMonth(), at.getDate() + 1, hour, m).getTime();
}

/** The one-shot token shapes: "at <ISO>" exactly, "at <clock>" as the next local occurrence, or "once"/"at" with a spaced local date-time. */
function onceTokens(head: string, tokens: string[], spec: string, now: number): number | undefined {
	if (head === "at" && tokens.length === 2) {
		const bare = bareClockTime(tokens[1], spec, now);
		if (bare !== undefined) return bare;
		// A bare date is a valid timestamp to JavaScript — midnight UTC, per the standard — and a trap
		// to anyone writing a reminder: noon in one zone, eight in the morning in another, never what
		// "at 2026-09-08" reads as. Refusing it costs nothing: the instant is still writable in full.
		if (/^\d{4}-\d{2}-\d{2}$/.test(tokens[1])) throw new Error(`invalid timestamp "${tokens[1]}": a date with no time reads as midnight UTC, not local — write the time you mean, e.g. ${tokens[1]}T18:00`);
		// Date.parse reads a bare number as a month or a year in 2001 — `at 6` is June 1st, 2001, a
		// moment long past and never meant. Anything that is not the dated ISO shape is refused with
		// how to write it, the same refusal the bare date gets.
		if (!/^\d{4}-\d{2}-\d{2}T/.test(tokens[1])) throw new Error(`invalid timestamp "${tokens[1]}" (use ISO 8601, e.g. 2026-09-08T18:00, or a clock, e.g. at 6pm)`);
		const at = Date.parse(tokens[1]);
		if (Number.isNaN(at)) throw new Error(`invalid timestamp "${tokens[1]}" (use ISO 8601, e.g. 2026-09-08T18:00)`);
		return at;
	}
	if (tokens.length === 3) return spacedLocalTime(tokens[1], tokens[2], spec);
	return undefined;
}

/** The token forms: `every <dur>`, `in <dur>`, `at <ISO time>` and the bare 5-field cron expression. Throws with a human-readable message. */
function parseScheduleTokens(spec: string, now: number): Schedule {
	const text = spec.trim();
	const tokens = text.split(/\s+/);
	const head = tokens[0]?.toLowerCase();
	if ((head === "every" || head === "in") && tokens.length >= 2) {
		const ms = parseDuration(tokens.slice(1).join(" "));
		if (head === "in") return { kind: "once", at: now + ms };
		if (ms < EVERY_MIN_MS) throw new Error(`invalid schedule "${spec}": the minimum every interval is 1m`);
		return { kind: "every", ms };
	}
	if ((head === "at" || head === "once") && tokens.length <= 3) {
		const once = onceTokens(head, tokens, spec, now);
		if (once !== undefined) return { kind: "once", at: once };
	}
	if (tokens.length === 5) {
		parseCron(text); // validate
		return { kind: "cron", expr: tokens.join(" ") };
	}
	throw new Error(
		`invalid schedule "${spec}": provide a 5-field cron expression, an alias (hourly / daily / 每小时), clocked words ("daily 18:30", "every day at 9am", "每天下午3点"), "every 30m", "in 10m" or "at <ISO time>"`,
	);
}

// These forms mark where an unquoted schedule ends in a command. Leave range checks to parseSchedule.
// An invalid time must reach the parser whole. A shorter alias can select a different hour.
const clockStart = /^(?:daily|weekdays|weekly(?: [a-z]+)?|every day|(?:at|once) \d{4}-\d{2}-\d{2}) /;
const clockTime = /[\d０-９]+(?:[:：]\S*(?: [ap]m)?| ?[ap]m)(?= |$)/;
const zhPeriod = /(?:上午|早上|早晨|凌晨|中午|下午|晚上)? ?/;
const zhTime = /[\d０-９一二两三四五六七八九十]+ ?点(?: ?半| ?[\d０-９]+ ?分|[\d０-９]+)?(?= |$)/;
const scheduleStarts = [
	durationStart,
	/^once (?:an hour|a day|a week)(?= |$)/,
	/^(?:every [a-z]+|weekdays|daily) at [\d０-９]+\S*(?: [ap]m(?= |$))?/,
	new RegExp(clockStart.source + clockTime.source),
	/^每 ?\d+(?:\.\d+)? ?(?:分钟|个?小时|天|个?周)(?= |$)/,
	new RegExp(`${ZH_DAY.source} ?${zhPeriod.source}(?:${clockTime.source}|${zhTime.source})`),
];

export function scheduleWordCount(words: string): number {
	const lower = words.toLowerCase();
	for (const start of scheduleStarts) {
		const match = start.exec(lower);
		if (match) return match[0].split(" ").length;
	}
	const head = lower.split(" ", 1)[0];
	if (["every", "in", "at"].includes(head)) return 2;
	if (normalizeScheduleAlias(head) || head === "weekdays" || head.startsWith("每") || ZH_DAY.test(head)) return 1;
	return 5;
}

/** Parse a schedule spec. Throws with a human-readable message. */
export function parseSchedule(spec: string, now: number = Date.now()): Schedule {
	const text = spec.trim();
	if (!text) throw new Error("empty schedule");
	const lower = text.toLowerCase();
	if (ALIASES[lower]) return { kind: "cron", expr: ALIASES[lower] };
	const alias = normalizeScheduleAlias(text);
	if (alias) return { kind: "cron", expr: alias };
	const words = parseScheduleWords(text);
	if (words) return words;
	return parseScheduleTokens(text, now);
}

export function formatSchedule(schedule: Schedule): string {
	switch (schedule.kind) {
		case "cron":
			return schedule.expr;
		case "every":
			return `every ${formatDuration(schedule.ms)}`;
		case "once":
			return `once ${formatLocal(schedule.at)}`;
	}
}

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/**
 * The words for a clock-aligned minute step, "every 15 min" for a fifteen — the glanceable fact —
 * but only when the step divides the hour: one that does not fires at uneven gaps across the hour
 * boundary, and no short words are honest for it. Not `every 15m`, the relative-every line.
 */
function minuteStepWords(m: string): string | undefined {
	const step = /^\*\/(\d+)$/.exec(m);
	if (!step) return undefined;
	const n = Number(step[1]);
	if (60 % n !== 0) return undefined;
	return n === 1 ? "every minute" : `every ${n} min`;
}

/**
 * A schedule as the page's Loops pane says it: the common cron shapes in words (`every hour`,
 * `daily 09:00`, `weekdays 09:00`, `weekly Mon 09:00`), anything else as `formatSchedule` says it.
 * A person who typed "daily" reads that back, not `0 9 * * *`.
 */
export function scheduleWords(schedule: Schedule): string {
	if (schedule.kind !== "cron") return formatSchedule(schedule);
	const [m, h, dom, mon, dow, ...rest] = schedule.expr.trim().split(/\s+/);
	if (rest.length || dom !== "*" || mon !== "*") return schedule.expr;
	if (m === "0" && h === "*" && dow === "*") return "every hour";
	if (h === "*" && dow === "*") {
		const step = minuteStepWords(m);
		if (step) return step;
	}
	if (!/^\d{1,2}$/.test(m) || !/^\d{1,2}$/.test(h)) return schedule.expr;
	const at = `${h.padStart(2, "0")}:${m.padStart(2, "0")}`;
	if (dow === "*") return `daily ${at}`;
	if (dow === "1-5") return `weekdays ${at}`;
	if (/^[0-7]$/.test(dow)) return `weekly ${DAY_NAMES[Number(dow)]} ${at}`;
	return schedule.expr;
}

/**
 * The machine's offset from UTC at that instant, as `+08:00`.
 *
 * Everything a person is shown is in this machine's timezone, which is the same one the cron
 * expressions are matched in — so the offset is not needed on every line. It is needed wherever a
 * timestamp travels away from the screen that explains it: into a sub-agent's prompt, most of all,
 * where a model is asked to reason about how long ago something happened.
 */
export function localOffset(ts: number): string {
	const minutes = -new Date(ts).getTimezoneOffset();
	const sign = minutes < 0 ? "-" : "+";
	const abs = Math.abs(minutes);
	return `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

/**
 * A timestamp as pi-loops records them: this machine's clock, carrying the offset that makes it an
 * instant rather than a reading.
 *
 * `2026-09-11T20:37:59.405+08:00` — the same moment `toISOString()` would have written as
 * `12:37:59.405Z`, and any parser that took one takes the other. The difference is what a person
 * sees when they open `runs.jsonl` or a log: the hour they were at their desk, rather than an hour
 * they have to convert. Cron expressions are matched against this machine's clock, `/cron` and
 * `/inbox` print it, and the files now agree with both.
 *
 * Not used for file names, where `+` and `:` are somebody else's problem, and not for pi's own
 * session headers, which are pi's format to decide.
 */
export function stamp(ms: number = Date.now()): string {
	const shifted = ms - new Date(ms).getTimezoneOffset() * 60_000;
	return `${new Date(shifted).toISOString().slice(0, -1)}${localOffset(ms)}`; // the one stamp built from UTC: this is stamp() itself
}

/** Whether `value` is a time `Date.parse` reads, as a stored stamp must be. */
export function validStamp(value: unknown): value is string { return typeof value === "string" && Number.isFinite(Date.parse(value)); }

/** A local timestamp that says which zone it is in, for anywhere the surrounding screen does not. */
export function formatLocalZoned(ts: number): string {
	return `${formatLocal(ts)} ${localOffset(ts)}`;
}

export function formatLocal(ts: number): string {
	const d = new Date(ts);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}


export interface CronFields {
	minutes: Set<number>;
	hours: Set<number>;
	days: Set<number>;
	months: Set<number>;
	dows: Set<number>;
	/** true when the day-of-month field is "*" (crontab OR semantics for dom/dow) */
	anyDay: boolean;
	anyDow: boolean;
}

export function parseCron(expr: string): CronFields {
	const parts = expr.trim().split(/\s+/);
	if (parts.length !== 5) throw new Error("cron schedule must have 5 fields: minute hour day-of-month month day-of-week");
	const [min, hour, dom, mon, dow] = parts;
	return {
		minutes: parseField(min, 0, 59, null),
		hours: parseField(hour, 0, 23, null),
		days: parseField(dom, 1, 31, null),
		months: parseField(mon, 1, 12, MONTH_NAMES),
		dows: normalizeDow(parseField(dow, 0, 7, DOW_NAMES)),
		anyDay: dom === "*",
		anyDow: dow === "*",
	};
}

function normalizeDow(set: Set<number>): Set<number> {
	if (set.has(7)) {
		set.delete(7);
		set.add(0);
	}
	return set;
}

/** The step of one list item: 1 without one, else the number, which must be at least 1. */
function stepOf(stepPart: string | undefined, field: string): number {
	if (stepPart !== undefined && !/^\d+$/.test(stepPart)) throw new Error(`invalid cron field \`${field}\`: bad step`);
	const step = stepPart === undefined ? 1 : Number(stepPart);
	if (step < 1) throw new Error(`invalid cron field \`${field}\`: step must be at least 1`);
	return step;
}

/** The ends of one list item's range: the whole field for `*`, both ends of `a-b`, or one value, which a step widens to the field's end. */
function rangeOf(rangePart: string, stepPart: string | undefined, field: string, min: number, max: number, names: string[] | null): [number, number] {
	if (rangePart === "*") return [min, max];
	if (rangePart.includes("-")) {
		const [a, b] = rangePart.split("-");
		const lo = parseNumber(a, field, min, max, names);
		const hi = parseNumber(b, field, min, max, names);
		if (lo > hi) throw new Error(`invalid cron field \`${field}\`: range start exceeds end`);
		return [lo, hi];
	}
	const lo = parseNumber(rangePart, field, min, max, names);
	return [lo, stepPart === undefined ? lo : max];
}

function parseField(field: string, min: number, max: number, names: string[] | null): Set<number> {
	const out = new Set<number>();
	for (const item of field.split(",")) {
		if (!item) throw new Error(`invalid cron field \`${field}\`: empty list item`);
		const [rangePart, stepPart] = item.split("/");
		const step = stepOf(stepPart, field);
		const [lo, hi] = rangeOf(rangePart, stepPart, field, min, max, names);
		for (let v = lo; v <= hi; v += step) out.add(v);
	}
	if (out.size === 0) throw new Error(`invalid cron field \`${field}\`: no values`);
	return out;
}

function parseNumber(raw: string, field: string, min: number, max: number, names: string[] | null): number {
	let n: number;
	if (/^\d+$/.test(raw)) n = Number(raw);
	else if (names) {
		const idx = names.indexOf(raw.toLowerCase().slice(0, 3));
		if (idx < 0) throw new Error(`invalid cron field \`${field}\`: unknown name "${raw}"`);
		n = names === MONTH_NAMES ? idx + 1 : idx;
	} else throw new Error(`invalid cron field \`${field}\`: invalid value "${raw}"`);
	if (n < min || n > max) throw new Error(`invalid cron field \`${field}\`: value ${n} out of range ${min}-${max}`);
	return n;
}

/**
 * Whether the date fields (day-of-month, month, day-of-week) can match this calendar day at all,
 * ignoring the time of day. Vixie cron: when both dom and dow are restricted, either matching is
 * enough.
 *
 * One rule, called from two places, because the scans below skip whole days on the strength of it —
 * "this day cannot match, jump to midnight" is only sound while it says exactly what `cronMatches`
 * says, and it was a second copy free to drift. ("0 0 30 2 *" parses and never matches, and walking
 * five years of it one minute at a time cost ~300ms of the scheduler's tick, every 30 seconds.)
 */
function dayMatches(fields: CronFields, when: Date): boolean {
	if (!fields.months.has(when.getMonth() + 1)) return false;
	const dayOk = fields.days.has(when.getDate());
	const dowOk = fields.dows.has(when.getDay());
	if (!fields.anyDay && !fields.anyDow) return dayOk || dowOk;
	return dayOk && dowOk;
}

export function cronMatches(fields: CronFields, when: Date): boolean {
	if (!fields.minutes.has(when.getMinutes())) return false;
	if (!fields.hours.has(when.getHours())) return false;
	return dayMatches(fields, when);
}

const MINUTE = 60_000;
/** Five years: past this a cron expression is treated as never matching. */
const MAX_LOOKAHEAD_MS = 5 * 366 * 86_400_000;
/** 400 days: a job offline longer than this owes nothing. */
const MAX_LOOKBACK_MS = 400 * 86_400_000;

function floorMinute(ts: number): number {
	const d = new Date(ts);
	d.setSeconds(0, 0);
	return d.getTime();
}

/**
 * Local midnight of the day after `d`. Floored twice on purpose: in a zone whose DST jump is at
 * midnight there is no 00:00 on the transition day, so the first floor lands on 01:00 and carrying
 * that reading into the next day would skip its first hour — and a match in it.
 */
function nextMidnight(d: Date): number {
	const n = new Date(d);
	n.setHours(0, 0, 0, 0);
	n.setDate(n.getDate() + 1);
	n.setHours(0, 0, 0, 0);
	return n.getTime();
}

/** The last minute before local midnight of `d`'s day. */
function lastMinuteBefore(d: Date): number {
	const n = new Date(d);
	n.setHours(0, 0, 0, 0);
	return n.getTime() - MINUTE;
}

/** First cron match strictly after `after` (minute resolution). */
export function cronNextAfter(fields: CronFields, after: number): number | undefined {
	let t = floorMinute(after) + MINUTE;
	const limit = after + MAX_LOOKAHEAD_MS;
	while (t <= limit) {
		const when = new Date(t);
		if (!dayMatches(fields, when)) {
			t = nextMidnight(when);
			continue;
		}
		if (cronMatches(fields, when)) return t;
		t += MINUTE;
	}
	return undefined;
}

/** Latest cron match at or before `now` and strictly after `since`. */
export function cronLatestBetween(fields: CronFields, since: number, now: number): number | undefined {
	let t = floorMinute(now);
	const floor = Math.max(since, now - MAX_LOOKBACK_MS);
	while (t > floor) {
		const when = new Date(t);
		if (!dayMatches(fields, when)) {
			t = lastMinuteBefore(when);
			continue;
		}
		if (cronMatches(fields, when)) return t;
		t -= MINUTE;
	}
	return undefined;
}


export interface DueInput {
	schedule: Schedule;
	createdAt: number;
	/** The last slot the schedule fired or owes. */
	due?: number;
	/** When the last run started. */
	fired?: number;
}

/**
 * A stamp from the future (a wrong clock later corrected by NTP, a restored VM snapshot, a synced
 * $HOME whose other machine was ahead) is not evidence about the past: every `since > now`
 * comparison would skip forever, so the job never fires again while `/cron` still renders a next
 * run. Discard it and fall back to whatever the caller uses when there is no stamp at all.
 */
export function clampFuture(stamp: number | undefined, now: number, slackMs = 60_000): number | undefined {
	if (stamp === undefined || !Number.isFinite(stamp)) return undefined;
	return stamp > now + slackMs ? undefined : stamp;
}

/**
 * The single due time this job owes as of `now`, or undefined.
 * Missed ticks collapse into one (the latest), so a daily job that was offline
 * for a week comes back owing exactly one run.
 */
export function computeDue(rawInput: DueInput, now: number): number | undefined {
	// Every stamp here comes off disk and may predate a clock correction. A future `due` or
	// `fired` is simply not evidence about the past, so it is dropped. A future `createdAt`
	// cannot be dropped (it is the fallback), and clamping it to `now` on every call would keep the
	// job permanently "just created" until the real clock caught up — so it is treated as a day old,
	// which makes the job due once and then run from its own real stamps.
	const createdAt = clampFuture(rawInput.createdAt, now) ?? now - 86_400_000;
	const input: DueInput = {
		...rawInput,
		createdAt,
		due: clampFuture(rawInput.due, now),
		fired: clampFuture(rawInput.fired, now),
	};
	const { schedule } = input;
	switch (schedule.kind) {
		case "cron": {
			const since = input.due ?? input.createdAt;
			return cronLatestBetween(parseCron(schedule.expr), since, now);
		}
		case "every": {
			const base = input.fired ?? input.createdAt;
			if (now - base < schedule.ms) return undefined;
			const k = Math.floor((now - base) / schedule.ms);
			return base + k * schedule.ms;
		}
		case "once": {
			// A one-shot owes exactly one slot, and the slot is spent as soon as the scheduler acted
			// on it — fired, or declined because catch-up was off. Rolling both stamps back (a crashed
			// run, or the single retry a failed one-shot gets) makes it owed again.
			// The *raw* stamps are what count here, not the clamped ones: a stamp from the future is
			// no use for arithmetic, but it is still proof the scheduler acted, and discarding it
			// would make a one-shot that already ran come due a second time.
			if (rawInput.fired !== undefined || rawInput.due !== undefined) return undefined;
			return schedule.at <= now ? schedule.at : undefined;
		}
	}
}

/** Next planned run after `now`, for display. */
export function computeNext(input: DueInput, now: number): number | undefined {
	const { schedule } = input;
	switch (schedule.kind) {
		case "cron":
			return cronNextAfter(parseCron(schedule.expr), now);
		case "every": {
			// The first step after now, counted from the base. Worked out, not walked: a base far in
			// the past (a hand-edited `createdAt`) is as cheap as one a minute ago.
			const base = input.fired ?? input.createdAt;
			return base + schedule.ms * Math.max(1, Math.floor((now - base) / schedule.ms) + 1);
		}
		case "once":
			return input.fired === undefined && schedule.at > now ? schedule.at : undefined;
	}
}

/**
 * The last time that has a stamp: a day before the last millisecond a `Date` can hold, because
 * `stamp` moves a time by the local zone's offset before it writes it.
 */
const LAST_STAMP_MS = 8.64e15 - 86_400_000;

/**
 * The first time after `now` that a job's schedule names, as a stamp, or undefined: its schedule
 * is unusable, an `every` job has no usable time to count from, the time is past the last one
 * that has a stamp, or it is a one-shot that has fired or whose time has passed. It takes a job's
 * schedule and creation as `jobs.json` holds them and its last fire (`fired`) as the lists show it,
 * and uses the clock's evaluator (`computeNext`), so a reader of that file needs no file in between. It does not look at `enabled`, and it does not say whether a run
 * is due now: those are the caller's questions (`nextRunOf` in src/job-edit.ts answers the second).
 */
export function nextRunStamp(job: NextRunOf, now: number): string | undefined {
	const at = nextRunAt(job, now);
	return at === undefined ? undefined : stamp(at);
}

/** What the next scheduled run is read from: a job as `jobs.json` holds it, its last fire, and the quiet a loop asked for (`wake_me`). */
export interface NextRunOf { readonly schedule?: unknown; readonly createdAt?: unknown; readonly fired?: unknown; readonly quietUntil?: unknown }

/**
 * The next scheduled run, as the tick takes it (`decideTick`): the first slot after `now` counted
 * from the last fire, and the first at or after `quietUntil` while that is ahead, because the tick
 * skips every slot before it. `/cron`, the page and `wake_me`'s reply all read this one function.
 */
export function nextRunAt(job: NextRunOf, now: number): number | undefined {
	if (!isValidSchedule(job.schedule)) return undefined;
	const createdAt = typeof job.createdAt === "string" ? Date.parse(job.createdAt) : NaN;
	const fired = typeof job.fired === "string" ? Date.parse(job.fired) : NaN;
	const quiet = typeof job.quietUntil === "string" ? Date.parse(job.quietUntil) : NaN;
	const after = Number.isFinite(quiet) && quiet > now ? quiet - 1 : now;
	const at = computeNext({ schedule: job.schedule, createdAt, fired: Number.isFinite(fired) ? fired : undefined }, after);
	return at === undefined || !Number.isFinite(at) || Math.abs(at) > LAST_STAMP_MS ? undefined : at;
}
