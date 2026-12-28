import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

const FAKE_MODEL = fileURLToPath(new URL("./downstream/fake-model.mjs", import.meta.url));

export async function standIn(root: string, script: Array<{ match: string; tool: string; args: unknown }>) {
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	const requests = path.join(root, "requests.jsonl");
	const portFile = path.join(root, "port");
	const fake = spawn(process.execPath, [FAKE_MODEL, portFile], {
		env: {
			...process.env, FAKE_MODEL_REPLY: "done for now", FAKE_MODEL_LOG: requests,
			FAKE_MODEL_TOOL_SCRIPT: JSON.stringify(script),
		},
		stdio: "ignore",
	});
	for (let i = 0; i < 200; i++) {
		if (fs.existsSync(portFile) && fs.readFileSync(portFile, "utf8").trim()) break;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	const port = fs.readFileSync(portFile, "utf8").trim();
	const provider = {
		baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "fake",
		models: [{ id: "fake-model" }],
	};
	const modelsPath = path.join(agentDir, "models.json");
	fs.writeFileSync(modelsPath, JSON.stringify({ providers: { fake: provider } }));
	const modelRuntime = await ModelRuntime.create({ authPath: path.join(agentDir, "auth.json"), modelsPath });
	const model = modelRuntime.getModel("fake", "fake-model");
	assert.ok(model, "the stand-in model is registered");
	return { agentDir, requests, fake, modelRuntime, model };
}
