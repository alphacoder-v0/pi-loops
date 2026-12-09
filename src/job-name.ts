
const SKIP = new Set("a an the and or but of to in on at by for with from as is are be it its this that these those if when then than so me my i you your we our please".split(" "));
const WORDS = 3;
const WORD_CHARS = 12;
const CJK_RUNS = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]+/g;

export function jobNameFrom(text: string, taken: ReadonlyArray<{ name?: string }>): string {
	const normalized = text.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();
	const words = normalized
		.split(/[^a-z0-9]+/)
		.filter((w) => w && !SKIP.has(w))
		.slice(0, WORDS)
		.map((w) => w.slice(0, WORD_CHARS));
	const cjk = (text.match(CJK_RUNS) ?? []).slice(0, WORDS).map((w) => w.slice(0, WORD_CHARS));
	const base = words.join("-") || cjk.join("-") || "loop";
	const names = new Set(taken.map((j) => j.name));
	if (!names.has(base)) return base;
	let n = 2;
	while (names.has(`${base}-${n}`)) n++;
	return `${base}-${n}`;
}
