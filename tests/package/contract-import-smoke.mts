import type { OperationId, RegistryStatus } from "pi-artefacts/contract";
import { discover, newOperationId, parseIdentifier } from "pi-artefacts/contract";

function unreachable(reason: never): never {
	throw new Error(`Unexpected registry reason: ${String(reason)}`);
}

function pendingMessage(registry: Extract<RegistryStatus, { readonly status: "pending" }>): string {
	switch (registry.reason) {
		case "transition": {
			return "Wait for navigation to finish.";
		}
		case "stale-branch": {
			return "Return to the originating branch.";
		}
		case "append-failed": {
			return "Inspect the append failure.";
		}
		case "unrecorded": {
			return "The branch has no matching registry record.";
		}
		default: {
			return unreachable(registry.reason);
		}
	}
}

const operationId: OperationId = newOperationId();
const parsed = parseIdentifier("operation", operationId);
const channels: string[] = [];
const absent = await discover({
	emit: (channel) => {
		channels.push(channel);
	},
	on: (channel) => () => {
		channels.push(channel);
	},
});
console.log(
	JSON.stringify({
		operationRoundTrip: parsed.ok && parsed.value === operationId,
		discovery: absent,
		channels,
		registry: pendingMessage({ status: "pending", recordId: "pending-fixture", reason: "unrecorded" }),
	}),
);
