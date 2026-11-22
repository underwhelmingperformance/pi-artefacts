import type { DraftId } from "../api/types.ts";
import type { DraftOwner, DraftRecord } from "../domain/draft.ts";
import { InputValidationError } from "../domain/input-errors.ts";
import { StorageRecordError } from "../domain/storage-errors.ts";

interface DraftSourceWitness {
	readonly kind: "COPY" | "PUBLISH";
	readonly owner: DraftOwner;
}

interface DraftOwnerEvidence {
	committedOwner?: DraftOwner;
	readonly witnesses: DraftSourceWitness[];
}

/** A scan-local index; source witnesses do not establish ownership or attribute bytes. */
export class DraftOwnerCorroboration {
	readonly #drafts = new Map<DraftId, DraftOwnerEvidence>();

	addCommittedOwner(id: DraftId, owner: DraftOwner): void {
		const evidence = this.#evidence(id);
		if (evidence.committedOwner) {
			throw new StorageRecordError("draft birth", new InputValidationError("Duplicate committed draft identity"));
		}
		evidence.committedOwner = owner;
	}

	addSourceWitness(id: DraftId, kind: DraftSourceWitness["kind"], owner: DraftOwner): void {
		this.#evidence(id).witnesses.push({ kind, owner });
	}

	checkJournalWitnesses(): void {
		for (const { committedOwner, witnesses } of this.#drafts.values()) {
			const comparisonOwner = committedOwner ?? witnesses[0]?.owner;
			if (comparisonOwner) {
				checkSourceWitnesses(comparisonOwner, witnesses);
			}
		}
	}

	checkDraft(draft: Pick<DraftRecord, "id" | "owner">): void {
		const evidence = this.#drafts.get(draft.id);
		if (!evidence) {
			return;
		}
		if (evidence.committedOwner && !sameOwner(evidence.committedOwner, draft.owner)) {
			throw new StorageRecordError("draft birth", new InputValidationError("Draft birth owners disagree"));
		}
		checkSourceWitnesses(draft.owner, evidence.witnesses);
	}

	#evidence(id: DraftId): DraftOwnerEvidence {
		const evidence = this.#drafts.get(id) ?? { witnesses: [] };
		this.#drafts.set(id, evidence);
		return evidence;
	}
}

function checkSourceWitnesses(owner: DraftOwner, witnesses: readonly DraftSourceWitness[]): void {
	for (const witness of witnesses) {
		if (!sameOwner(owner, witness.owner)) {
			throw new StorageRecordError(
				"draft birth",
				new InputValidationError(`Draft ${witness.kind} source owners disagree`),
			);
		}
	}
}

function sameOwner(first: DraftOwner, second: DraftOwner): boolean {
	return (
		first.artefactId === second.artefactId &&
		first.bindingId === second.bindingId &&
		first.generation === second.generation &&
		first.sessionId === second.sessionId &&
		first.workspaceId === second.workspaceId
	);
}
