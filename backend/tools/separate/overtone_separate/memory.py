"""Process memory figures for logs and benchmarks.

On macOS the meaningful number is the *physical footprint* (what Activity Monitor shows as
"Memory"): it includes Metal/MPS buffers in unified memory, which the classic resident set
size does not.  ``proc_pid_rusage`` exposes the current and lifetime-peak footprint.
"""

from __future__ import annotations

import ctypes
import ctypes.util
import os
import resource
import sys

_RUSAGE_INFO_V4 = 4


class _RusageInfoV4(ctypes.Structure):
    _fields_ = [("ri_uuid", ctypes.c_uint8 * 16)] + [
        (name, ctypes.c_uint64)
        for name in (
            "ri_user_time", "ri_system_time", "ri_pkg_idle_wkups", "ri_interrupt_wkups", "ri_pageins",
            "ri_wired_size", "ri_resident_size", "ri_phys_footprint", "ri_proc_start_abstime",
            "ri_proc_exit_abstime", "ri_child_user_time", "ri_child_system_time", "ri_child_pkg_idle_wkups",
            "ri_child_interrupt_wkups", "ri_child_pageins", "ri_child_elapsed_abstime", "ri_diskio_bytesread",
            "ri_diskio_byteswritten", "ri_cpu_time_qos_default", "ri_cpu_time_qos_maintenance",
            "ri_cpu_time_qos_background", "ri_cpu_time_qos_utility", "ri_cpu_time_qos_legacy",
            "ri_cpu_time_qos_user_initiated", "ri_cpu_time_qos_user_interactive", "ri_billed_system_time",
            "ri_serviced_system_time", "ri_logical_writes", "ri_lifetime_max_phys_footprint", "ri_instructions",
            "ri_cycles", "ri_billed_energy", "ri_serviced_energy", "ri_interval_max_phys_footprint",
            "ri_runnable_time",
        )
    ]


def _rusage_v4() -> _RusageInfoV4 | None:
    if sys.platform != "darwin":
        return None
    try:
        lib = ctypes.CDLL(ctypes.util.find_library("proc") or "/usr/lib/libSystem.B.dylib", use_errno=True)
        info = _RusageInfoV4()
        rc = lib.proc_pid_rusage(os.getpid(), _RUSAGE_INFO_V4, ctypes.byref(info))
        return info if rc == 0 else None
    except (OSError, AttributeError):
        return None


def peak_rss_bytes() -> int:
    """Peak resident set size of this process (bytes)."""
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return int(peak if sys.platform == "darwin" else peak * 1024)


def footprint_bytes() -> tuple[int, int] | None:
    """(current, lifetime peak) physical footprint in bytes, or None where unsupported."""
    info = _rusage_v4()
    if info is None:
        return None
    return int(info.ri_phys_footprint), int(info.ri_lifetime_max_phys_footprint)


def summary() -> dict[str, float]:
    """Peak memory figures in GiB, for the final log line and benchmarks."""
    out = {"peak_rss_gib": round(peak_rss_bytes() / 2**30, 2)}
    fp = footprint_bytes()
    if fp is not None:
        out["footprint_gib"] = round(fp[0] / 2**30, 2)
        out["peak_footprint_gib"] = round(fp[1] / 2**30, 2)
    return out
