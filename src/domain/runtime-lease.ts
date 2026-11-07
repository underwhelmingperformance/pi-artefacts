import { fixedDataFields, InputValidationError } from "./input-errors.ts";

export interface RuntimeLeaseFileIdentity {
	readonly device: string;
	readonly inode: string;
}

export function parseRuntimeLeaseFileIdentity(value: unknown): RuntimeLeaseFileIdentity {
	const fields = fixedDataFields(value, [["device", "inode"]]);
	const unsigned = (name: string): string => {
		const field = fields.get(name);
		if (
			typeof field !== "string" ||
			!/^(?:0|[1-9]\d{0,19})$/u.test(field) ||
			BigInt(field) > 18_446_744_073_709_551_615n
		) {
			throw new InputValidationError("Invalid runtime lease file identity");
		}
		return field;
	};
	return { device: unsigned("device"), inode: unsigned("inode") };
}

export function sameRuntimeLeaseFile(left: RuntimeLeaseFileIdentity, right: RuntimeLeaseFileIdentity): boolean {
	return left.device === right.device && left.inode === right.inode;
}
