#!/usr/bin/env bash
set -euo pipefail

fail() { printf 'Agrippa: %s\n' "$*" >&2; exit 1; }

add_path() {
  local file=$1 line=$2
  mkdir -p "$(dirname "$file")"
  if ! grep -Fqx -- "$line" "$file" 2>/dev/null; then
    printf '\n%s\n' "$line" >> "$file"
  fi
}

main() {
  local downloads=https://agrippa.wh1spered.com/downloads
  local platform extension bin entry expected archive version actual profile hash
  case "$(uname -s):$(uname -m)" in
    Linux:x86_64) platform=linux-x64; extension=tar.gz ;;
    Darwin:arm64) platform=macos-arm64; extension=zip ;;
    Darwin:x86_64)
      [[ $(sysctl -n hw.optional.arm64 2>/dev/null) == 1 ]] || fail 'The macOS CLI requires Apple silicon.'
      platform=macos-arm64; extension=zip ;;
    *) fail 'Supported terminals are Linux x64, macOS on Apple silicon, and Windows x64 using install.ps1.' ;;
  esac

  bin=$HOME/.local/bin
  mkdir -p "$bin"
  [[ ! -d $bin/agrippa ]] || fail "$bin/agrippa is a directory."
  work=$(mktemp -d "$bin/.agrippa-install.XXXXXXXX")
  trap 'rm -rf -- "$work"' EXIT

  curl -fsSL --proto '=https' --retry 2 -o "$work/SHA256SUMS" "$downloads/SHA256SUMS"
  while read -r hash archive; do
    if [[ $hash =~ ^[0-9a-f]{64}$ && $archive =~ ^Agrippa-([0-9]+\.[0-9]+\.[0-9]+)-${platform}-cli\.${extension//./\.}$ ]]; then
      [[ -z ${entry:-} ]] || fail 'The release lists more than one matching CLI.'
      entry=$archive expected=$hash version=${BASH_REMATCH[1]}
    fi
  done < "$work/SHA256SUMS"
  [[ -n ${entry:-} ]] || fail "The current release does not contain a CLI for $platform."

  curl -fsSL --proto '=https' --retry 2 -o "$work/$entry" "$downloads/$entry"
  if command -v sha256sum >/dev/null; then
    actual=$(sha256sum < "$work/$entry")
  else
    actual=$(shasum -a 256 < "$work/$entry")
  fi
  [[ ${actual%% *} == "$expected" ]] || fail "SHA-256 verification failed for $entry."
  if [[ $extension == zip ]]; then
    unzip -p "$work/$entry" Agrippa-CLI/agrippa > "$work/agrippa"
    unzip -p "$work/$entry" Agrippa-CLI/ThirdPartyNotices.txt > "$work/ThirdPartyNotices.txt"
  else
    tar -xOzf "$work/$entry" Agrippa-CLI/agrippa > "$work/agrippa"
    tar -xOzf "$work/$entry" Agrippa-CLI/ThirdPartyNotices.txt > "$work/ThirdPartyNotices.txt"
  fi
  chmod 755 "$work/agrippa"
  [[ $("$work/agrippa" --version) == "Agrippa $version" ]] || fail 'The downloaded CLI failed its version check.'

  mkdir -p "$HOME/.local/share/agrippa"
  install -m 644 "$work/ThirdPartyNotices.txt" "$HOME/.local/share/agrippa/ThirdPartyNotices.txt"
  mv -f -- "$work/agrippa" "$bin/agrippa"

  local path_line='case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) export PATH="$HOME/.local/bin:$PATH" ;; esac # Agrippa CLI'
  case ${SHELL##*/} in
    zsh) add_path "${ZDOTDIR:-$HOME}/.zshenv" "$path_line" ;;
    bash)
      add_path "$HOME/.bashrc" "$path_line"
      for profile in "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile"; do
        [[ -f $profile ]] && break
      done
      add_path "$profile" "$path_line" ;;
    fish)
      add_path "${XDG_CONFIG_HOME:-$HOME/.config}/fish/config.fish" 'contains -- "$HOME/.local/bin" $PATH; or set -gx PATH "$HOME/.local/bin" $PATH # Agrippa CLI' ;;
    *) add_path "$HOME/.profile" "$path_line" ;;
  esac

  printf 'Installed Agrippa %s. Open a new terminal and run agrippa.\n' "$version"
}

main "$@"
