import { nodeLocalApprovalDependencies } from "./node-local-approval.ts";
import { presentRemovalApproval, RemovalApprovalError } from "./removal-approval.ts";
import type { RemovalApprovalHost, RemovalApprovalPresenter } from "./removal-approval.ts";

export function createNodeRemovalApprovalPresenter(host: RemovalApprovalHost): RemovalApprovalPresenter {
	return (request) => presentRemovalApproval(request, nodeLocalApprovalDependencies(host, RemovalApprovalError));
}
