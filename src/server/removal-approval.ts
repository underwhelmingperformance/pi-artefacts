import { parseIdentifier } from "../api/identifiers.ts";
import { appDataInspectionSelection } from "../domain/app-data-selection.ts";
import { fixedDataFields, InputValidationError, requireWellFormedText, validateInput } from "../domain/input-errors.ts";
import { presentLocalApproval } from "./local-approval.ts";
import type { LocalApprovalDecision, LocalApprovalDependencies, LocalApprovalRequest } from "./local-approval.ts";
import { removalApprovalView } from "./removal-approval-view.ts";
import type { RemovalApprovalDisplay } from "./removal-approval-view.ts";

export type {
	LocalApprovalExchange as RemovalApprovalExchange,
	LocalApprovalHost as RemovalApprovalHost,
	LocalApprovalListener as RemovalApprovalListener,
} from "./local-approval.ts";
export type { RemovalApprovalDisplay } from "./removal-approval-view.ts";

export type RemovalApprovalDecision = LocalApprovalDecision;
export type RemovalApprovalDependencies = LocalApprovalDependencies;
export type RemovalApprovalRequest = LocalApprovalRequest<RemovalApprovalDisplay>;
export type RemovalApprovalPresenter = (request: RemovalApprovalRequest) => Promise<RemovalApprovalDecision>;

export class RemovalApprovalError extends Error {
	constructor(message: string, cause?: unknown) {
		super(message, { cause });
		this.name = "RemovalApprovalError";
	}
}

function checkedDisplay(value: unknown): RemovalApprovalDisplay {
	return validateInput(() => {
		const fields = fixedDataFields(value, [["selection", "operationId", "title", "publishedAt", "documentCount"]]);
		const documentCount = fields.get("documentCount");
		if (typeof documentCount !== "number" || !Number.isSafeInteger(documentCount) || documentCount < 0) {
			throw new InputValidationError("Invalid application data document count");
		}
		const operationId = fields.get("operationId");
		const parsed = parseIdentifier(
			"operation",
			typeof operationId === "string" && operationId.length === 46 ? operationId : undefined,
		);
		if (!parsed.ok) {
			throw new InputValidationError("Invalid application data removal operation identifier");
		}
		return {
			documentCount,
			title: requireWellFormedText(fields.get("title")),
			publishedAt: requireWellFormedText(fields.get("publishedAt")),
			selection: appDataInspectionSelection(fields.get("selection")),
			operationId: parsed.value,
		};
	});
}

export function presentRemovalApproval(
	request: RemovalApprovalRequest,
	dependencies: RemovalApprovalDependencies,
): Promise<RemovalApprovalDecision> {
	return presentLocalApproval(request, dependencies, {
		view: removalApprovalView,
		checkDisplay: checkedDisplay,
		Failure: RemovalApprovalError,
		messages: {
			inactive: "The application data approval is no longer active",
			unexpectedFailure: "Application data approval failed",
			failureWithDisposal: "Application data approval and listener disposal failed",
		},
	});
}
