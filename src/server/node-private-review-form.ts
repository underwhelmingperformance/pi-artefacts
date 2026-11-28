import type { LocalApprovalHost } from "./local-approval.ts";
import { nodeLocalApprovalDependencies } from "./node-local-approval.ts";
import { presentPrivateReviewForm, PrivateReviewFormError } from "./private-review-form.ts";
import type { PrivateReviewFormPresenter } from "./private-review-form.ts";

export function createNodePrivateReviewFormPresenter(host: LocalApprovalHost): PrivateReviewFormPresenter {
	return (request) => presentPrivateReviewForm(request, nodeLocalApprovalDependencies(host, PrivateReviewFormError));
}
