import assert from "node:assert/strict";
import { fstat, read } from "node:fs";
import { promisify } from "node:util";

const stdin = await promisify(fstat)(0);
assert.ok(stdin.isCharacterDevice());
const { bytesRead } = await promisify(read)(0, { buffer: Buffer.alloc(1) });
assert.equal(bytesRead, 0);
assert.equal(process.env["PATH"], "/synthetic/desktop-bootstrap");
process.stdout.write(`${process.argv.slice(2).join(" ")}\n`);
process.stderr.write("stderr retained\n");
