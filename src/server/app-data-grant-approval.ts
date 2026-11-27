import type { AppDataSelection } from "../domain/app-data-selection.ts";
import { appDataInspectionSelection } from "../domain/app-data-selection.ts";
import { fixedDataFields, validateInput } from "../domain/input-errors.ts";
import type { LocalApprovalView } from "./local-approval-view.ts";
import type { LocalApprovalDecision, LocalApprovalDependencies, LocalApprovalRequest } from "./local-approval.ts";
import { presentLocalApproval } from "./local-approval.ts";
import { escapeSource } from "./source-highlighting.ts";

interface AppDataGrantDisplay {
	readonly selection: AppDataSelection;
}

export type AppDataGrantApprovalRequest = LocalApprovalRequest<AppDataGrantDisplay>;
export type AppDataGrantApprovalPresenter = (request: AppDataGrantApprovalRequest) => Promise<LocalApprovalDecision>;

export class AppDataGrantApprovalError extends Error {
	constructor(message: string, cause?: unknown) {
		super(message, { cause });
		this.name = "AppDataGrantApprovalError";
	}
}

const grantView: LocalApprovalView<AppDataGrantDisplay> = {
	title: "Grant application data access",
	action: "grant",
	details: ({ selection: { ref, bindingId, expectedBindingGeneration } }) =>
		`<p>This allows Pi's agent to read live application data for this exact selection.</p>
<p>Values read by the agent can enter the model context and be retained in the Pi transcript. Grant access only if you are willing to share those values.</p>
<dl><dt>Artefact ID</dt><dd><code>${escapeSource(ref.artefactId)}</code></dd><dt>Version</dt><dd>${ref.version}</dd><dt>Binding ID</dt><dd><code>${escapeSource(bindingId)}</code></dd><dt>Binding generation</dt><dd><code>${escapeSource(expectedBindingGeneration)}</code></dd></dl>`,
	cancellationMessage: "Grant cancelled. This request will not grant application data access.",
};

export function presentAppDataGrantApproval(
	request: AppDataGrantApprovalRequest,
	dependencies: LocalApprovalDependencies,
): Promise<LocalApprovalDecision> {
	return presentLocalApproval(request, dependencies, {
		view: grantView,
		checkDisplay: (value) =>
			validateInput(() => ({
				selection: appDataInspectionSelection(fixedDataFields(value, [["selection"]]).get("selection")),
			})),
		Failure: AppDataGrantApprovalError,
		messages: {
			inactive: "The application data grant review is no longer active",
			unexpectedFailure: "Application data grant review failed",
			failureWithDisposal: "Application data grant review and listener disposal failed",
		},
	});
}
