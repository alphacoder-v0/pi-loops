import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { errorText, providerErrorText } from "../src/error-text.ts";

test("[error-text] a caught error's message when it has one, an Error's or a plain object's; anything else as String() makes it", () => {
	assert.equal(errorText(new Error("disk full")), "disk full");
	assert.equal(errorText({ message: "rate limited" }), "rate limited", "a library's plain object says its message, not [object Object]");
	assert.equal(errorText({ code: 7 }), "[object Object]");
	assert.equal(errorText("no such job"), "no such job");
	assert.equal(errorText(42), "42");
	assert.equal(errorText(null), "null");
	assert.equal(errorText(undefined), "undefined");
});

test("[error-text] src/ reads a caught error's text one way: no inline `e instanceof Error ? e.message : String(e)`, `(e as Error).message`, `e?.message ?? e` or `e?.message ?? String(e)`", () => {
	const dir = path.join(process.cwd(), "src");
	const forms = [/\b(\w+) instanceof Error \? \1\.message : String\(\1\)/, /\(\w+ as Error\)\.message/, /\b(\w+)\?\.message \?\? (\1|String\(\1\))\b/];
	const found = fs.readdirSync(dir).filter((f) => f.endsWith(".ts") && f !== "error-text.ts").filter((f) => {
		const text = fs.readFileSync(path.join(dir, f), "utf8");
		return forms.some((form) => form.test(text));
	});
	assert.deepEqual(found, [], "use errorText from src/error-text.ts");
});

test("[provider-error] a provider's error envelope is said as its sentence: the message out of the JSON, the status kept, a web page or an empty body in words, anything else as it came (#444)", () => {
	assert.equal(providerErrorText('500: {"message":"upstream provider overloaded: retry later","type":"server_error"}'), "500: upstream provider overloaded: retry later");
	assert.equal(providerErrorText('400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long"}}'), "400: prompt is too long", "a nested error.message");
	assert.equal(providerErrorText('429 {"error":"rate limited"}'), "429: rate limited", "an error that is a string");
	assert.equal(providerErrorText('{"message":"no status here"}'), "no status here");
	assert.equal(providerErrorText("502 <html><head><title>Bad Gateway</title></head><body>…</body></html>"), "502: the provider answered with a web page, not a message");
	assert.equal(providerErrorText("503: "), "503 from the provider, with no message");
	assert.equal(providerErrorText('500 {"type":"server_error"}'), '500 {"type":"server_error"}', "JSON with no message is left as it came");
	assert.equal(providerErrorText('500 {"message":'), '500 {"message":', "JSON that does not parse is left as it came");
	assert.equal(providerErrorText("429 rate limit exceeded"), "429 rate limit exceeded", "a sentence already is one");
	assert.equal(providerErrorText("timed out after 60s"), "timed out after 60s");
});
