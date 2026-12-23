#!/usr/bin/env bash
set -euo pipefail

changes=$(mktemp)
trap 'rm -f "$changes"' EXIT
workflows=()
flake=false
while IFS= read -r -d "" status && IFS= read -r -d "" path; do
	case "$path" in
		.github/workflows/*.yml|.github/workflows/*.yaml)
			if [[ "$status" != D ]]; then
				workflows+=("$path")
			fi
			continue
			;;
		.github/renovate.json5) continue ;; # Covered by the formatter.
		.githooks/pre-commit|nix/check-staged.sh|flake.nix|flake.lock|nix/*.nix) flake=true ;;
	esac
	printf '%s\0%s\0' "$status" "$path"
done > "$changes"

if (( ${#workflows[@]} )); then
	echo 'Checking GitHub workflows with actionlint and zizmor'
	actionlint "${workflows[@]}"
	zizmor --offline --persona pedantic "${workflows[@]}"
fi

if "$flake"; then
	nix flake check --offline --no-build --no-update-lock-file
fi

export pnpm_config_enable_global_virtual_store=true
export pnpm_config_offline=true
pnpm install --offline --ignore-scripts --frozen-lockfile
export UPDATE_SNAPSHOT=none
pnpm exec node scripts/check-staged.ts < "$changes"
