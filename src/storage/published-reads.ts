import type { ReadSnapshot } from "../api/types.ts";
import { normaliseFilePath } from "../domain/file-path.ts";
import { arrayValues, InputValidationError, validateInput } from "../domain/input-errors.ts";
import { publicationFields } from "../domain/publication.ts";
import { referenceRef } from "../domain/retained-reference.ts";
import { ActiveUses } from "./active-uses.ts";
import type { LockScope } from "./kernel-lock.ts";
import { LibraryBundles } from "./library-bundles.ts";
import { ManagedDirectory } from "./managed-descendants.ts";
import { checkedPublishedReference } from "./retained-reference-metadata.ts";
import { readSealedTree } from "./sealed-tree.ts";
import type { TreeReadIo } from "./sealed-tree.ts";
import type { StoreRoot } from "./store-root.ts";

/** Historical reads require neither the original capture nor a live branch binding. */
export class PublishedReads {
	readonly #root: StoreRoot;
	readonly #io: TreeReadIo | undefined;
	constructor(root: StoreRoot, io?: TreeReadIo) {
		this.#root = root;
		this.#io = io;
	}

	read(value: unknown, admission: LockScope): Promise<ReadSnapshot> {
		const input = validateInput(() => {
			const fields = publicationFields(value, ["ref"], ["paths", "limitBytes"]);
			const ref = referenceRef(fields.get("ref"));
			const paths = fields.has("paths")
				? arrayValues(fields.get("paths"), this.#root.modelLimits.files).map((path) => normaliseFilePath(path))
				: undefined;
			const limit = fields.has("limitBytes") ? fields.get("limitBytes") : this.#root.modelLimits.versionBytes;
			if (
				typeof limit !== "number" ||
				!Number.isSafeInteger(limit) ||
				limit < 0 ||
				limit > this.#root.modelLimits.versionBytes ||
				(paths && new Set(paths).size !== paths.length)
			) {
				throw new InputValidationError("Invalid historical read bounds or paths");
			}
			return { ref, paths, limit };
		});
		return new ActiveUses(this.#root).use(admission, input.ref, async (pin, scope) => {
			const version = await checkedPublishedReference(this.#root, input.ref, scope);
			if (
				pin.libraryBundleId !== version.libraryBundleId ||
				input.paths?.some((path) => !version.files.some((file) => file.path === path)) === true
			) {
				throw new InputValidationError("Read does not match the pinned manifest member");
			}
			await new LibraryBundles(this.#root, undefined, this.#io === undefined ? {} : { read: this.#io }).open(
				pin.libraryBundleId,
				scope,
			);
			const ancestor = await ManagedDirectory.admit(this.#root.path);
			const artefacts = await ancestor.child("artefacts");
			const artefact = await artefacts.child(input.ref.artefactId);
			const versions = await artefact.child("versions");
			const envelope = await versions.child(String(input.ref.version));
			const payload = await envelope.child("files");
			const read = await readSealedTree(
				payload,
				version.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })),
				this.#root.fileLimits,
				scope.signal,
				this.#io,
			);
			let remaining = input.limit;
			let truncated = false;
			const files: { info: ReadSnapshot["version"]["files"][number]; data: Uint8Array }[] = [];
			for (const info of version.files) {
				if (input.paths && !input.paths.includes(info.path)) {
					continue;
				}
				const file = read.files.find((entry) => entry.path === info.path);
				if (!file) {
					throw new InputValidationError("Missing verified read bytes");
				}
				if (file.data.byteLength > remaining) {
					truncated = true;
					continue;
				}
				remaining -= file.data.byteLength;
				files.push({ info: { ...info }, data: new Uint8Array(file.data) });
			}
			return { version: structuredClone(version), files, truncated };
		});
	}
}
