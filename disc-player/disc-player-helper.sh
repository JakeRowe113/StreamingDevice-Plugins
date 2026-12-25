#!/usr/bin/env bash
# ==============================================================================
# disc-player-helper.sh
# Privileged helper for Disc Player plugin (VLC + DVD/Blu-Ray playback libraries & eject).
# Subcommands:
#   install-deps
#   eject-disc
# ==============================================================================

set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

ACTION="${1:-}"

install_deps() {
    echo "Updating package lists..."
    apt-get update -qq
    echo "Installing / updating VLC, Blu-Ray, and DVD playback packages..."
    apt-get install -y vlc libbluray2 libbluray-bdj libaacs0 eject

    # Install libdvd-pkg (builds libdvdcss2 for commercial encrypted DVDs) if available
    if apt-cache show libdvd-pkg >/dev/null 2>&1; then
        echo "Installing libdvd-pkg (libdvdcss2 for encrypted DVDs)..."
        echo "libdvd-pkg libdvd-pkg/first-install note" | debconf-set-selections || true
        echo "libdvd-pkg libdvd-pkg/post-invoke_hook-install boolean true" | debconf-set-selections || true
        apt-get install -y libdvd-pkg
        dpkg-reconfigure -f noninteractive libdvd-pkg || true
    fi

    echo "Disc playback tools ready."
}

eject_disc() {
    local dev=""
    for d in /dev/sr0 /dev/cdrom /dev/dvd; do
        if [[ -e "${d}" ]]; then
            dev="${d}"
            break
        fi
    done
    if [[ -z "${dev}" ]]; then
        echo "No optical drive found." >&2
        exit 1
    fi
    umount "${dev}" >/dev/null 2>&1 || umount -l "${dev}" >/dev/null 2>&1 || true
    eject -i off "${dev}" >/dev/null 2>&1 || true
    eject "${dev}" 2>/dev/null || eject -m -F "${dev}"
    echo "Ejected ${dev}"
}

case "${ACTION}" in
    install-deps)
        install_deps
        ;;
    eject-disc)
        eject_disc
        ;;
    *)
        echo "Usage: $0 {install-deps|eject-disc}" >&2
        exit 1
        ;;
esac
