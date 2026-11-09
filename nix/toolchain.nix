{ autoPatchelfHook, fetchurl, lib, nodejs_24, stdenv, stdenvNoCC }:

let
	manifest = lib.importJSON ../package.json;
	version = lib.removePrefix "pnpm@" manifest.packageManager;
	nodeVersion = lib.trim (builtins.readFile ../.node-version);
	hashes = {
		aarch64-darwin =
			"sha512-n9M4On66y8FDxUAKgMO1FXt0qihyG4e+56p3/F0uo8Bx9KplW8BwKVnXigzCJ8aNM6sVVPkOE6M9XXbeVIxnZA==";
		x86_64-darwin =
			"sha512-oSW7n3sBT0c0cyk4kj10T2Y6Mpm+OFEiCAWozgX039tdoI6yqJF1uaFD3sw7ugLdu6VV3+uY0pa1TUZIPdxDWA==";
		aarch64-linux =
			"sha512-6e8ZAQUwFXAWHHHv5FesWqf/kEK04wuitBv5f/gxzkC0DiBfaixr+f+6JQede8SF4Ji5LcMwVFJbzAtffpWxEg==";
		x86_64-linux =
			"sha512-FK7QKe24AYgppJwO3mpooYptduuvIGqKJPi5ac7MdnWkjUy46JBfYhCW0grnkWKC8YOf0x+vGviuQqJEj3SpQQ==";
	};
	platform = "${stdenv.hostPlatform.node.platform}-${stdenv.hostPlatform.node.arch}";
in
assert nodejs_24.version == nodeVersion;
{
	nodejs = nodejs_24;
	pnpm = stdenvNoCC.mkDerivation {
		pname = "pnpm";
		inherit version;
		src = fetchurl {
			url = "https://registry.npmjs.org/@pnpm/exe.${platform}/-/exe.${platform}-${version}.tgz";
			hash = hashes.${stdenv.hostPlatform.system};
		};
		nativeBuildInputs = lib.optionals stdenv.hostPlatform.isLinux [ autoPatchelfHook ];
		buildInputs = lib.optionals stdenv.hostPlatform.isLinux [ stdenv.cc.cc.lib ];
		dontConfigure = true;
		dontBuild = true;
		installPhase = ''
			runHook preInstall
			install -Dm755 pnpm "$out/bin/pnpm"
			runHook postInstall
		'';
		passthru = {
			majorVersion = lib.versions.major version;
			nodejs-slim = nodejs_24;
		};
		meta = {
			description = "Fast, disk space efficient package manager for JavaScript";
			homepage = "https://pnpm.io/";
			license = lib.licenses.mit;
			mainProgram = "pnpm";
			platforms = builtins.attrNames hashes;
		};
	};
}
