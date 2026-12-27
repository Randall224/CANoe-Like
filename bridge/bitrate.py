"""Classic CAN bitrate policy shared by detection and live connection."""
import inspect

if __package__:
    from .driver_errors import Diagnostic
else:
    from driver_errors import Diagnostic

DEFAULT_BITRATE = 250_000
MAX_BITRATE = 1_000_000
CUSTOM_BITRATE_CAPABILITY = "custom_bitrate_v1"


class BitrateError(ValueError):
    pass


def parse_bitrate(value):
    if type(value) is str:
        value = value.strip()
        if value.isascii() and value.isdecimal() and len(value) <= 7:
            value = int(value)
    if type(value) is not int or not 1 <= value <= MAX_BITRATE:
        raise BitrateError(Diagnostic("bitrate_must_be_an_integer_from", "Bitrate must be an integer from 1 to 1000000 bit/s"))
    return value


def _pcan_exact_timing(bitrate, clocks, iterate):
    # Prefer a conventional sample point, but never substitute a nearby bitrate.
    for point in (87.5, 80.0, 75.0):
        for clock in sorted(clocks):
            for timing in iterate(f_clock=clock, bitrate=bitrate, sample_point=point):
                if timing.f_clock == bitrate * timing.brp * timing.nbt:
                    return timing
    return None


def bus_bitrate_kwargs(interface, bitrate):
    bitrate = parse_bitrate(bitrate)
    if interface == "socketcan":
        # A SocketCAN interface's bitrate is configured in Linux, not by python-can.
        return {}
    if interface != "pcan":
        return {"bitrate": bitrate}

    from can.interfaces.pcan.basic import PCAN_BITRATES
    if bitrate in PCAN_BITRATES:
        return {"bitrate": bitrate}

    # Older python-can versions use 500 kbit/s for an unknown PCAN bitrate.
    # Use explicit bit timing where available; otherwise fail before opening the bus.
    import can
    from can.interfaces.pcan.pcan import PcanBus
    iterate = getattr(getattr(can, "BitTiming", None), "iterate_from_sample_point", None)
    if iterate is not None and "timing" in inspect.signature(PcanBus.__init__).parameters:
        from can.interfaces.pcan.basic import VALID_PCAN_CAN_CLOCKS
        timing = _pcan_exact_timing(bitrate, VALID_PCAN_CAN_CLOCKS, iterate)
        if timing is not None:
            return {"bitrate": bitrate, "timing": timing}
    raise BitrateError(Diagnostic("the_pcan_driver_cannot_use_exactly", "The PCAN driver cannot use exactly %d bit/s. No connection or fallback was attempted.", bitrate))
