export type PageDataAction = "get" | "list" | "create" | "update" | "delete";
export type PageDataCode = "conflict" | "invalid" | "denied" | "unavailable";

export type PageDataRequest =
	| { readonly action: "grant" }
	| { readonly action: "close"; readonly token: string }
	| { readonly action: PageDataAction; readonly token: string; readonly input: unknown };
