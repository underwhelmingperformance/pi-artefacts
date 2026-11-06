import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DISCOVER, discover, isOfferV1, RUNTIME } from "../../src/api/contract.ts";
import type { DiscoveryRequest, EventBusLike, OfferV1, Result, ClientV1 } from "../../src/api/contract.ts";

const nullValue: unknown = JSON.parse("null");

class TestBus implements EventBusLike {
	readonly listeners = new Map<string, Set<(data: unknown) => void>>();

	emit(channel: string, data: unknown): void {
		const snapshot = [...(this.listeners.get(channel) ?? [])];
		for (const listener of snapshot) {
			listener(data);
		}
	}

	on(channel: string, handler: (data: unknown) => void): () => void {
		const handlers = this.listeners.get(channel) ?? new Set();
		handlers.add(handler);
		this.listeners.set(channel, handlers);
		return () => {
			handlers.delete(handler);
		};
	}

	onDiscover(handler: (request: DiscoveryRequest) => void): void {
		this.on(DISCOVER, (value) => {
			if (!isDiscoveryRequest(value)) {
				throw new Error("Invalid discovery request fixture");
			}
			handler(value);
		});
	}

	count(channel: string): number {
		return this.listeners.get(channel)?.size ?? 0;
	}
}

function offer(controller = new AbortController()): OfferV1 {
	return {
		service: "pi-artefacts",
		apiMajor: 1,
		instanceId: "instance",
		runtimeId: "runtime",
		signal: controller.signal,
		capabilities: {
			formats: ["html"],
			exportFormats: ["html-static", "html-interactive", "png", "pdf"],
			chromium: "unavailable",
			limits: { files: 200, versionBytes: 16_777_216, versions: 20, readBytes: 1024, feedbackBytes: 1024 },
		},
		connect(): Result<ClientV1> {
			return { ok: false, error: { code: "unavailable", message: "No test client.", retryable: false } };
		},
	};
}

function isDiscoveryRequest(value: unknown): value is DiscoveryRequest {
	return typeof value === "object" && value !== null && "offer" in value && typeof value.offer === "function";
}

function provider(bus: TestBus, values: readonly unknown[]): void {
	bus.onDiscover((request) => {
		for (const value of values) {
			request.offer(value);
		}
	});
}

function successful<Value>(result: Result<Value>): Value {
	if (!result.ok) {
		throw new Error("Expected a successful result.");
	}
	return result.value;
}

function first<Value>(values: readonly Value[]): Value {
	const [value] = values;
	if (value === undefined) {
		throw new Error("Expected a captured callback.");
	}
	return value;
}

function abortController(alreadyAborted: boolean): AbortController {
	const controller = new AbortController();
	if (alreadyAborted) {
		controller.abort();
	}
	return controller;
}

function failure(code: "unavailable" | "incompatible" | "ambiguous" | "cancelled" | "invalid_input" | "stale_runtime") {
	const messages = {
		unavailable: "No artefact runtime is available.",
		incompatible: "An incompatible artefact provider responded.",
		ambiguous: "Multiple artefact runtimes responded.",
		cancelled: "Discovery was cancelled.",
		invalid_input: "Discovery wait must be between 0 and 30000 milliseconds.",
		stale_runtime: "The artefact runtime has been disposed.",
	};
	return { ok: false, error: { code, message: messages[code], retryable: code === "unavailable" } };
}

describe(isOfferV1, () => {
	it("rejects offers advertising Markdown capability", () => {
		const value = offer();
		expect(isOfferV1(value)).toBe(true);
		expect(isOfferV1({ ...value, capabilities: { ...value.capabilities, formats: ["html", "markdown"] } })).toBe(false);
	});

	it("recognises the complete v1 compatibility shape", () => {
		expect(isOfferV1(offer())).toBe(true);
	});

	it.each([
		nullValue,
		{},
		{ ...offer(), apiMajor: 2 },
		{ ...offer(), signal: {} },
		{ ...offer(), capabilities: {} },
		{ ...offer(), connect: nullValue },
		{ ...offer(), runtimeId: "" },
		{ ...offer(), capabilities: { ...offer().capabilities, limits: { ...offer().capabilities.limits, files: -1 } } },
	])("rejects an unknown or incompatible shape %j", (value) => {
		expect(isOfferV1(value)).toBe(false);
	});

	it.each(["service", "signal", "connect", "capabilities"])("does not evaluate the %s getter", (key) => {
		const value = Object.defineProperty({ ...offer() }, key, {
			get() {
				throw new Error("Unexpected getter");
			},
		});
		expect(isOfferV1(value)).toBe(false);
	});

	it("does not evaluate nested getters or invoke offered methods", () => {
		const connect = vi.fn<OfferV1["connect"]>(() => {
			throw new Error("Unexpected method");
		});
		expect(isOfferV1({ ...offer(), connect })).toBe(true);
		expect(connect).not.toHaveBeenCalled();
		const capabilities = Object.defineProperty({ ...offer().capabilities }, "formats", {
			get() {
				throw new Error("Unexpected getter");
			},
		});
		expect(isOfferV1({ ...offer(), capabilities })).toBe(false);
	});

	it("does not invoke accessors on array elements or signal properties", () => {
		const value = offer();
		const signal = Object.defineProperty(value.signal, "aborted", {
			get() {
				throw new Error("Unexpected getter");
			},
		});
		expect(isOfferV1({ ...value, signal })).toBe(true);
		const formats = Object.defineProperty(["html"], "0", {
			get() {
				throw new Error("Unexpected getter");
			},
		});
		expect(isOfferV1({ ...value, capabilities: { ...value.capabilities, formats } })).toBe(false);
	});

	it("rejects a revoked proxy without leaking its exception", () => {
		const { proxy, revoke } = Proxy.revocable(offer(), {});
		revoke();
		expect(isOfferV1(proxy)).toBe(false);
	});
});

describe(discover, () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("subscribes before emitting, deduplicates providers and removes its listener", async () => {
		const bus = new TestBus();
		const value = offer();
		provider(bus, [value, { ...value }]);
		bus.on(DISCOVER, () => {
			expect(bus.count(RUNTIME)).toBe(1);
		});
		const result = await discover(bus);
		expect(result).toStrictEqual({
			ok: true,
			value: { ...value, connect: successful(result).connect },
		});
		expect(bus.count(RUNTIME)).toBe(0);
		expect(successful(result).connect({ consumerId: "test" })).toStrictEqual(value.connect({ consumerId: "test" }));
	});

	it.each([
		[[], "unavailable"],
		[[{}], "incompatible"],
		[[{ ...offer(), apiMajor: 2 }], "incompatible"],
		[[offer(), {}], "incompatible"],
		[[offer(), { ...offer(), runtimeId: "other" }], "ambiguous"],
		[[offer(), offer()], "ambiguous"],
	] as const)("reports provider set %j as %s", async (values, code) => {
		const bus = new TestBus();
		provider(bus, values);
		await expect(discover(bus)).resolves.toStrictEqual(failure(code));
		expect(bus.count(RUNTIME)).toBe(0);
	});

	it("ignores offers made after synchronous emit", async () => {
		const bus = new TestBus();
		const callbacks: DiscoveryRequest[] = [];
		bus.onDiscover((request) => {
			callbacks.push(request);
		});
		const pending = discover(bus);
		first(callbacks).offer(offer());
		await expect(pending).resolves.toStrictEqual(failure("unavailable"));
	});

	it("rediscovers on availability during an explicit bounded wait", async () => {
		const bus = new TestBus();
		const value = offer();
		const pending = discover(bus, { waitMs: 100 });
		await vi.advanceTimersByTimeAsync(40);
		provider(bus, [value]);
		bus.emit(RUNTIME, {
			service: "pi-artefacts",
			apiMajor: 1,
			instanceId: "instance",
			runtimeId: "runtime",
			status: "available",
		});
		const result = await pending;
		expect(result).toStrictEqual({ ok: true, value: { ...value, connect: successful(result).connect } });
		expect({ listeners: bus.count(RUNTIME), timers: vi.getTimerCount() }).toStrictEqual({ listeners: 0, timers: 0 });
	});

	it("finishes at the explicit deadline and ignores invalid notices", async () => {
		const bus = new TestBus();
		const pending = discover(bus, { waitMs: 100 });
		provider(bus, [offer()]);
		bus.emit(RUNTIME, { status: "available" });
		await vi.advanceTimersByTimeAsync(100);
		await expect(pending).resolves.toStrictEqual(failure("unavailable"));
		expect({ listeners: bus.count(RUNTIME), timers: vi.getTimerCount() }).toStrictEqual({ listeners: 0, timers: 0 });
	});

	it.each([true, false])("cleans up when aborted (already aborted: %s)", async (alreadyAborted) => {
		const bus = new TestBus();
		const controller = abortController(alreadyAborted);
		const pending = discover(bus, { waitMs: 100, signal: controller.signal });
		controller.abort();
		await expect(pending).resolves.toStrictEqual(failure("cancelled"));
		expect({ listeners: bus.count(RUNTIME), timers: vi.getTimerCount() }).toStrictEqual({ listeners: 0, timers: 0 });
	});

	it.each([-1, NaN, Infinity, 30_001])("rejects unbounded wait %s", async (waitMs) => {
		await expect(discover(new TestBus(), { waitMs })).resolves.toStrictEqual(failure("invalid_input"));
	});

	it("keeps a discovered offer bound to its original runtime lifetime", async () => {
		const bus = new TestBus();
		const controller = new AbortController();
		const value = offer(controller);
		const connect = vi.spyOn(value, "connect");
		provider(bus, [value]);
		const result = await discover(bus);
		controller.abort();
		expect(successful(result).connect({ consumerId: "test" })).toStrictEqual(failure("stale_runtime"));
		expect(connect).not.toHaveBeenCalled();
	});

	it("does not return an already disposed provider", async () => {
		const bus = new TestBus();
		const controller = new AbortController();
		controller.abort();
		provider(bus, [offer(controller)]);
		await expect(discover(bus)).resolves.toStrictEqual(failure("stale_runtime"));
	});

	it("ignores late callbacks even while waiting for availability", async () => {
		const bus = new TestBus();
		const callbacks: DiscoveryRequest[] = [];
		bus.onDiscover((request) => {
			callbacks.push(request);
		});
		const pending = discover(bus, { waitMs: 100 });
		first(callbacks).offer(offer());
		await vi.advanceTimersByTimeAsync(100);
		await expect(pending).resolves.toStrictEqual(failure("unavailable"));
		expect({ listeners: bus.count(RUNTIME), timers: vi.getTimerCount() }).toStrictEqual({ listeners: 0, timers: 0 });
	});

	it("handles availability announced during the first emit without recursive discovery", async () => {
		const bus = new TestBus();
		const value = offer();
		const announce = vi.fn<(request: DiscoveryRequest) => void>().mockImplementationOnce(() => {
			provider(bus, [value]);
			bus.emit(RUNTIME, {
				service: "pi-artefacts",
				apiMajor: 1,
				instanceId: "instance",
				runtimeId: "runtime",
				status: "available",
			});
		});
		bus.onDiscover(announce);
		const pending = discover(bus, { waitMs: 100 });
		await vi.advanceTimersByTimeAsync(0);
		const result = await pending;
		expect(result).toStrictEqual({ ok: true, value: { ...value, connect: successful(result).connect } });
		expect({ listeners: bus.count(RUNTIME), timers: vi.getTimerCount() }).toStrictEqual({ listeners: 0, timers: 0 });
	});

	it("removes the caller's abort listener after success", async () => {
		const bus = new TestBus();
		const value = offer();
		provider(bus, [value]);
		const controller = new AbortController();
		const remove = vi.spyOn(controller.signal, "removeEventListener");
		const result = await discover(bus, { signal: controller.signal });
		expect(result).toStrictEqual({ ok: true, value: { ...value, connect: successful(result).connect } });
		expect(remove).toHaveBeenCalledExactlyOnceWith("abort", expect.any(Function));
	});

	it("preserves event-bus error causes and removes helper resources", async () => {
		const bus = new TestBus();
		const cause = new TypeError("Event listener failed");
		bus.onDiscover(() => {
			throw cause;
		});
		const pending = discover(bus, { waitMs: 100 });
		const expected = new Error("The artefact discovery event bus failed.", { cause });
		expected.name = "DiscoveryBusError";
		await expect(pending).rejects.toThrow(expected);
		expect({ listeners: bus.count(RUNTIME), timers: vi.getTimerCount() }).toStrictEqual({ listeners: 0, timers: 0 });
	});
});
