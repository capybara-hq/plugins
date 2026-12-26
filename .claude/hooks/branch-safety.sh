#!/usr/bin/env bash
# Pre-command branch safety hook for agents supporting PreToolUse JSON hooks (e.g. Claude Code).
# Universal Git-level enforcement for all agents and terminals lives in `.githooks/`.
#
# Blocks:
#   1. Pushing to `main` (explicit `main` / `refs/heads/main` / `HEAD:main`, or bare `git push` /
#      `git push origin` / `git push origin HEAD` while on `main`).
#   2. Switching the main checkout (not a worktree) to a task branch
#      (`feat/*`, `fix/*`, `docs/*`, `chore/*`, `test/*`, `refactor/*`).
#      Local override for (2) only: `git config capybara.allowMainCheckoutTaskBranch true`.
set -uo pipefail
input="$(cat)"
cmd="$(printf '%s' "$input" | jq -r '.tool_input.command // empty')"
[ -z "$cmd" ] && exit 0
cwd="$(printf '%s' "$input" | jq -r '.cwd // empty')"
[ -z "$cwd" ] && cwd="$PWD"

deny() {
  jq -n --arg r "$1" '{hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:$r}}'
  exit 0
}

printf '%s' "$cmd" | grep -qE '(^|[^[:alnum:]])git([^[:alnum:]]|$)' || exit 0

resolve_dir() {
  local d="$1" base="$2"
  d="${d//\"/}"
  d="${d//\'/}"
  # shellcheck disable=SC2088
  case "$d" in
    *'$'* | *'`'* | '') return 0 ;;
    '~') d="$HOME" ;;
    '~/'*) d="$HOME/${d:2}" ;;
    /*) ;;
    *) d="$base/$d" ;;
  esac
  (cd "$d" 2>/dev/null && pwd -P) || true
}

split_re='&&|\|\||;|\|'
segments=()
rest="$cmd"
while [[ "$rest" =~ $split_re ]]; do
  op="${BASH_REMATCH[0]}"
  segments+=("${rest%%"$op"*}")
  rest="${rest#*"$op"}"
done
segments+=("$rest")

for seg in "${segments[@]}"; do
  read -ra toks <<< "$seg"
  [[ "${#toks[@]}" -eq 0 ]] && continue

  if [[ "${toks[0]}" == "cd" ]]; then
    if [[ "${#toks[@]}" -ge 2 ]]; then
      next="$(resolve_dir "${toks[1]}" "$cwd")"
      [[ -n "$next" ]] && cwd="$next"
    else
      cwd="$HOME"
    fi
    continue
  fi
  [[ "${toks[0]}" == "git" ]] || continue

  dir="$cwd"
  i=1
  while [[ "$i" -lt "${#toks[@]}" && "${toks[$i]}" == -* ]]; do
    case "${toks[$i]}" in
      -C)
        next="$(resolve_dir "${toks[$((i + 1))]:-}" "$dir")"
        [[ -n "$next" ]] && dir="$next"
        i=$((i + 2))
        ;;
      -c | --git-dir | --work-tree | --namespace) i=$((i + 2)) ;;
      *) i=$((i + 1)) ;;
    esac
  done
  [[ "$i" -lt "${#toks[@]}" ]] || continue
  subcmd="${toks[$i]}"
  args=("${toks[@]:$((i + 1))}")

  if [[ "$subcmd" == "push" ]]; then
    norm="${args[*]:-}"
    norm="${norm//\"/}"
    norm="${norm//\'/}"

    if [[ "$norm" =~ (^|[[:space:]:+])main([[:space:]]|$) ]] \
      || [[ "$norm" =~ refs/heads/main([[:space:]]|$) ]]; then
      deny "Direct pushes to 'main' are blocked. Push your task branch with 'git push -u origin <branch>' and open a PR."
    fi

    read -ra ptoks <<< "$norm"
    pos=()
    for t in "${ptoks[@]:-}"; do
      [[ -n "$t" && "$t" != -* ]] && pos+=("$t")
    done
    need_cur=0
    if [[ "${#pos[@]}" -le 1 ]]; then
      need_cur=1
    else
      for ((k = 1; k < ${#pos[@]}; k++)); do
        [[ "${pos[$k]}" == "HEAD" ]] && need_cur=1
      done
    fi
    if [[ "$need_cur" -eq 1 ]]; then
      cur="$(git -C "$dir" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
      if [[ "$cur" == "main" ]]; then
        deny "Current branch is 'main'; direct pushes are blocked. Start a task worktree instead: pnpm wt:new <branch>."
      fi
    fi

  elif [[ "$subcmd" == "checkout" || "$subcmd" == "switch" ]]; then
    allow="$(git -C "$dir" config --get --bool capybara.allowMainCheckoutTaskBranch 2>/dev/null || true)"
    [[ "$allow" == "true" ]] && continue
    paths="$(git -C "$dir" rev-parse --path-format=absolute --git-dir --git-common-dir 2>/dev/null)" || continue
    gitdir="$(printf '%s\n' "$paths" | sed -n 1p)"
    commondir="$(printf '%s\n' "$paths" | sed -n 2p)"
    [[ -n "$gitdir" && "$gitdir" == "$commondir" ]] || continue

    target=""
    take_next=0
    for tok in "${args[@]:-}"; do
      [[ "$tok" == "--" ]] && break
      if [[ "$take_next" -eq 1 ]]; then
        target="$tok"
        take_next=2
        continue
      fi
      case "$tok" in
        -b | -c | -B | -C) [[ "$take_next" -eq 0 ]] && take_next=1 ;;
        -b?* | -c?* | -B?* | -C?*)
          if [[ "$take_next" -eq 0 ]]; then
            target="${tok:2}"
            take_next=2
          fi
          ;;
        -*) ;;
        *) [[ "$take_next" -eq 0 ]] && target="$tok" ;;
      esac
    done
    target="${target//\"/}"
    target="${target//\'/}"
    case "$target" in
      feat/* | fix/* | docs/* | chore/* | test/* | refactor/*)
        deny "Keep the main checkout on 'main'; refusing to switch to task branch '${target}'.
Start a task worktree instead: pnpm wt:new ${target} (created under .worktrees/).
Local override: git config capybara.allowMainCheckoutTaskBranch true"
        ;;
    esac
  fi
done

exit 0
