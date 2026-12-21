import type { AppDataSelection } from "../domain/app-data-selection.ts";
import { appDataInspectionSelection } from "../domain/app-data-selection.ts";
import { fixedDataFields, requireWellFormedText, validateInput } from "../domain/input-errors.ts";
import type { LocalApprovalView } from "./local-approval-view.ts";
import type { LocalApprovalDecision, LocalApprovalDependencies, LocalApprovalRequest } from "./local-approval.ts";
import { presentLocalApproval } from "./local-approval.ts";
import { escapeSource } from "./source-highlighting.ts";

interface AppDataGrantDisplay {
	readonly selection: AppDataSelection;
	readonly title: string;
	readonly publishedAt: string;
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
	details: ({ selection: { ref }, title, publishedAt }) =>
		`<dl><dt>Artefact</dt><dd><bdi>${escapeSource(title)}</bdi></dd><dt>Version</dt><dd>${ref.version}</dd><dt>Published</dt><dd>${escapeSource(publishedAt)}</dd></dl>
<p>Pi’s agent can read all local documents for this artefact. It cannot change or delete them. Approval replaces any earlier agent permission. Page access is separate.</p>
<p>Access ends when you change branch, select another version, publish a new version or reload Pi. Use /artefacts data-grant to revoke access sooner.</p>
<p>Values read by the agent can enter the model context and be retained in the Pi transcript. Grant access only if you are willing to share those values.</p>`,
	cancellationMessage: "Grant cancelled. This request will not grant application data access.",
};

export function presentAppDataGrantApproval(
	request: AppDataGrantApprovalRequest,
	dependencies: LocalApprovalDependencies,
): Promise<LocalApprovalDecision> {
	return presentLocalApproval(request, dependencies, {
		view: grantView,
		checkDisplay: (value) =>
			validateInput(() => {
				const fields = fixedDataFields(value, [["selection", "title", "publishedAt"]]);
				return {
					selection: appDataInspectionSelection(fields.get("selection")),
					title: requireWellFormedText(fields.get("title")),
					publishedAt: requireWellFormedText(fields.get("publishedAt")),
				};
			}),
		Failure: AppDataGrantApprovalError,
		messages: {
			inactive: "The application data grant review is no longer active",
			unexpectedFailure: "Application data grant review failed",
			failureWithDisposal: "Application data grant review and listener disposal failed",
		},
	});
}
