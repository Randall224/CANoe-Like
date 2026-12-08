import unittest
from types import SimpleNamespace

from bridge.bitrate import _pcan_exact_timing, bus_bitrate_kwargs, parse_bitrate


class BitrateTests(unittest.TestCase):
    def test_integer_rates_and_no_implicit_coercion(self):
        self.assertEqual(parse_bitrate("400000"), 400000)
        self.assertEqual(parse_bitrate(250000), 250000)
        for invalid in (None, "", "250K", 2e5, True, 0, -1, 1000001, "２５００００"):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                parse_bitrate(invalid)

    def test_bitrate_keyword_and_socketcan_system_configuration(self):
        self.assertEqual(bus_bitrate_kwargs("kvaser", 400000), {"bitrate": 400000})
        self.assertEqual(bus_bitrate_kwargs("socketcan", 400000), {})

    def test_pcan_timing_never_chooses_rounded_rate(self):
        approximate = SimpleNamespace(f_clock=8000000, brp=2, nbt=11)
        exact = SimpleNamespace(f_clock=8000000, brp=2, nbt=10)
        self.assertIs(_pcan_exact_timing(400000, [8000000], lambda **_: [approximate, exact]), exact)
        self.assertIsNone(_pcan_exact_timing(400000, [8000000], lambda **_: [approximate]))
