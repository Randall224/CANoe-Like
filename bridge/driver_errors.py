#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把 CAN 驱动抛出的原始错误翻译成能看懂的原因。

python-can 打开失败时抛的是驱动原文，例如：

    CANLIBOperationError: Function canIoCtl failed - Error in parameter [Error Code -1]

这句话说明不了"是被 CANoe 占着"还是"根本没有硬件"。这里按驱动错误码归类，
给出原因与该怎么做；认不出来就原样交回原文，避免瞎猜。

被 manager.py（检测硬件）和 can_bridge.py（真正打开总线）共用。
"""

import re

# Kvaser CANlib 错误码（canlib.py：canERR_*）
BUSY_CODES = {"-5"}      # canERR_NOCHANNELS：通道都占满了
PARAM_CODES = {"-1", "-21"}   # canERR_PARAM / canERR_NOTIMPL：参数或功能不支持
MISSING_CODES = {"-3"}   # canERR_NOTFOUND：通道不存在
HW_CODES = {"-19", "-20"}     # canERR_HARDWARE / canERR_DRIVER
DRIVER_CODES = {"-8"}    # canERR_NOTINITIALIZED


def classify_open_error(detail):
    """返回 (kind, text)。

    kind: busy | param | notfound | hw | driver | unknown
    text: 给用户看的一句话；unknown 时为空字符串（调用方显示原文）。
    """
    low = (detail or "").lower()
    codes = set(re.findall(r"error code (-?\d+)", low))

    busy_words = (
        "already open", "already in use", "is in use", "being used",
        "no channels available", "occupied", "busy",
        "permissionerror", "permission denied", "access is denied", "拒绝访问",
        "could not open port", "cannot open port",
    )
    if codes & BUSY_CODES or any(w in low for w in busy_words):
        return "busy", "通道被其它程序占用（同一个通道同一时间只能被一个程序打开）"

    param_words = ("error in parameter", "invalid parameter", "value out of range",
                   "not supported", "unsupported", "not implemented")
    if codes & PARAM_CODES or any(w in low for w in param_words):
        return "param", "该通道不接受这组参数（Kvaser 虚拟通道等非真实硬件常见）"

    missing_words = ("no such", "not found", "notfound", "does not exist",
                     "no device", "device not found")
    if codes & MISSING_CODES or any(w in low for w in missing_words):
        return "notfound", "找不到这个通道（设备可能没插、已被拔出，或通道号不对）"

    hw_words = ("hardware", "device is not responding", "not responding")
    if codes & HW_CODES or any(w in low for w in hw_words):
        return "hw", "驱动报告硬件错误（检查设备供电、USB 线缆与指示灯）"

    driver_words = ("not initialized", "notinitialized", "no module named",
                    "cannot import", "dll load failed")
    if codes & DRIVER_CODES or any(w in low for w in driver_words):
        return "driver", "厂商驱动/库没准备好（安装对应驱动，或把 DLL 放到 bridge 目录）"

    return "unknown", ""


def is_virtual_device(name):
    """驱动自带的虚拟通道（如 Kvaser Virtual CAN Driver）不是真实硬件。"""
    low = (name or "").lower()
    return "virtual" in low or "虚拟" in low or "simulated" in low
