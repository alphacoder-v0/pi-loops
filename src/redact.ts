const REDACTORS: Array<[string, RegExp]> = [
	["openai_anthropic_key", /sk-[A-Za-z0-9_-]{20,}/g],
	["aws_access_key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
	["github_token", /\bgh[ousp]_[A-Za-z0-9]{30,}\b/g],
	["github_fine_grained", /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g],
	["slack_token", /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g],
	["google_api_key", /\bAIza[0-9A-Za-z_-]{35}\b/g],
	["bearer_token", /Bearer\s+[A-Za-z0-9._\-]{16,}/g],
	["login_url", /https?:\/\/[^\s]+\/login\?[^\s]+/g],
	["callback_url", /http:\/\/127\.0\.0\.1:[0-9]+\/callback(?:\?[^\s]+)?/g],
	["jwt", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g],
	["url_credentials", /(https?:\/\/)[^\s/:@]+:[^\s/@]+@/g],
	["env_assignment", /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|APIKEY)[A-Z0-9_]*)=(['"]?)[^\s'"]{8,}\2/g],
	["stripe_key", /\b[sprk]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g],
	["private_key_block", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g],
	["keyed_value", /\b([A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|apikey|credential)[A-Za-z0-9_.-]*)("|')?(\s*[:=]\s*)("|')?(?!\[REDACTED:)([^\s"',]{8,})\4?/gi],
];

export function redact(input: string): string {
	let out = input;
	for (const [label, re] of REDACTORS) {
		re.lastIndex = 0;
		out = out.replace(re, (match, ...groups) => {
			if (label === "url_credentials") return `${groups[0]}[REDACTED:${label}]@`;
			if (label === "env_assignment") return `${groups[0]}=[REDACTED:${label}]`;
			if (label === "keyed_value") {
				const [name, nameQuote, separator, valueQuote] = groups as [string, string | undefined, string, string | undefined];
				const q = valueQuote ?? "";
				return `${name}${nameQuote ?? ""}${separator}${q}[REDACTED:${label}]${q}`;
			}
			return `[REDACTED:${label}]`;
		});
	}
	return out;
}

const UNSHOWN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

export function plainLine(text: string): string {
	return text.replace(UNSHOWN, " ");
}

export function fitChars(text: string, max: number): string {
	const chars = Array.from(text);
	return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

export function firstChars(text: string, max: number): string {
	const chars = Array.from(text);
	return chars.length <= max ? text : chars.slice(0, max).join("");
}

export function capRedacted(input: string, maxChars: number): string {
	const chars = Array.from(redact(input));
	return chars.length > maxChars ? `${chars.slice(0, maxChars).join("")}…` : chars.join("");
}

export function previewRedacted(input: string, maxChars: number): string {
	const chars = Array.from(redact(input).replace(/\s+/g, " ").trim());
	return chars.length > maxChars ? `${chars.slice(0, maxChars).join("")}…` : chars.join("");
}

export function screenText(text: string): string {
	return text
		.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
		.replace(/\u001b\[[0-9;?]*[ -\/]*[@-~]/g, "")
		.replace(/\u001b[@-_]?/g, "")
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\u3164\ufe00-\ufe0d\ufeff\uffa0\u{e0000}-\u{e007f}]/gu, "");
}

export function cardText(text: string): string {
	return redact(screenText(text)).replace(/\s+/g, " ");
}
