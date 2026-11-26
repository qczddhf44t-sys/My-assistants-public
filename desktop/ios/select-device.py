#!/usr/bin/env python3
"""Print the identifier of a connected physical Apple device from devicectl JSON."""
import json
import sys

data = json.load(open(sys.argv[1]))
devices = data.get("result", {}).get("devices") or data.get("devices") or []
device = sys.argv[2] if len(sys.argv) > 2 else "iPhone"
connected, paired = [], []
for item in devices:
    props = item.get("hardwareProperties") or item.get("hardware") or {}
    dev = item.get("deviceProperties") or {}
    conn = item.get("connectionProperties") or {}
    typ = str(props.get("deviceType") or props.get("platform") or item.get("deviceType") or "")
    reality = str(props.get("reality") or item.get("reality") or props.get("deviceReality") or "")
    name = str(dev.get("name") or item.get("name") or "")
    ident = str(item.get("identifier") or props.get("udid") or item.get("udid") or "")
    is_requested_device = device.casefold() in typ.casefold() or device.casefold() in name.casefold()
    is_sim = "simulat" in reality.lower() or "simulat" in typ.lower()
    is_physical = (reality.lower() == "physical" or reality == "") and not is_sim
    if not (is_requested_device and is_physical and ident):
        continue
    transport = str(conn.get("transportType") or "").lower()
    tunnel_state = str(conn.get("tunnelState") or conn.get("deviceState") or item.get("state") or "").lower()
    if transport == "wired" or tunnel_state in ("connected", "available"):
        connected.append(ident)
    else:
        paired.append(ident)
print((connected or paired or [""])[0])
