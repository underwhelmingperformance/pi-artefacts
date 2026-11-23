import { fixedDataFields, InputValidationError } from "./input-errors.ts";

export interface RuntimeLeaseFileIdentity {
	readonly device: string;
	readonly inode: string;
}

export function isUnsignedFileIdentityComponent(value: unknown): value is string {
	return (
		typeof value === "string" && /^(?:0|[1-9]\d{0,19})$/u.test(value) && BigInt(value) <= 18_446_744_073_709_551_615n
	);
}

export function parseRuntimeLeaseFileIdentity(value: unknown): RuntimeLeaseFileIdentity {
	const fields = fixedDataFields(value, [["device", "inode"]]);
	const device = fields.get("device");
	const inode = fields.get("inode");
	if (!isUnsignedFileIdentityComponent(device) || !isUnsignedFileIdentityComponent(inode)) {
		throw new InputValidationError("Invalid runtime lease file identity");
	}
	return { device, inode };
}

export function sameRuntimeLeaseFile(left: RuntimeLeaseFileIdentity, right: RuntimeLeaseFileIdentity): boolean {
	return left.device === right.device && left.inode === right.inode;
}
