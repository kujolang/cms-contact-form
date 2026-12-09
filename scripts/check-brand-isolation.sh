#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FORBIDDEN_TERM="word""press"

checkout_root="$(git -C "${ROOT_DIR}" rev-parse --show-toplevel 2>/dev/null || true)"
if [[ "${checkout_root}" != "${ROOT_DIR}" ]]; then
  if grep -RIin --exclude='check-brand-isolation.sh' --exclude-dir=node_modules --exclude-dir=dist --exclude-dir=.data "${FORBIDDEN_TERM}" "${ROOT_DIR}"; then
    printf '%s\n' 'Brand isolation check failed in the package contents.' >&2
    exit 1
  fi
  printf '%s\n' 'Brand isolation check passed for the package contents.'
  exit 0
fi

if git -C "${ROOT_DIR}" grep -Iin "${FORBIDDEN_TERM}" -- . ':!scripts/check-brand-isolation.sh'; then
  printf '%s\n' 'Brand isolation check failed in the working tree.' >&2
  exit 1
fi

if git -C "${ROOT_DIR}" log --all --format='%B' | tr '[:upper:]' '[:lower:]' | grep -Fq "${FORBIDDEN_TERM}"; then
  printf '%s\n' 'Brand isolation check failed in commit messages.' >&2
  exit 1
fi

while IFS= read -r commit; do
  if git -C "${ROOT_DIR}" grep -Ii "${FORBIDDEN_TERM}" "${commit}" -- . ':!scripts/check-brand-isolation.sh' >/dev/null 2>&1; then
    printf 'Brand isolation check failed in commit %s.\n' "${commit}" >&2
    exit 1
  fi
done < <(git -C "${ROOT_DIR}" rev-list --all)

printf '%s\n' 'Brand isolation check passed.'
