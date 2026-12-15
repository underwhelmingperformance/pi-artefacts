import { createStandaloneArtefacts } from "../../src/extension.ts";
import { runReviewTerminal } from "./private-review-terminal.ts";

await runReviewTerminal((pi, { handoff, agentDir, writeDiagnostic }) =>
	createStandaloneArtefacts(handoff, () => agentDir, { writeDiagnostic })(pi),
);
