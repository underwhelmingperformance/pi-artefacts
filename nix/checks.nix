{ fetchPnpmDeps, lib, pnpmConfigHook, source, stdenvNoCC, toolchain }:

let
	manifest = lib.importJSON ../package.json;
	dependencies = fetchPnpmDeps {
		pname = manifest.name;
		inherit (manifest) version;
		pnpm = toolchain.pnpm;
		src = lib.fileset.toSource {
			root = ../.;
			fileset = lib.fileset.unions [
				../package.json ../pnpm-lock.yaml ../pnpm-workspace.yaml ../tests/package/consumer
			];
		};
		postInstall = ''
			mkdir -p tests/package/unpacked/package
			cp package.json tests/package/unpacked/package/package.json
			(cd tests/package/consumer && pnpm install --prod --frozen-lockfile --ignore-scripts --force)
		'';
		fetcherVersion = 5;
		hash = "sha256-gC7JLtaBjpnt3HdJmuAY0hu7UPXbeZzDfxKpOZPl/Bc=";
	};
in
stdenvNoCC.mkDerivation {
	pname = "${manifest.name}-check";
	inherit (manifest) version;
	src = source;
	__darwinAllowLocalNetworking = stdenvNoCC.hostPlatform.isDarwin;
	nativeBuildInputs = [ toolchain.nodejs toolchain.pnpm pnpmConfigHook ];
	pnpmDeps = dependencies;
	buildPhase = ''
		runHook preBuild
		pnpm test:package
		runHook postBuild
	'';
	installPhase = ''
		runHook preInstall
		touch "$out"
		runHook postInstall
	'';
}
