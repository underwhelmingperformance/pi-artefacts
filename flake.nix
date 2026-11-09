{
	description = "Development and package checks for pi-artefacts";

	inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

	outputs = { nixpkgs, ... }:
		let
			systems = [ "aarch64-darwin" "x86_64-darwin" "aarch64-linux" "x86_64-linux" ];
			forAllSystems = nixpkgs.lib.genAttrs systems;
			forSystem = system:
				let
					pkgs = import nixpkgs {
						inherit system;
						config = { };
						overlays = [ ];
					};
					toolchain = pkgs.callPackage ./nix/toolchain.nix { };
				in {
					inherit pkgs toolchain;
				};
		in {
			checks = forAllSystems (system:
				let inherit (forSystem system) pkgs toolchain;
				in {
					packed-package = pkgs.callPackage ./nix/checks.nix {
						inherit toolchain;
						source = pkgs.lib.cleanSourceWith {
							src = ./.;
							filter = path: _: !builtins.elem (builtins.baseNameOf path) [
								".git" ".direnv" "node_modules" "dist" "coverage" ".vitest" "test-results"
							];
						};
					};
				});

			devShells = forAllSystems (system:
				let inherit (forSystem system) pkgs toolchain;
				in {
					default = pkgs.mkShell {
						packages = [ toolchain.nodejs toolchain.pnpm ];
					};
				});
		};
}
