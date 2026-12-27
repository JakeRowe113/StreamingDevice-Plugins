#!/usr/bin/env python3
"""
discord-desktop/x11-helper.py (v1.0.0)
Zero-dependency X11 / EWMH window manager helper for Openbox (uses system libX11.so.6).

Commands:
  list                     -> JSON list of all Vesktop/Discord top-level X11 windows
  focus <wid> [maximize]   -> Unminimize, optionally maximize, raise & activate window
  minimize <wid>           -> Iconify (minimize) window without affecting sibling windows
  pin-popout <wid> <x> <y> <w> <h>
                           -> Unmaximize + remove fullscreen + move/resize + add ABOVE + raise
  raise <wid>              -> Add ABOVE + XRaiseWindow (without stealing focus)
"""
import ctypes
import json
import os
import sys
import time

CLIENT_MESSAGE = 33
SUBSTRUCTURE_MASK = (1 << 20) | (1 << 19)  # SubstructureRedirectMask | SubstructureNotifyMask
XA_ATOM = 4
XA_CARDINAL = 6
XA_STRING = 31
XA_WINDOW = 33


class XClientMessageEventData(ctypes.Union):
    _fields_ = [
        ("b", ctypes.c_char * 20),
        ("s", ctypes.c_short * 10),
        ("l", ctypes.c_long * 5),
    ]


class XClientMessageEvent(ctypes.Structure):
    _fields_ = [
        ("type", ctypes.c_int),
        ("serial", ctypes.c_ulong),
        ("send_event", ctypes.c_int),
        ("display", ctypes.c_void_p),
        ("window", ctypes.c_ulong),
        ("message_type", ctypes.c_ulong),
        ("format", ctypes.c_int),
        ("data", XClientMessageEventData),
    ]


class XEvent(ctypes.Union):
    _fields_ = [
        ("xclient", XClientMessageEvent),
        ("pad", ctypes.c_long * 24),
    ]


class X11Client:
    def __init__(self):
        self.x11 = ctypes.CDLL("libX11.so.6")
        self._bind_prototypes()
        display_name = os.environ.get("DISPLAY", ":0").encode("utf-8")
        self.dpy = self.x11.XOpenDisplay(display_name)
        if not self.dpy:
            raise RuntimeError(f"Cannot open X11 display {display_name.decode('utf-8', 'ignore')}")
        self.screen = self.x11.XDefaultScreen(self.dpy)
        self.root = self.x11.XRootWindow(self.dpy, self.screen)
        self._atoms = {}

    def _bind_prototypes(self):
        x = self.x11
        x.XOpenDisplay.argtypes = [ctypes.c_char_p]
        x.XOpenDisplay.restype = ctypes.c_void_p
        x.XCloseDisplay.argtypes = [ctypes.c_void_p]
        x.XCloseDisplay.restype = ctypes.c_int
        x.XDefaultScreen.argtypes = [ctypes.c_void_p]
        x.XDefaultScreen.restype = ctypes.c_int
        x.XRootWindow.argtypes = [ctypes.c_void_p, ctypes.c_int]
        x.XRootWindow.restype = ctypes.c_ulong
        x.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
        x.XInternAtom.restype = ctypes.c_ulong
        x.XGetWindowProperty.argtypes = [
            ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong,
            ctypes.c_long, ctypes.c_long, ctypes.c_int, ctypes.c_ulong,
            ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_int),
            ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong),
            ctypes.POINTER(ctypes.c_void_p),
        ]
        x.XGetWindowProperty.restype = ctypes.c_int
        x.XFree.argtypes = [ctypes.c_void_p]
        x.XFree.restype = ctypes.c_int
        x.XSendEvent.argtypes = [
            ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int,
            ctypes.c_long, ctypes.POINTER(XEvent),
        ]
        x.XSendEvent.restype = ctypes.c_int
        x.XMapWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        x.XMapRaised.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        x.XRaiseWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        x.XIconifyWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int]
        x.XMoveResizeWindow.argtypes = [
            ctypes.c_void_p, ctypes.c_ulong,
            ctypes.c_int, ctypes.c_int, ctypes.c_uint, ctypes.c_uint,
        ]
        x.XGetGeometry.argtypes = [
            ctypes.c_void_p, ctypes.c_ulong,
            ctypes.POINTER(ctypes.c_ulong),
            ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int),
            ctypes.POINTER(ctypes.c_uint), ctypes.POINTER(ctypes.c_uint),
            ctypes.POINTER(ctypes.c_uint), ctypes.POINTER(ctypes.c_uint),
        ]
        x.XGetGeometry.restype = ctypes.c_int
        x.XTranslateCoordinates.argtypes = [
            ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong,
            ctypes.c_int, ctypes.c_int,
            ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int),
            ctypes.POINTER(ctypes.c_ulong),
        ]
        x.XTranslateCoordinates.restype = ctypes.c_int
        x.XFlush.argtypes = [ctypes.c_void_p]
        x.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]

    def close(self):
        if self.dpy:
            self.x11.XSync(self.dpy, 0)
            self.x11.XCloseDisplay(self.dpy)
            self.dpy = None

    def atom(self, name):
        if name not in self._atoms:
            self._atoms[name] = self.x11.XInternAtom(self.dpy, name.encode("utf-8"), 0)
        return self._atoms[name]

    def get_prop_raw(self, wid, prop_atom, req_type=0):
        actual_type = ctypes.c_ulong()
        actual_format = ctypes.c_int()
        nitems = ctypes.c_ulong()
        bytes_after = ctypes.c_ulong()
        prop_ptr = ctypes.c_void_p()
        rc = self.x11.XGetWindowProperty(
            self.dpy, wid, prop_atom,
            0, 65536, 0, req_type,
            ctypes.byref(actual_type), ctypes.byref(actual_format),
            ctypes.byref(nitems), ctypes.byref(bytes_after),
            ctypes.byref(prop_ptr),
        )
        if rc != 0 or not prop_ptr.value:
            return actual_type.value, actual_format.value, b"", 0
        try:
            count = nitems.value
            fmt = actual_format.value
            if fmt == 32:
                # Xlib returns 32-bit properties as array of C longs
                arr = (ctypes.c_ulong * count).from_address(prop_ptr.value)
                return actual_type.value, fmt, list(arr), count
            if fmt == 8:
                raw = ctypes.string_at(prop_ptr.value, count)
                return actual_type.value, fmt, raw, count
            return actual_type.value, fmt, b"", 0
        finally:
            self.x11.XFree(prop_ptr)

    def get_window_str(self, wid, prop_name):
        _, fmt, raw, _ = self.get_prop_raw(wid, self.atom(prop_name), 0)
        if fmt == 8 and isinstance(raw, (bytes, bytearray)):
            return raw.replace(b"\x00", b" ").decode("utf-8", "ignore").strip()
        return ""

    def get_window_ulongs(self, wid, prop_name):
        _, fmt, vals, _ = self.get_prop_raw(wid, self.atom(prop_name), 0)
        if fmt == 32 and isinstance(vals, list):
            return vals
        return []

    def get_geometry(self, wid):
        root_out = ctypes.c_ulong()
        x = ctypes.c_int()
        y = ctypes.c_int()
        w = ctypes.c_uint()
        h = ctypes.c_uint()
        bw = ctypes.c_uint()
        depth = ctypes.c_uint()
        if not self.x11.XGetGeometry(
            self.dpy, wid, ctypes.byref(root_out),
            ctypes.byref(x), ctypes.byref(y),
            ctypes.byref(w), ctypes.byref(h),
            ctypes.byref(bw), ctypes.byref(depth),
        ):
            return 0, 0, 0, 0
        abs_x = ctypes.c_int()
        abs_y = ctypes.c_int()
        child = ctypes.c_ulong()
        if self.x11.XTranslateCoordinates(
            self.dpy, wid, self.root, 0, 0,
            ctypes.byref(abs_x), ctypes.byref(abs_y), ctypes.byref(child)
        ):
            return abs_x.value, abs_y.value, w.value, h.value
        return x.value, y.value, w.value, h.value

    def send_client_msg(self, wid, msg_atom, data_longs):
        ev = XEvent()
        ev.xclient.type = CLIENT_MESSAGE
        ev.xclient.send_event = 1
        ev.xclient.display = self.dpy
        ev.xclient.window = wid
        ev.xclient.message_type = msg_atom
        ev.xclient.format = 32
        for idx in range(min(5, len(data_longs))):
            ev.xclient.data.l[idx] = int(data_longs[idx])
        self.x11.XSendEvent(self.dpy, self.root, 0, SUBSTRUCTURE_MASK, ctypes.byref(ev))
        self.x11.XFlush(self.dpy)

    def wm_state(self, wid, action, atom1, atom2=0):
        self.send_client_msg(wid, self.atom("_NET_WM_STATE"), [action, atom1, atom2, 1, 0])

    def list_discord_windows(self):
        client_list = self.get_window_ulongs(self.root, "_NET_CLIENT_LIST")
        a_max_v = self.atom("_NET_WM_STATE_MAXIMIZED_VERT")
        a_max_h = self.atom("_NET_WM_STATE_MAXIMIZED_HORZ")
        a_above = self.atom("_NET_WM_STATE_ABOVE")
        a_hidden = self.atom("_NET_WM_STATE_HIDDEN")

        matches = []
        for wid in client_list:
            wm_class = self.get_window_str(wid, "WM_CLASS")
            title = self.get_window_str(wid, "_NET_WM_NAME") or self.get_window_str(wid, "WM_NAME")
            low_cls = wm_class.lower()
            low_title = title.lower()

            # Match Vesktop or official Discord desktop windows (never StreamingDevice Electron windows)
            if "streaming" in low_cls or "streamingdevice" in low_title:
                continue
            if "vesktop" not in low_cls and "discord" not in low_cls:
                continue
            if "discord stream" in low_title or "discord call overlay" in low_title or "discord desktop" in low_title:
                continue

            states = set(self.get_window_ulongs(wid, "_NET_WM_STATE"))
            pids = self.get_window_ulongs(wid, "_NET_WM_PID")
            pid = int(pids[0]) if pids else 0
            x, y, w, h = self.get_geometry(wid)
            matches.append({
                "wid": int(wid),
                "title": title,
                "wmClass": wm_class,
                "pid": pid,
                "isPopout": ("popout" in low_title),
                "maximized": (a_max_v in states) or (a_max_h in states),
                "above": (a_above in states),
                "hidden": (a_hidden in states),
                "x": x,
                "y": y,
                "width": w,
                "height": h,
            })

        # If 2+ windows exist and none explicitly says "popout" in title, treat the newest/secondary
        # non-main window as popout (e.g. Discord sometimes names popouts by channel name)
        if len(matches) >= 2 and not any(m["isPopout"] for m in matches):
            for idx in range(1, len(matches)):
                matches[idx]["isPopout"] = True

        return matches

    def focus_window(self, wid, maximize=True):
        self.x11.XMapRaised(self.dpy, wid)
        self.wm_state(wid, 0, self.atom("_NET_WM_STATE_HIDDEN"))
        if maximize:
            self.wm_state(wid, 1, self.atom("_NET_WM_STATE_MAXIMIZED_VERT"), self.atom("_NET_WM_STATE_MAXIMIZED_HORZ"))
        self.send_client_msg(wid, self.atom("_NET_ACTIVE_WINDOW"), [1, 0, 0, 0, 0])
        self.x11.XRaiseWindow(self.dpy, wid)

    def minimize_window(self, wid):
        self.wm_state(wid, 0, self.atom("_NET_WM_STATE_ABOVE"))
        self.x11.XIconifyWindow(self.dpy, wid, self.screen)

    def pin_popout(self, wid, x=None, y=None, w=None, h=None):
        self.x11.XMapWindow(self.dpy, wid)
        self.wm_state(wid, 0, self.atom("_NET_WM_STATE_HIDDEN"))
        self.wm_state(wid, 0, self.atom("_NET_WM_STATE_FULLSCREEN"))
        self.wm_state(wid, 0, self.atom("_NET_WM_STATE_MAXIMIZED_VERT"), self.atom("_NET_WM_STATE_MAXIMIZED_HORZ"))
        self.wm_state(wid, 1, self.atom("_NET_WM_STATE_ABOVE"))
        self.x11.XSync(self.dpy, 0)
        if x is not None and y is not None and w is not None and h is not None:
            # Give Openbox a brief tick to finish unmaximizing before moving/resizing
            time.sleep(0.06)
            self.x11.XMoveResizeWindow(self.dpy, wid, int(x), int(y), max(240, int(w)), max(180, int(h)))
        self.x11.XRaiseWindow(self.dpy, wid)

    def raise_above(self, wid):
        self.wm_state(wid, 1, self.atom("_NET_WM_STATE_ABOVE"))
        self.x11.XRaiseWindow(self.dpy, wid)


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Missing command"}))
        return 1

    cmd = sys.argv[1]
    client = None
    try:
        client = X11Client()
        if cmd == "list":
            wins = client.list_discord_windows()
            print(json.dumps({"ok": True, "windows": wins}))
        elif cmd == "focus":
            wid = int(sys.argv[2], 0)
            maximize = (len(sys.argv) < 4) or (sys.argv[3] != "0")
            client.focus_window(wid, maximize=maximize)
            print(json.dumps({"ok": True}))
        elif cmd == "minimize":
            wid = int(sys.argv[2], 0)
            client.minimize_window(wid)
            print(json.dumps({"ok": True}))
        elif cmd == "pin-popout":
            wid = int(sys.argv[2], 0)
            if len(sys.argv) >= 7:
                client.pin_popout(wid, int(sys.argv[3]), int(sys.argv[4]), int(sys.argv[5]), int(sys.argv[6]))
            else:
                client.pin_popout(wid)
            print(json.dumps({"ok": True}))
        elif cmd == "raise":
            wid = int(sys.argv[2], 0)
            client.raise_above(wid)
            print(json.dumps({"ok": True}))
        else:
            print(json.dumps({"ok": False, "error": f"Unknown command: {cmd}"}))
            return 1
        return 0
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        return 1
    finally:
        if client:
            client.close()


if __name__ == "__main__":
    sys.exit(main())
