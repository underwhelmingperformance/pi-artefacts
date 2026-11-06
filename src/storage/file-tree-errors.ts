export class FileTreeIoError extends Error {
	override readonly name: string = "FileTreeIoError";
	readonly path: string;

	constructor(path: string, cause: Readonly<Error>) {
		super("Unable to create a destination path.", { cause });
		this.path = path;
	}
}

export class FileTreeCollisionError extends FileTreeIoError {
	override readonly name = "FileTreeCollisionError";
}
