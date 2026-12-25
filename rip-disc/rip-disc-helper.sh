#!/usr/bin/env bash
# ==============================================================================
# rip-disc-helper.sh
# Privileged installer/updater for MakeMKV, HandBrakeCLI, and optical drive tools.
# Subcommands:
#   install-makemkv
#   install-handbrake
#   install-all
# ==============================================================================

set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

ACTION="${1:-}"

install_makemkv() {
    if ! command -v snap >/dev/null 2>&1; then
        echo "snap is not installed. Installing snapd..."
        apt-get update -qq
        apt-get install -y snapd
    fi

    if snap list makemkv >/dev/null 2>&1; then
        echo "Updating MakeMKV (snap refresh makemkv)..."
        snap refresh makemkv || echo "MakeMKV is already up to date."
    else
        echo "Installing MakeMKV (snap install makemkv)..."
        snap install makemkv
    fi

    snap connect makemkv:removable-media >/dev/null 2>&1 || true
    snap connect makemkv:optical-write >/dev/null 2>&1 || true
    echo "MakeMKV ready."
}

install_handbrake() {
    echo "Updating package lists..."
    apt-get update -qq
    echo "Installing / updating HandBrakeCLI, ffmpeg, and eject..."
    apt-get install -y handbrake-cli ffmpeg eject
    echo "HandBrakeCLI ready."
}

case "${ACTION}" in
    install-makemkv)
        install_makemkv
        ;;
    install-handbrake)
        install_handbrake
        ;;
    install-all)
        install_handbrake
        install_makemkv
        ;;
    *)
        echo "Usage: $0 {install-makemkv|install-handbrake|install-all}" >&2
        exit 1
        ;;
esac
