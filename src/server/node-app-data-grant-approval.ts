import { AppDataGrantApprovalError, presentAppDataGrantApproval } from "./app-data-grant-approval.ts";
import type { AppDataGrantApprovalPresenter } from "./app-data-grant-approval.ts";
import type { LocalApprovalHost } from "./local-approval.ts";
import { nodeLocalApprovalDependencies } from "./node-local-approval.ts";

export function createNodeAppDataGrantApprovalPresenter(host: LocalApprovalHost): AppDataGrantApprovalPresenter {
	return (request) =>
		presentAppDataGrantApproval(request, nodeLocalApprovalDependencies(host, AppDataGrantApprovalError));
}
