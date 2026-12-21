import type { OperationId } from "../api/types.ts";
import type { AppDataSelection } from "../domain/app-data-selection.ts";
import type { LocalApprovalView } from "./local-approval-view.ts";
import { escapeSource } from "./source-highlighting.ts";

export interface RemovalApprovalDisplay {
	readonly selection: AppDataSelection;
	readonly title: string;
	readonly documentCount: number;
	readonly publishedAt: string;
	readonly operationId: OperationId;
}

export const removalApprovalView: LocalApprovalView<RemovalApprovalDisplay> = {
	title: "Remove application data",
	action: "remove",
	details: ({ selection: { ref }, title, publishedAt, documentCount }) =>
		`<dl><dt>Artefact</dt><dd><bdi>${escapeSource(title)}</bdi></dd><dt>Version</dt><dd>${ref.version}</dd><dt>Published</dt><dd>${escapeSource(publishedAt)}</dd><dt>Documents to remove</dt><dd>${documentCount}</dd></dl>
<p>This deletes all local documents for this artefact across all versions. The published pages, assets and all backups remain.</p>
<p>Pi keeps removal receipts. This is not a secure erase. There is no restore command.</p>`,
	cancellationMessage: "Removal cancelled. This request will not remove application data.",
};
