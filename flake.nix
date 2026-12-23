{
	description = "Development and package checks for pi-artefacts";

	inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

	outputs = { nixpkgs, ... }:
		let
			systems = [ "aarch64-darwin" "aarch64-linux" "x86_64-linux" ];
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
			packages = forAllSystems (system:
				let
					inherit (forSystem system) pkgs toolchain;
					check-staged = pkgs.writeShellApplication {
						name = "check-staged";
						runtimeInputs = [ toolchain.nodejs toolchain.pnpm pkgs.actionlint pkgs.zizmor ];
						text = builtins.readFile ./nix/check-staged.sh;
					};
				in {
					inherit check-staged;
					install-hooks = pkgs.writeShellApplication {
						name = "install-hooks";
						runtimeInputs = [ pkgs.git check-staged ];
						text = ''
							current=$(git config --get core.hooksPath || true)
							if [[ -n "$current" && "$current" != .githooks ]]; then
								echo "Git already uses $current. Call .githooks/pre-commit from your pre-commit hook." >&2
								exit 1
							fi
							git config --local core.hooksPath .githooks
						'';
					};
				});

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
