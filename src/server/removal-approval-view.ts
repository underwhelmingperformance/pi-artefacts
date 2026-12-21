import type { OperationId } from "../api/types.ts";
import type { AppDataSelection } from "../domain/app-data-selection.ts";
import type { LocalApprovalView } from "./local-approval-view.ts";
import { escapeSource } from "./source-highlighting.ts";

export interface RemovalApprovalDisplay {
	readonly selection: AppDataSelection;
	readonly title: string;
	readonly operationId: OperationId;
}

export const removalApprovalView: LocalApprovalView<RemovalApprovalDisplay> = {
	title: "Remove application data",
	action: "remove",
	details: ({ selection: { ref }, title }) =>
		`<dl><dt>Artefact</dt><dd><bdi>${escapeSource(title)}</bdi></dd><dt>Version</dt><dd>${ref.version}</dd></dl>
<p>This deletes all local documents for this artefact across all versions. The published pages, assets and all backups remain.</p>
<p>Pi keeps removal receipts. This is not a secure erase. There is no restore command.</p>`,
	cancellationMessage: "Removal cancelled. This request will not remove application data.",
};
