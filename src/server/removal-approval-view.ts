import type { OperationId } from "../api/types.ts";
import type { AppDataSelection } from "../domain/app-data-selection.ts";
import type { LocalApprovalView } from "./local-approval-view.ts";
import { escapeSource } from "./source-highlighting.ts";

export interface RemovalApprovalDisplay {
	readonly selection: AppDataSelection;
	readonly operationId: OperationId;
}

export const removalApprovalView: LocalApprovalView<RemovalApprovalDisplay> = {
	title: "Remove application data",
	action: "remove",
	details: ({ selection, operationId }) => {
		const { ref, bindingId, expectedBindingGeneration } = selection;
		return `<p>This removes the entire live application database for the artefact below. Published HTML and assets are kept.</p>
<dl><dt>Artefact ID</dt><dd><code>${escapeSource(ref.artefactId)}</code></dd><dt>Version</dt><dd>${ref.version}</dd><dt>Binding ID</dt><dd><code>${escapeSource(bindingId)}</code></dd><dt>Binding generation</dt><dd><code>${escapeSource(expectedBindingGeneration)}</code></dd><dt>Retry operation ID</dt><dd><code>${escapeSource(operationId)}</code></dd></dl>`;
	},
	cancellationMessage: "Removal cancelled. This request will not remove application data.",
};
