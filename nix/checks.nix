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
		hash = "sha256-TStIp+vIFCPQkqXrFBnruyI+wtm/m9yQ6EOoz5L3SRc=";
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
		pnpm build
		pnpm exec vitest run tests/package/packed-kernel-lock.test.ts
		runHook postBuild
	'';
	installPhase = ''
		runHook preInstall
		touch "$out"
		runHook postInstall
	'';
}
