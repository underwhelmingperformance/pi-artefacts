import assert from "node:assert/strict";

import type { AgentSession, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

import { dataFields } from "../../src/domain/input-errors.ts";
import { readGuidance } from "../../src/pi/artefact-tool-schema.ts";
import { registerArtefactTool } from "../../src/pi/artefact-tool.ts";
import { loadSdkPublicExport } from "./artefact-tool-fixture.ts";

type Stream = Awaited<ReturnType<AgentSession["agent"]["streamFunction"]>>;
interface ControlledTransport {
	readonly beta: {
		readonly messages: { readonly create: (params: unknown) => { readonly asResponse: () => Promise<Response> } };
	};
}
function hasStream(value: unknown): value is {
	readonly stream: (
		model: unknown,
		context: unknown,
		options: {
			readonly client: ControlledTransport;
			readonly env: Readonly<Record<string, never>>;
			readonly cacheRetention: "none";
		},
	) => Stream;
} {
	return typeof value === "object" && value !== null && "stream" in value && typeof value.stream === "function";
}

function response(): Response {
	return new Response(
		`event: message_start\ndata: {"type":"message_start","message":{"id":"controlled","type":"message","role":"assistant","model":"claude-3-5-haiku-latest","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":0,"output_tokens":0}}}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":0}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`,
		{ headers: { "content-type": "text/event-stream" } },
	);
}

function unexpectedExecution(): never {
	throw new Error("Request construction must not execute the tool");
}

describe("artefact tool Anthropic request", () => {
	it("advertises every implemented root argument in the released ordinary non-strict provider request", async () => {
		const state: { definition?: Pick<ToolDefinition, "name" | "description" | "parameters"> } = {};
		registerArtefactTool(
			{
				registerTool: (definition) => {
					state.definition = definition;
				},
			},
			{ resolve: unexpectedExecution, answer: unexpectedExecution, check: unexpectedExecution },
		);
		const { definition } = state;
		assert.ok(definition !== undefined);
		const api = await loadSdkPublicExport("@earendil-works/pi-ai", "./api/*", "anthropic-messages");
		assert.ok(hasStream(api));
		const requests: unknown[] = [];
		const client: ControlledTransport = {
			beta: {
				messages: {
					create: (params) => {
						requests.push(params);
						return { asResponse: () => Promise.resolve(response()) };
					},
				},
			},
		};
		const stream = api.stream(
			{
				id: "claude-3-5-haiku-latest",
				name: "Controlled Anthropic",
				api: "anthropic-messages",
				provider: "anthropic",
				baseUrl: "https://not-used.invalid",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200_000,
				maxTokens: 1024,
			},
			{
				messages: [
					{
						role: "system",
						content: [],
						timestamp: 1,
						toolsAdded: [
							{ name: definition.name, description: definition.description, parameters: definition.parameters },
						],
					},
					{ role: "user", content: [{ type: "text", text: "Create an HTML draft" }], timestamp: 1 },
				],
			},
			{ client, env: {}, cacheRetention: "none" },
		);
		const result = await stream.result();
		expect({ stopReason: result.stopReason, requests: requests.length }).toStrictEqual({
			stopReason: "stop",
			requests: 1,
		});
		const tools = dataFields(requests[0]).get("tools");
		assert.ok(Array.isArray(tools));
		const tool = dataFields(tools[0]);
		const schema = dataFields(tool.get("input_schema"));
		const properties = dataFields(schema.get("properties"));
		expect({
			name: tool.get("name"),
			strict: tool.get("strict"),
			type: schema.get("type"),
			required: schema.get("required"),
			properties: [...properties.keys()].toSorted(),
		}).toStrictEqual({
			name: "artefact",
			strict: undefined,
			type: "object",
			required: ["action"],
			properties: [
				"action",
				"annotationId",
				"app_data",
				"artefactId",
				"base_version",
				"batchId",
				"bindingId",
				"content",
				"cursor",
				"description",
				"expectedBindingGeneration",
				"format",
				"launch",
				"limit",
				"limitBytes",
				"mode",
				"operation_id",
				"paths",
				"query",
				"ref",
				"scope",
				"scroll",
				"source",
				"status",
				"target",
				"text",
				"title",
				"versionDescription",
				"viewer",
			],
		});
		expect({
			action: properties.get("action"),
			appData: properties.get("app_data"),
			content: properties.get("content"),
			artefactId: properties.get("artefactId"),
			scope: properties.get("scope"),
			scroll: properties.get("scroll"),
			query: properties.get("query"),
			cursor: properties.get("cursor"),
			limit: properties.get("limit"),
			viewer: properties.get("viewer"),
			launch: properties.get("launch"),
		}).toStrictEqual({
			action: {
				enum: [
					"create",
					"attach",
					"checkout",
					"publish",
					"answer",
					"check",
					"read",
					"open",
					"bindings",
					"operations",
					"operation",
					"reconcile",
					"versions",
					"list",
				],
			},
			appData: { enum: [true, false] },
			content: {
				enum: ["text", "all", "base64"],
				description: readGuidance,
			},
			artefactId: {
				type: "string",
				maxLength: 64,
				pattern: "^artefact_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
			},
			scope: { enum: ["session", "workspace", "global"] },
			scroll: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
			query: { type: "string", maxLength: 1024 },
			cursor: { type: "string", maxLength: 1024 },
			limit: { type: "integer", minimum: 1, maximum: 100 },
			viewer: { enum: ["static"] },
			launch: { enum: [true, false] },
		});
		expect(dataFields(properties.get("content")).get("description")).toMatch(
			/64 KiB.*index.html.*paths.*200 files.*16 MiB/u,
		);
		expect(properties.get("ref")).toStrictEqual({
			type: "object",
			properties: {
				artefactId: {
					type: "string",
					maxLength: 64,
					pattern: "^artefact_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
				},
				version: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
			},
			required: ["artefactId", "version"],
			additionalProperties: false,
		});
	});
});
