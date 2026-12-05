#!/usr/bin/env bash
# ==============================================================================
# travel-router-helper.sh
# Privileged networking helper for the StreamingDevice-Host Travel Router Plugin.
# Manages:
#   - NetworkManager Wi-Fi AP Hotspot or Wired Shared DHCP LAN (10.42.0.1/24)
#   - Private Internet Access (PIA) OpenVPN tunnel (tun0)
#   - IPv4 forwarding, NAT masquerading (TR_NAT), and strict VPN Kill Switch (TR_FORWARD)
# ==============================================================================

set -euo pipefail

ACTION="${1:-status}"
PID_FILE="/run/streaming-travel-router-ovpn.pid"
LOG_FILE="/tmp/streaming-travel-router-ovpn.log"
STATE_FILE="/run/streaming-travel-router.state"
CONN_NAME="streaming-travel-lan"

cleanup_wan_input_for_cmd() {
    local cmd="$1"
    command -v "${cmd}" >/dev/null 2>&1 || return 0
    local rules
    rules="$("${cmd}" -S INPUT 2>/dev/null | grep -E " -j TR_WAN_INPUT(\s|$)" || true)"
    if [[ -n "${rules}" ]]; then
        while IFS= read -r rule; do
            [[ -z "${rule}" ]] && continue
            local del_rule="${rule/-A INPUT/-D INPUT}"
            # shellcheck disable=SC2086
            "${cmd}" ${del_rule} >/dev/null 2>&1 || true
        done <<< "${rules}"
    fi
    "${cmd}" -F TR_WAN_INPUT 2>/dev/null || true
    "${cmd}" -X TR_WAN_INPUT 2>/dev/null || true
}

apply_wan_stealth_firewall() {
    local wan_if="$1"
    local vpn_if="${2:-tun_pia0}"

    cleanup_wan_input_for_cmd iptables
    cleanup_wan_input_for_cmd ip6tables

    if command -v iptables >/dev/null 2>&1; then
        iptables -N TR_WAN_INPUT 2>/dev/null || iptables -F TR_WAN_INPUT
        iptables -A TR_WAN_INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
        iptables -A TR_WAN_INPUT -p udp --sport 67 --dport 68 -j ACCEPT
        iptables -A TR_WAN_INPUT -j DROP

        [[ -n "${wan_if}" && "${wan_if}" != "lo" ]] && iptables -I INPUT 1 -i "${wan_if}" -j TR_WAN_INPUT
        [[ -n "${vpn_if}" && "${vpn_if}" != "lo" ]] && iptables -I INPUT 1 -i "${vpn_if}" -j TR_WAN_INPUT
    fi

    if command -v ip6tables >/dev/null 2>&1; then
        ip6tables -N TR_WAN_INPUT 2>/dev/null || ip6tables -F TR_WAN_INPUT
        ip6tables -A TR_WAN_INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
        ip6tables -A TR_WAN_INPUT -p icmpv6 --icmpv6-type 133 -j ACCEPT
        ip6tables -A TR_WAN_INPUT -p icmpv6 --icmpv6-type 134 -j ACCEPT
        ip6tables -A TR_WAN_INPUT -p icmpv6 --icmpv6-type 135 -j ACCEPT
        ip6tables -A TR_WAN_INPUT -p icmpv6 --icmpv6-type 136 -j ACCEPT
        ip6tables -A TR_WAN_INPUT -p udp --sport 547 --dport 546 -j ACCEPT
        ip6tables -A TR_WAN_INPUT -j DROP

        [[ -n "${wan_if}" && "${wan_if}" != "lo" ]] && ip6tables -I INPUT 1 -i "${wan_if}" -j TR_WAN_INPUT
        [[ -n "${vpn_if}" && "${vpn_if}" != "lo" ]] && ip6tables -I INPUT 1 -i "${vpn_if}" -j TR_WAN_INPUT
    fi
}

cleanup_firewall() {
    cleanup_wan_input_for_cmd iptables
    cleanup_wan_input_for_cmd ip6tables

    iptables -D FORWARD -j TR_FORWARD 2>/dev/null || true
    iptables -F TR_FORWARD 2>/dev/null || true
    iptables -X TR_FORWARD 2>/dev/null || true

    iptables -t nat -D POSTROUTING -j TR_NAT 2>/dev/null || true
    iptables -t nat -F TR_NAT 2>/dev/null || true
    iptables -t nat -X TR_NAT 2>/dev/null || true
}

stop_openvpn() {
    if [[ -f "${PID_FILE}" ]]; then
        local pid
        pid="$(cat "${PID_FILE}" 2>/dev/null || true)"
        if [[ -n "${pid}" ]] && kill -0 "${pid}" 2>/dev/null; then
            kill "${pid}" 2>/dev/null || true
            for _ in {1..15}; do
                kill -0 "${pid}" 2>/dev/null || break
                sleep 0.2
            done
            kill -9 "${pid}" 2>/dev/null || true
        fi
        rm -f "${PID_FILE}"
    fi
    pkill -f "openvpn.*streaming-travel-router" 2>/dev/null || true
}

stop_lan() {
    nmcli connection down "${CONN_NAME}" >/dev/null 2>&1 || true
    nmcli connection delete "${CONN_NAME}" >/dev/null 2>&1 || true
}

case "${ACTION}" in
    install-deps)
        export DEBIAN_FRONTEND=noninteractive
        apt-get update -y
        apt-get install -y --no-install-recommends openvpn iptables dnsmasq-base curl unzip jq ca-certificates
        echo "Dependencies installed."
        ;;

    start)
        CFG_JSON="${2:-}"
        if [[ -z "${CFG_JSON}" || ! -f "${CFG_JSON}" ]]; then
            echo "Missing config file path" >&2
            exit 1
        fi

        WAN_IF="$(jq -r '.wanInterface // empty' "${CFG_JSON}")"
        LAN_IF="$(jq -r '.lanInterface // empty' "${CFG_JSON}")"
        LAN_TYPE="$(jq -r '.lanType // "wifi"' "${CFG_JSON}")"
        SSID="$(jq -r '.ssid // "Rowe-Travel-VPN"' "${CFG_JSON}")"
        WIFI_PASS="$(jq -r '.wifiPassword // empty' "${CFG_JSON}")"
        WIFI_BAND="$(jq -r '.band // "bg"' "${CFG_JSON}")"
        OVPN_FILE="$(jq -r '.ovpnPath // empty' "${CFG_JSON}")"
        AUTH_FILE="$(jq -r '.authPath // empty' "${CFG_JSON}")"
        KILL_SWITCH="$(jq -r 'if .killSwitch == false then "0" else "1" end' "${CFG_JSON}")"

        if [[ -z "${WAN_IF}" || -z "${LAN_IF}" ]]; then
            echo "Both WAN and LAN interfaces must be selected." >&2
            exit 1
        fi
        if [[ "${WAN_IF}" == "${LAN_IF}" ]]; then
            echo "WAN and LAN must use two different network interfaces." >&2
            exit 1
        fi
        if [[ ! -f "${OVPN_FILE}" ]]; then
            echo "Selected PIA OpenVPN profile not found: ${OVPN_FILE}" >&2
            exit 1
        fi
        if [[ ! -f "${AUTH_FILE}" ]]; then
            echo "PIA credentials file missing." >&2
            exit 1
        fi

        # Clean any previous session first
        cleanup_firewall
        stop_openvpn
        stop_lan

        echo "Enabling IPv4 packet forwarding..."
        sysctl -w net.ipv4.ip_forward=1 >/dev/null

        # 1. Start Private Internet Access OpenVPN Tunnel FIRST so WAN has internet & DNS
        echo "Connecting to Private Internet Access VPN..."
        rm -f "${LOG_FILE}"
        touch "${LOG_FILE}"
        chmod 0644 "${LOG_FILE}"

        OVPN_DIR="$(dirname "${OVPN_FILE}")"
        openvpn \
            --cd "${OVPN_DIR}" \
            --config "${OVPN_FILE}" \
            --auth-user-pass "${AUTH_FILE}" \
            --auth-nocache \
            --data-ciphers AES-128-GCM:AES-256-GCM:AES-128-CBC:AES-256-CBC \
            --data-ciphers-fallback aes-128-cbc \
            --remote-random \
            --resolv-retry 5 \
            --server-poll-timeout 6 \
            --dev tun_pia0 \
            --script-security 2 \
            --daemon streaming-travel-router \
            --writepid "${PID_FILE}" \
            --log "${LOG_FILE}"

        # Wait up to 22 seconds for tun_pia0 to come up and complete initialization
        TUN_READY=0
        for _ in {1..44}; do
            if grep -q "Initialization Sequence Completed" "${LOG_FILE}" 2>/dev/null && ip link show tun_pia0 >/dev/null 2>&1; then
                TUN_READY=1
                break
            fi
            if grep -q -E "AUTH_FAILED|Cannot resolve host|TLS Error" "${LOG_FILE}" 2>/dev/null; then
                break
            fi
            sleep 0.5
        done

        if [[ "${TUN_READY}" -ne 1 ]]; then
            ERR_TAIL="$(tail -n 6 "${LOG_FILE}" 2>/dev/null || echo 'OpenVPN failed to connect')"
            stop_openvpn
            echo "PIA VPN connection failed: ${ERR_TAIL}" >&2
            exit 1
        fi
        echo "PIA VPN tunnel (tun_pia0) is UP!"

        # 2. Configure LAN Hotspot (Wi-Fi AP) or Shared Wired LAN via NetworkManager
        nmcli device set "${LAN_IF}" managed yes >/dev/null 2>&1 || true
        nmcli device disconnect "${LAN_IF}" >/dev/null 2>&1 || true

        if [[ "${LAN_TYPE}" == "wifi" ]]; then
            if [[ "${#WIFI_PASS}" -lt 8 ]]; then
                stop_openvpn
                echo "Wi-Fi password must be at least 8 characters." >&2
                exit 1
            fi
            rfkill unblock wifi >/dev/null 2>&1 || true
            nmcli radio wifi on >/dev/null 2>&1 || true
            echo "Starting Wi-Fi Access Point '${SSID}' on ${LAN_IF}..."
            nmcli connection add type wifi ifname "${LAN_IF}" con-name "${CONN_NAME}" autoconnect no ssid "${SSID}" \
                802-11-wireless.mode ap \
                802-11-wireless.band "${WIFI_BAND}" \
                ipv4.method shared \
                ipv4.addresses 10.42.0.1/24 \
                ipv6.method ignore \
                wifi-sec.key-mgmt wpa-psk \
                wifi-sec.proto rsn \
                wifi-sec.pairwise ccmp \
                wifi-sec.group ccmp \
                wifi-sec.psk "${WIFI_PASS}" >/dev/null
        else
            echo "Starting shared DHCP LAN server on Ethernet interface ${LAN_IF}..."
            nmcli connection add type ethernet ifname "${LAN_IF}" con-name "${CONN_NAME}" autoconnect no \
                ipv4.method shared \
                ipv4.addresses 10.42.0.1/24 \
                ipv6.method ignore >/dev/null
        fi

        if ! nmcli connection up "${CONN_NAME}" >/dev/null 2>&1; then
            stop_lan
            stop_openvpn
            echo "Failed to start LAN network on ${LAN_IF}. Ensure ${LAN_IF} supports AP/shared mode." >&2
            exit 1
        fi

        # 3. Apply NAT Masquerade & VPN Kill-Switch Firewall Rules (inserted at top of FORWARD)
        echo "Applying PIA VPN NAT routing & Kill Switch on ${LAN_IF} -> tun_pia0..."
        iptables -N TR_FORWARD 2>/dev/null || iptables -F TR_FORWARD
        iptables -C FORWARD -j TR_FORWARD 2>/dev/null || iptables -I FORWARD 1 -j TR_FORWARD

        iptables -A TR_FORWARD -i tun_pia0 -o "${LAN_IF}" -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
        iptables -A TR_FORWARD -i "${LAN_IF}" -o tun_pia0 -j ACCEPT
        if [[ "${KILL_SWITCH}" == "1" ]]; then
            # Block LAN clients from ever forwarding directly out WAN_IF or any non-VPN interface
            iptables -A TR_FORWARD -i "${LAN_IF}" ! -o tun_pia0 -j REJECT --reject-with icmp-net-prohibited
        fi

        iptables -t nat -N TR_NAT 2>/dev/null || iptables -t nat -F TR_NAT
        iptables -t nat -C POSTROUTING -j TR_NAT 2>/dev/null || iptables -t nat -I POSTROUTING 1 -j TR_NAT
        iptables -t nat -A TR_NAT -o tun_pia0 -j MASQUERADE

        # 4. Drop all unsolicited inbound traffic on WAN & VPN interfaces (stealth lockdown)
        echo "Engaging WAN stealth lockdown on ${WAN_IF} and tun_pia0..."
        apply_wan_stealth_firewall "${WAN_IF}" "tun_pia0"

        cat > "${STATE_FILE}" <<EOF
WAN_IF=${WAN_IF}
LAN_IF=${LAN_IF}
LAN_TYPE=${LAN_TYPE}
SSID=${SSID}
KILL_SWITCH=${KILL_SWITCH}
WAN_STEALTH=1
STARTED_AT=$(date -Iseconds)
EOF
        echo "Travel Router is active! Device is stealth-locked on WAN and all LAN traffic is tunneled through PIA VPN."
        ;;

    stop)
        echo "Stopping Travel Router & restoring network rules..."
        cleanup_firewall
        stop_lan
        stop_openvpn
        rm -f "${STATE_FILE}"
        echo "Travel Router stopped cleanly."
        ;;

    status)
        TUN_UP=false
        LAN_UP=false
        if ip link show tun_pia0 >/dev/null 2>&1; then
            TUN_UP=true
        fi
        if nmcli -t -f NAME connection show --active 2>/dev/null | grep -qx "${CONN_NAME}"; then
            LAN_UP=true
        fi
        printf '{"tunUp":%s,"lanUp":%s}\n' "${TUN_UP}" "${LAN_UP}"
        ;;

    *)
        echo "Unknown action: ${ACTION}" >&2
        exit 1
        ;;
esac
