#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Classify driver failures for device detection and connection. Unknown errors retain the driver text."""

import re

# Kvaser CANlib error codes
BUSY_CODES = {"-5"}      # canERR_NOCHANNELS
PARAM_CODES = {"-1", "-21"}   # canERR_PARAM / canERR_NOTIMPL
MISSING_CODES = {"-3"}   # canERR_NOTFOUND
HW_CODES = {"-19", "-20"}     # canERR_HARDWARE / canERR_DRIVER
DRIVER_CODES = {"-8"}    # canERR_NOTINITIALIZED


def classify_open_error(detail):
    """Return (kind, description), leaving the description empty for unknown errors."""
    low = (detail or "").lower()
    codes = set(re.findall(r"error code (-?\d+)", low))

    busy_words = (
        "already open", "already in use", "is in use", "being used",
        "no channels available", "occupied", "busy",
        "permissionerror", "permission denied", "access is denied", "拒绝访问",
        "could not open port", "cannot open port",
    )
    if codes & BUSY_CODES or any(w in low for w in busy_words):
        return "busy", "Channel in use by another application. Only one application can open it at a time"

    param_words = ("error in parameter", "invalid parameter", "value out of range",
                   "not supported", "unsupported", "not implemented")
    if codes & PARAM_CODES or any(w in low for w in param_words):
        return "param", "Channel rejected these parameters (common with virtual Kvaser channels)"

    missing_words = ("no such", "not found", "notfound", "does not exist",
                     "no device", "device not found")
    if codes & MISSING_CODES or any(w in low for w in missing_words):
        return "notfound", "Channel not found. Check the device and channel number"

    hw_words = ("hardware", "device is not responding", "not responding")
    if codes & HW_CODES or any(w in low for w in hw_words):
        return "hw", "Driver reported a hardware fault. Check power, USB and indicators"

    driver_words = ("not initialized", "notinitialized", "no module named",
                    "cannot import", "dll load failed")
    if codes & DRIVER_CODES or any(w in low for w in driver_words):
        return "driver", "Driver or library unavailable. Install the driver or place its DLL in the bridge directory"

    return "unknown", ""


def is_virtual_device(name):
    """Ignore virtual adapters bundled with drivers."""
    low = (name or "").lower()
    return "virtual" in low or "虚拟" in low or "simulated" in low
