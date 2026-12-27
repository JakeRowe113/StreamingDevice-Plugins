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

eject_disc() {
    local dev=""
    for d in /dev/sr[0-9]* /dev/cdrom /dev/dvd; do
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

move_to_library() {
    local src="${1:-}"
    local dest_dir="${2:-}"
    if [[ -z "${src}" || -z "${dest_dir}" ]]; then
        echo "Usage: $0 move-to-library <src.mkv> <dest_dir>" >&2
        exit 1
    fi
    if [[ ! -f "${src}" || "${src,,}" != *.mkv ]]; then
        echo "Source must be an existing .mkv file: ${src}" >&2
        exit 1
    fi
    if [[ "${dest_dir}" == *".."* ]] || [[ ! "${dest_dir}" =~ ^(/mnt/|/media/|/home/) ]]; then
        echo "Destination directory must be under /mnt/, /media/, or /home/: ${dest_dir}" >&2
        exit 1
    fi
    mkdir -p "${dest_dir}"
    local base
    base="$(basename "${src}")"
    local dest="${dest_dir}/${base}"
    if mv -f "${src}" "${dest}" 2>/dev/null; then
        echo "Moved to ${dest}"
    else
        cp -f "${src}" "${dest}"
        rm -f "${src}"
        echo "Copied and moved to ${dest}"
    fi
}

kill_rippers() {
    # Terminate any active MakeMKV / HandBrake processes owned by the kiosk user (or all if unspecified).
    # Electron runs under AppArmor profile "streaming-device-electron", which children (including sudo)
    # inherit. Snap's snap.makemkv.makemkvcon only accepts signals from literal "unconfined", so we
    # transition via aa-exec -p unconfined before invoking pkill.
    local target_user="${1:-kiosk}"
    local run_pkill=(pkill)
    if command -v aa-exec >/dev/null 2>&1; then
        run_pkill=(aa-exec -p unconfined -- pkill)
    fi
    if id "${target_user}" >/dev/null 2>&1; then
        "${run_pkill[@]}" -9 -u "${target_user}" -x makemkvcon >/dev/null 2>&1 || true
        "${run_pkill[@]}" -9 -u "${target_user}" -x mmccextr >/dev/null 2>&1 || true
        "${run_pkill[@]}" -9 -u "${target_user}" -x HandBrakeCLI >/dev/null 2>&1 || true
    else
        "${run_pkill[@]}" -9 -x makemkvcon >/dev/null 2>&1 || true
        "${run_pkill[@]}" -9 -x mmccextr >/dev/null 2>&1 || true
        "${run_pkill[@]}" -9 -x HandBrakeCLI >/dev/null 2>&1 || true
    fi
    echo "Stopped ripper processes."
}

kill_makemkv() {
    # Terminate only MakeMKV processes (used when cancelling a queued pre-extraction
    # while HandBrakeCLI is actively transcoding another disc).
    local target_user="${1:-kiosk}"
    local run_pkill=(pkill)
    if command -v aa-exec >/dev/null 2>&1; then
        run_pkill=(aa-exec -p unconfined -- pkill)
    fi
    if id "${target_user}" >/dev/null 2>&1; then
        "${run_pkill[@]}" -9 -u "${target_user}" -x makemkvcon >/dev/null 2>&1 || true
        "${run_pkill[@]}" -9 -u "${target_user}" -x mmccextr >/dev/null 2>&1 || true
    else
        "${run_pkill[@]}" -9 -x makemkvcon >/dev/null 2>&1 || true
        "${run_pkill[@]}" -9 -x mmccextr >/dev/null 2>&1 || true
    fi
    echo "Stopped MakeMKV processes."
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
    eject-disc)
        eject_disc
        ;;
    move-to-library)
        move_to_library "${2:-}" "${3:-}"
        ;;
    kill-rippers)
        kill_rippers "${2:-kiosk}"
        ;;
    kill-makemkv)
        kill_makemkv "${2:-kiosk}"
        ;;
    *)
        echo "Usage: $0 {install-makemkv|install-handbrake|install-all|eject-disc|move-to-library <src.mkv> <dest_dir>|kill-rippers [user]|kill-makemkv [user]}" >&2
        exit 1
        ;;
esac
