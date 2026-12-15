import { once } from "node:events";

import { ownPublication, PublicationConflictError } from "../../src/domain/publication.ts";
import { Publications } from "../../src/storage/publications.ts";
import { StoreRoot } from "../../src/storage/store-root.ts";
import { PublicationProtocol } from "./publication-fixtures.ts";

const [path, json, mode] = process.argv.slice(2);
if (path === undefined || json === undefined) {
	throw new Error("Missing publication owner arguments");
}
const input: unknown = JSON.parse(json);
const root = await StoreRoot.open(path);
const owned = ownPublication(input, root.identity.storageId, root.modelLimits);
const publications = root.publications.bind(root);
root.publications = (scope) => {
	const queries = publications(scope);
	const commit = queries.commit.bind(queries);
	const capture = queries.capture.bind(queries);
	queries.capture = async (...args) => {
		const result = await capture(...args);
		if (mode === "capture") {
			process.send?.({ status: "reserved" });
		}
		return result;
	};
	queries.commit = async (...args) => {
		if (mode === "prepared") {
			const release = once(process, "message");
			process.send?.({ status: "prepared-before-commit" });
			await release;
		}
		const result = await commit(...args);
		if (mode === "commit") {
			const release = once(process, "message");
			process.send?.({ status: "committed-before-completion" });
			await release;
		}
		return result;
	};
	return queries;
};
try {
	const result = await root.run((scope) => new Publications(root, new PublicationProtocol()).publish(input, scope));
	process.send?.({ status: "committed", operationId: owned.operation.operationId, result });
} catch (error) {
	if (error instanceof PublicationConflictError) {
		process.send?.({ status: "conflict", kind: error.kind });
	} else {
		throw error;
	}
} finally {
	await root.close();
	process.disconnect();
}
