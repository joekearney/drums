from __future__ import annotations

import numpy as np

from drums_extract.drift_guard import (
    DEFAULT_FPS,
    _detect_flagged_regions,
    _score_meter_and_downbeats,
    _sigmoid,
    resolve_with_anchors,
    solve_drift_guard,
)


def _synth_logits(
    beat_times_sec: list[float],
    duration_sec: float,
    *,
    fps: float = DEFAULT_FPS,
    meter: int = 4,
    downbeat_phase: int = 0,
    beat_peak: float = 6.0,
    bg_logit: float = -6.0,
    db_peak: float = 5.0,
) -> tuple[np.ndarray, np.ndarray]:
    n = int(round(duration_sec * fps))
    frames = np.arange(n, dtype=np.float32) / float(fps)
    beat_l = np.full(n, bg_logit, dtype=np.float32)
    db_l = np.full(n, bg_logit, dtype=np.float32)
    sigma = 0.032

    for i, bt in enumerate(beat_times_sec):
        mask = np.abs(frames - bt) <= 0.12
        gauss = np.exp(-0.5 * ((frames[mask] - bt) / sigma) ** 2).astype(np.float32)
        beat_l[mask] = np.maximum(beat_l[mask], bg_logit + (beat_peak - bg_logit) * gauss)
        if (i - downbeat_phase) % meter == 0:
            db_l[mask] = np.maximum(db_l[mask], bg_logit + (db_peak - bg_logit) * gauss)
    return beat_l, db_l


def test_constant_grid_auto_classify_and_integer_snap() -> None:
    # 119.00 BPM studio track with tiny 2 ms jitter
    rng = np.random.default_rng(42)
    period = 60.0 / 119.0
    beat_times = [2.0 + i * period + float(rng.uniform(-0.002, 0.002)) for i in range(80)]
    dur = beat_times[-1] + 4.0
    beat_l, db_l = _synth_logits(beat_times, dur, meter=4)

    bm = solve_drift_guard(beat_l, db_l, track_id="trk-studio")
    assert bm["schemaVersion"] == 1
    assert bm["status"] == "draft"
    assert bm["gridInfo"]["autoMode"] == "constant-grid"
    assert bm["gridInfo"]["chosenMode"] == "constant-grid"
    assert bm["gridInfo"]["snappedToInteger"] is True
    assert bm["gridInfo"]["snappedBpm"] == 119.0
    assert bm["downbeatInfo"]["meter"] == 4
    # Mandatory unaccented default
    assert bm["solverKnobs"]["defaultClickStyle"]["accentDownbeat"] is False

    # 0.0% IBI jitter on constant grid
    times = np.array([b["timeSec"] for b in bm["beats"]])
    ibis = np.diff(times)
    max_j = float(np.max(np.abs(np.diff(ibis)) / ibis[:-1]) * 100.0)
    assert max_j < 0.01


def test_silence_and_adaptive_accelerando_flags() -> None:
    # Intro silence (4s), live accelerando 114 -> 122 BPM, trailing silence (5s)
    t = 4.0
    beat_times = []
    while t < 64.0:
        beat_times.append(t)
        frac = (t - 4.0) / 60.0
        bpm = 114.0 + 8.0 * frac
        t += 60.0 / bpm
    dur = 69.0
    beat_l, db_l = _synth_logits(beat_times, dur, meter=4)

    bm = solve_drift_guard(beat_l, db_l, track_id="trk-live")
    assert bm["gridInfo"]["autoMode"] == "adaptive-tempo"
    kinds = {f["kind"] for f in bm["flaggedRegions"]}
    assert "intro_silence" in kinds
    assert "trailing_silence" in kinds


def test_phase_mismatch_detected_on_modulation_and_split_recovers() -> None:
    # 0..35s at 130 BPM, 35..65s at 83.3 BPM (2ManyKicks-like modulation)
    beat_times = []
    t = 1.0
    while t < 35.0:
        beat_times.append(t)
        t += 60.0 / 130.0
    while t < 64.0:
        beat_times.append(t)
        t += 60.0 / 83.33
    beat_l, db_l = _synth_logits(beat_times, 66.0, meter=4)

    bm = solve_drift_guard(beat_l, db_l, track_id="trk-mod")
    # Build a synthetic bad grid on the modulated half to directly test phase_mismatch detector
    bad_times = np.array([b["timeSec"] for b in bm["beats"] if b["timeSec"] < 34.0])
    bad_confs = np.full(bad_times.size, 0.9)
    p = _sigmoid(beat_l)
    db_info = {"meter": 4, "phase": 0, "phaseMargin": 0.8, "meterScores": {"4": 0.8}, "ambiguousBars": []}
    flags = _detect_flagged_regions(
        bad_times,
        bad_confs,
        p,
        DEFAULT_FPS,
        66.0,
        1.0,
        64.0,
        0.0,
        0.0,
        db_info,
    )
    assert any(f["kind"] == "phase_mismatch" and f["startSec"] >= 30.0 for f in flags)

    # Split at 35s recovers both tempos
    bm_split = solve_drift_guard(
        beat_l,
        db_l,
        track_id="trk-mod",
        section_splits=[{"timeSec": 35.0}],
    )
    sec1_ibis = np.diff([b["timeSec"] for b in bm_split["beats"] if 5.0 <= b["timeSec"] <= 30.0])
    sec2_ibis = np.diff([b["timeSec"] for b in bm_split["beats"] if 40.0 <= b["timeSec"] <= 60.0])
    assert abs(60.0 / float(np.median(sec1_ibis)) - 130.0) < 3.0
    assert abs(60.0 / float(np.median(sec2_ibis)) - 83.33) < 4.0


def test_audit_fix_1_ambiguous_bars_not_truncated_past_bar_20() -> None:
    # 32 bars (128 beats) at 120 BPM; make bars 24..28 have zero downbeat signal.
    period = 0.5
    beat_times = np.array([1.0 + i * period for i in range(128)], dtype=np.float64)
    n = int(round((beat_times[-1] + 2.0) * DEFAULT_FPS))
    db_p = np.full(n, 0.05, dtype=np.float32)
    for bar in range(32):
        if 24 <= bar <= 28:
            continue
        f = int(round(beat_times[bar * 4] * DEFAULT_FPS))
        if 0 <= f < n:
            db_p[f] = 0.95

    db_info, _, _, _ = _score_meter_and_downbeats(beat_times, db_p, DEFAULT_FPS)
    amb = db_info["ambiguousBars"]
    assert all(b in amb for b in (24, 25, 26, 27, 28))

    # Even if >20 bars were ambiguous, NONE may be truncated before flagging.
    db_p_mostly_amb = np.full(n, 0.05, dtype=np.float32)
    for bar in range(32):
        if 0 <= bar <= 25:
            continue
        f = int(round(beat_times[bar * 4] * DEFAULT_FPS))
        if 0 <= f < n:
            db_p_mostly_amb[f] = 0.95
    db_info2, _, _, _ = _score_meter_and_downbeats(beat_times, db_p_mostly_amb, DEFAULT_FPS)
    assert len(db_info2["ambiguousBars"]) > 20
    assert 25 in db_info2["ambiguousBars"]

    p = np.full(n, 0.9, dtype=np.float32)
    flags = _detect_flagged_regions(
        beat_times,
        np.full(beat_times.size, 0.9),
        p,
        DEFAULT_FPS,
        n / DEFAULT_FPS,
        1.0,
        beat_times[-1],
        0.0,
        0.0,
        db_info2,
    )
    assert any(f["kind"] == "downbeat_uncertainty" and f["endSec"] > 45.0 for f in flags)


def test_audit_fix_2_3_4_resolve_with_anchors() -> None:
    # Build track where section 0..30s is 100 BPM and 30..60s is 150 BPM so global median ≠ local tempo!
    beat_times = []
    t = 1.0
    while t < 30.0:
        beat_times.append(t)
        t += 0.6  # 100 BPM
    while t < 58.0:
        beat_times.append(t)
        t += 0.4  # 150 BPM
    beat_l, db_l = _synth_logits(beat_times, 60.0, meter=4)

    bm = solve_drift_guard(beat_l, db_l, track_id="trk-anchor", section_splits=[{"timeSec": 30.0}])
    # Confirm local curve reflects ~150 BPM in the second half.
    assert np.median(bm["localBpmCurve1Hz"][35:50]) > 135.0

    # Pin 3 anchors in the 150 BPM region spaced at exact 0.400 s (400 ms) intervals.
    anchors = [
        {"timeSec": 40.0},
        {"timeSec": 40.4},
        {"timeSec": 40.8},
    ]
    resolved = resolve_with_anchors(bm, beat_l, db_l, anchors, fps=DEFAULT_FPS)

    new_times = np.array([b["timeSec"] for b in resolved["beats"]])
    # Audit Fix #2 & #3: exact 0.000 ms anchor hits, strictly monotonic, no corrupted endpoint interval!
    for a in anchors:
        err_ms = float(np.min(np.abs(new_times - a["timeSec"])) * 1000.0)
        assert err_ms == 0.0

    ibis = np.diff(new_times)
    assert np.all(ibis > 0.15)
    # Between 40.0 and 40.8 the local tempo is 150 BPM so there should be ~2 intervals, not 1.33.
    span_beats = new_times[(new_times >= 39.999) & (new_times <= 40.801)]
    assert span_beats.size == 3

    # Audit Fix #4: recomputed downstream fields exist and are consistent with new beats.
    assert len(resolved["localBpmCurve1Hz"]) == len(bm["localBpmCurve1Hz"])
    assert "gridInfo" in resolved and "downbeatInfo" in resolved and "flaggedRegions" in resolved
    assert sum(1 for b in resolved["beats"] if b.get("pinned")) >= 3


def test_meter_scoring_supports_all_7_meters() -> None:
    for meter in (2, 3, 4, 5, 6, 7, 12):
        n_bars = 8
        period = 0.45
        beat_times = np.array([1.0 + i * period for i in range(n_bars * meter)], dtype=np.float64)
        n = int(round((beat_times[-1] + 2.0) * DEFAULT_FPS))
        db_p = np.full(n, 0.02, dtype=np.float32)
        for bar in range(n_bars):
            f = int(round(beat_times[bar * meter] * DEFAULT_FPS))
            if 0 <= f < n:
                db_p[f] = 0.98
        info, is_db, _, _ = _score_meter_and_downbeats(beat_times, db_p, DEFAULT_FPS)
        assert str(meter) in info["meterScores"]
        if meter in (3, 4, 5, 6, 7, 12):
            # Explicit check: meter override always selects exact requested meter
            info_ov, is_db_ov, _, _ = _score_meter_and_downbeats(
                beat_times, db_p, DEFAULT_FPS, meter_override=meter
            )
            assert info_ov["meter"] == meter
            assert int(np.sum(is_db_ov)) == n_bars


def test_halftime_alternating_confidence_no_false_phase_mismatch() -> None:
    # Steady 128 BPM grid where Beat This! only fires on half-time beats (every other beat)
    period = 60.0 / 128.0
    beat_times = np.array([1.0 + i * period for i in range(64)], dtype=np.float64)
    confs = np.array([1.0 if i % 2 == 1 else 0.01 for i in range(64)], dtype=np.float64)
    dur = float(beat_times[-1] + 2.0)
    n = int(round(dur * DEFAULT_FPS))
    p = np.full(n, 0.01, dtype=np.float32)
    for i, t in enumerate(beat_times):
        if i % 2 == 1:
            f = int(round(t * DEFAULT_FPS))
            if 0 <= f < n:
                p[f] = 0.99
    db_info = {
        "meter": 4,
        "phase": 0,
        "phaseMargin": 1.0,
        "meterScores": {"4": 1.0},
        "ambiguousBars": [],
    }
    flags = _detect_flagged_regions(
        beat_times,
        confs,
        p,
        DEFAULT_FPS,
        dur,
        1.0,
        float(beat_times[-1]),
        0.0,
        0.0,
        db_info,
    )
    assert not any(f["kind"] == "phase_mismatch" for f in flags)
    assert not any(f["kind"] == "low_confidence" for f in flags)


def test_compound_meter_denominator_eight() -> None:
    # 6/8 track: ensure timeSignatures[0].denominator == 8
    n_bars = 8
    period = 0.35
    beat_times = [1.0 + i * period for i in range(n_bars * 6)]
    beat_l, db_l = _synth_logits(beat_times, beat_times[-1] + 2.0, meter=6)
    bm = solve_drift_guard(beat_l, db_l, meter_override=6)
    assert bm["timeSignatures"][0] == {"startBeatIndex": 0, "numerator": 6, "denominator": 8}
