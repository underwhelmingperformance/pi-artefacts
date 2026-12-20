import type { AnnotationId, OperationId } from "../api/types.ts";
import type { ElementPinPoint } from "../domain/annotation-resolution.ts";

export const commentPageSize = 10;

interface EarlierDocumentPin {
	readonly annotationId: AnnotationId;
	readonly comment: string;
	readonly version: number;
	readonly point?: ElementPinPoint;
}

export type ViewerCommentInput<Operation extends string = OperationId, Pin = ElementPinPoint> =
	| { readonly action: "prepare" }
	| { readonly action: "start"; readonly ticket: string }
	| { readonly action: "pair"; readonly ticket: string }
	| { readonly action: "check"; readonly capability: string }
	| { readonly action: "read"; readonly capability: string; readonly cursor?: string }
	| { readonly action: "earlier"; readonly capability: string; readonly view: string; readonly cursor?: string }
	| {
			readonly action: "add";
			readonly capability: string;
			readonly operation: Operation;
			readonly revision: number;
			readonly comment: string;
			readonly pin?: Pin;
	  }
	| { readonly action: "close"; readonly capability: string }
	| { readonly action: "close"; readonly ticket: string };

export type Failure =
	| "unavailable"
	| "invalid"
	| "conflict"
	| "stale"
	| "unverified"
	| "binding-changed"
	| "attempt-unavailable";
export type Reply =
	| { readonly kind: "earlier"; readonly pins: readonly EarlierDocumentPin[]; readonly cursor?: string }
	| { readonly kind: "prepared"; readonly ticket: string }
	| { readonly kind: "pair"; readonly code: string; readonly ticket: string }
	| { readonly kind: "checked" }
	| { readonly kind: "closed" }
	| { readonly kind: "error"; readonly reason: Failure }
	| {
			readonly kind: "page";
			readonly capability: string;
			readonly operation: OperationId;
			readonly revision: number;
			readonly comments: readonly string[];
			readonly pins?: readonly (ElementPinPoint & { readonly index: number; readonly annotationId: AnnotationId })[];
			readonly cursor?: string;
			readonly saved?: true;
			readonly newest?: true;
	  };
