"""Pure NumPy/SciPy Drift-Guard beat & downbeat solver (BeatMapV1).

Implements §3.2 / §2.4 of docs/DRUMLESS_IMPLEMENTATION_PLAN.md including all 4 audit fixes:
  1. Never truncate downbeat_info["ambiguousBars"] to [:20] before flagging.
  2. Estimate est_beats in resolve_with_anchors() from the local tempo curve, not global median_bpm.
  3. Never overwrite t_seg[-1] = b_s when dp_inertial_beats() falls back to an earlier frame.
  4. Always recompute downbeatInfo, flaggedRegions, gridInfo, and localBpmCurve1Hz after anchor re-solving.
"""

from __future__ import annotations

import math
import time
from typing import Any

import numpy as np
from scipy.ndimage import gaussian_filter1d

DEFAULT_FPS = 50.0
DEFAULT_STIFFNESS = 140.0
SUPPORTED_METERS = (2, 3, 4, 5, 6, 7, 12)
DEFAULT_CLICK_STYLE = {
    "accentDownbeat": False,
    "countInBars": 1,
    "muteInFlaggedSilence": True,
    "volume": 0.8,
}


def _sigmoid(x: np.ndarray) -> np.ndarray:
    x_clip = np.clip(x, -40.0, 40.0)
    return 1.0 / (1.0 + np.exp(-x_clip))


def _unbiased_autocorr_fft(x: np.ndarray) -> np.ndarray:
    """Compute unbiased autocorrelation of 1D array x via FFT."""
    n = x.size
    if n < 2:
        return np.zeros((1,), dtype=np.float64)
    xd = x.astype(np.float64)
    nfft = 1 << int(math.ceil(math.log2(2 * n)))
    f = np.fft.rfft(xd, n=nfft)
    ac = np.fft.irfft(f * np.conj(f), n=nfft)[:n]
    denom = np.maximum(np.arange(n, 0, -1, dtype=np.float64), 1.0)
    return ac / denom


def _interp_ac(ac: np.ndarray, lag: float) -> float:
    if lag < 0 or lag >= ac.size - 1:
        return 0.0
    i = int(math.floor(lag))
    frac = lag - i
    return float(ac[i] * (1.0 - frac) + ac[i + 1] * frac)


def _parabolic_vertex(ym: float, y0: float, yp: float) -> float:
    denom = ym - 2.0 * y0 + yp
    if abs(denom) < 1e-12:
        return 0.0
    delta = 0.5 * (ym - yp) / denom
    return float(np.clip(delta, -0.5, 0.5))


def _detect_active_region(
    p: np.ndarray,
    fps: float,
    threshold: float = 0.15,
    pad_sec: float = 1.5,
) -> tuple[int, int, float, float]:
    """Return (start_frame, end_frame_excl, raw_first_sec, raw_last_sec)."""
    n = p.size
    if n == 0:
        return 0, 0, 0.0, 0.0
    idx = np.flatnonzero(p > threshold)
    if idx.size == 0:
        return 0, n, 0.0, n / fps
    first_f = int(idx[0])
    last_f = int(idx[-1])
    pad_f = int(round(pad_sec * fps))
    s0 = max(0, first_f - pad_f)
    s1 = min(n, last_f + pad_f + 1)
    return s0, s1, first_f / fps, last_f / fps


def _estimate_global_period(
    p_act: np.ndarray,
    fps: float,
    *,
    bpm_hint: float | None = None,
    octave_mode: str = "auto",
) -> tuple[float, list[dict[str, Any]], float, float]:
    """Estimate global beat period in frames, top-5 tempo candidates, and octave ratios."""
    if p_act.size < int(fps * 3):
        t_default = fps * 60.0 / 120.0
        return (
            t_default,
            [{"bpm": 120.0, "label": "120.0 BPM", "octaveFactor": 1.0}],
            0.0,
            0.0,
        )

    smooth = gaussian_filter1d(p_act.astype(np.float64), sigma=0.6)
    ac = _unbiased_autocorr_fft(smooth)
    ac0 = max(float(ac[0]), 1e-9)
    ac_n = ac / ac0

    lag_min = max(2, int(round(fps * 60.0 / 220.0)))
    lag_max = min(ac_n.size // 4, int(round(fps * 60.0 / 55.0)))
    if lag_max <= lag_min:
        t_default = fps * 60.0 / 120.0
        return (
            t_default,
            [{"bpm": 120.0, "label": "120.0 BPM", "octaveFactor": 1.0}],
            0.0,
            0.0,
        )

    lags = np.arange(lag_min, lag_max + 1, dtype=np.float64)
    bpms = (fps * 60.0) / lags

    scores = np.empty_like(lags)
    for k, lag in enumerate(lags):
        a1 = _interp_ac(ac_n, lag)
        a2 = _interp_ac(ac_n, 2.0 * lag)
        a3 = _interp_ac(ac_n, 3.0 * lag)
        a4 = _interp_ac(ac_n, 4.0 * lag)
        ah = _interp_ac(ac_n, 0.5 * lag)
        comb = 0.45 * a1 + 0.25 * a2 + 0.15 * a3 + 0.15 * a4 - 0.35 * max(0.0, ah - 0.25 * a1)
        prior = math.exp(-0.5 * (math.log2(bpms[k] / 120.0) / 0.65) ** 2)
        if bpm_hint is not None and bpm_hint > 0:
            hint_prior = math.exp(-0.5 * (math.log(bpms[k] / bpm_hint) / math.log(1.14)) ** 2)
            prior *= hint_prior
        scores[k] = comb * prior

    best_k = int(np.argmax(scores))
    lag_best = lags[best_k]
    if 0 < best_k < scores.size - 1:
        lag_best += _parabolic_vertex(
            float(scores[best_k - 1]),
            float(scores[best_k]),
            float(scores[best_k + 1]),
        )

    # Apply explicit octave override.
    if octave_mode == "half":
        lag_best *= 2.0
    elif octave_mode == "double":
        lag_best *= 0.5

    base_bpm = (fps * 60.0) / lag_best
    ac_t = max(_interp_ac(ac_n, lag_best), 1e-6)
    ac_half_ratio = float(np.clip(_interp_ac(ac_n, 2.0 * lag_best) / ac_t, 0.0, 2.0))
    ac_dbl_ratio = float(np.clip(_interp_ac(ac_n, 0.5 * lag_best) / ac_t, 0.0, 2.0))

    # Build top-5 tempo candidates including octave alternatives and secondary peaks.
    candidates: list[dict[str, Any]] = [
        {"bpm": round(base_bpm, 2), "label": f"{base_bpm:.1f} BPM", "octaveFactor": 1.0},
    ]
    if base_bpm * 0.5 >= 40.0:
        b = base_bpm * 0.5
        candidates.append({"bpm": round(b, 2), "label": f"{b:.1f} BPM (½×)", "octaveFactor": 0.5})
    if base_bpm * 2.0 <= 260.0:
        b = base_bpm * 2.0
        candidates.append({"bpm": round(b, 2), "label": f"{b:.1f} BPM (2×)", "octaveFactor": 2.0})

    # Secondary local maxima from comb score.
    for k in range(1, scores.size - 1):
        if scores[k] > scores[k - 1] and scores[k] >= scores[k + 1]:
            b = float(bpms[k])
            if all(abs(b - c["bpm"]) / max(c["bpm"], 1.0) > 0.05 for c in candidates):
                candidates.append({"bpm": round(b, 2), "label": f"{b:.1f} BPM", "octaveFactor": round(b / base_bpm, 3)})
                if len(candidates) >= 8:
                    break

    # Keep primary + ½× + 2× first, then fill up to 5 by score proximity.
    candidates = candidates[:5]
    return float(lag_best), candidates, ac_half_ratio, ac_dbl_ratio


def _estimate_local_tempo_curve(
    p: np.ndarray,
    fps: float,
    t_global: float,
    *,
    win_sec: float = 10.0,
    hop_sec: float = 1.0,
    n_bins: int = 29,
) -> tuple[np.ndarray, np.ndarray]:
    """Return per-frame (T_loc_frames, C_loc) using 10s/1s Viterbi-smoothed autocorr."""
    n = p.size
    if n == 0:
        return np.zeros((0,), dtype=np.float64), np.zeros((0,), dtype=np.float64)

    win_f = max(int(round(win_sec * fps)), int(round(3.0 * t_global)))
    win_f = min(win_f, n)
    hop_f = max(1, int(round(hop_sec * fps)))

    bins = np.geomspace(t_global * 0.86, t_global * 1.14, n_bins)
    log_bins = np.log(bins / t_global)

    centers: list[int] = []
    pos = win_f // 2
    while pos < n:
        centers.append(pos)
        pos += hop_f
    if not centers:
        centers = [n // 2]

    n_win = len(centers)
    emissions = np.zeros((n_win, n_bins), dtype=np.float64)
    confs = np.zeros(n_win, dtype=np.float64)

    smooth_all = gaussian_filter1d(p.astype(np.float64), sigma=0.6)
    for w_i, c in enumerate(centers):
        w0 = max(0, c - win_f // 2)
        w1 = min(n, w0 + win_f)
        seg = smooth_all[w0:w1]
        p_seg = p[w0:w1]
        if seg.size < int(2.2 * t_global):
            confs[w_i] = 0.0
            continue
        p96 = float(np.percentile(p_seg, 96))
        c_win = float(np.clip((p96 - 0.15) / 0.65, 0.0, 1.0))
        confs[w_i] = c_win
        ac = _unbiased_autocorr_fft(seg)
        ac0 = max(float(ac[0]), 1e-9)
        ac_n = ac / ac0
        raw = np.array([_interp_ac(ac_n, float(lag)) for lag in bins], dtype=np.float64)
        raw_max = float(np.max(raw))
        if raw_max > 1e-6:
            raw = np.maximum(raw, 0.0) / raw_max
        emissions[w_i] = c_win * raw - 0.35 * (log_bins**2)

    # Viterbi smoothing across windows.
    step_pen = 60.0 * (log_bins[:, None] - log_bins[None, :]) ** 2
    dp = np.zeros((n_win, n_bins), dtype=np.float64)
    back = np.zeros((n_win, n_bins), dtype=np.int32)
    dp[0] = emissions[0]
    for w_i in range(1, n_win):
        scores = dp[w_i - 1, :, None] - step_pen
        idx = np.argmax(scores, axis=0)
        back[w_i] = idx
        dp[w_i] = scores[idx, np.arange(n_bins)] + emissions[w_i]

    path = np.zeros(n_win, dtype=np.int32)
    path[-1] = int(np.argmax(dp[-1]))
    for w_i in range(n_win - 2, -1, -1):
        path[w_i] = back[w_i + 1, path[w_i + 1]]

    c_arr = np.asarray(centers, dtype=np.float64)
    frame_idx = np.arange(n, dtype=np.float64)
    t_win = bins[path]
    t_loc = np.interp(frame_idx, c_arr, t_win)
    c_loc = np.interp(frame_idx, c_arr, confs)
    return t_loc, np.clip(c_loc, 0.0, 1.0)


def _compute_emission_score(
    beat_logits: np.ndarray,
    p: np.ndarray,
    c_loc: np.ndarray,
) -> np.ndarray:
    emit = 0.65 * np.clip((beat_logits.astype(np.float64) + 4.0) / 12.0, 0.0, 1.0) + 0.35 * p.astype(np.float64)
    return (0.12 + 0.88 * c_loc) * emit * 10.0


def dp_inertial_beats(
    obs: np.ndarray,
    t_loc: np.ndarray,
    c_loc: np.ndarray,
    *,
    stiffness: float = DEFAULT_STIFFNESS,
    start_frame: int = 0,
    end_frame: int | None = None,
    min_ratio: float = 0.78,
    max_ratio: float = 1.22,
    pin_start: bool = False,
    pin_end: bool = False,
) -> np.ndarray:
    """Inertial DP in continuous logit space over [start_frame, end_frame].

    Returns integer frame indices of selected beats in ascending order.
    """
    n_total = obs.size
    if n_total == 0:
        return np.zeros((0,), dtype=np.int32)
    s0 = max(0, int(start_frame))
    s1 = n_total - 1 if end_frame is None else min(n_total - 1, int(end_frame))
    if s1 <= s0:
        return np.array([s0], dtype=np.int32)

    m = s1 - s0 + 1
    obs_s = obs[s0 : s1 + 1]
    t_s = np.maximum(t_loc[s0 : s1 + 1], 4.0)
    c_s = c_loc[s0 : s1 + 1]

    neg_inf = -1e18
    dp = np.full(m, neg_inf, dtype=np.float64)
    back = np.full(m, -1, dtype=np.int32)

    if pin_start:
        dp[0] = obs_s[0]
    else:
        init_len = min(m, int(round(1.5 * t_s[0])))
        dp[:init_len] = obs_s[:init_len]

    # Precompute integer offset bounds once.
    lo_arr = np.maximum(2, np.round(min_ratio * t_s).astype(np.int32))
    hi_arr = np.maximum(lo_arr + 1, np.round(max_ratio * t_s).astype(np.int32))
    lam_arr = stiffness * (1.0 + 2.5 * (1.0 - c_s))

    for i in range(1, m):
        lo = int(lo_arr[i])
        hi = int(hi_arr[i])
        u_start = i - hi
        u_end = i - lo + 1  # exclusive
        if u_end <= 0:
            continue
        if u_start < 0:
            u_start = 0
        prev_scores = dp[u_start:u_end]
        if prev_scores.size == 0:
            continue
        deltas = np.arange(i - u_start, i - u_end, -1, dtype=np.float64)
        pen = lam_arr[i] * (np.log(deltas / t_s[i]) ** 2)
        cand = prev_scores - pen
        best_rel = int(np.argmax(cand))
        best_val = float(cand[best_rel])
        if best_val > neg_inf * 0.5:
            val = best_val + obs_s[i]
            if val > dp[i]:
                dp[i] = val
                back[i] = u_start + best_rel

    if pin_end:
        if dp[m - 1] <= neg_inf * 0.5:
            # No reachable chain hit exact end frame: return empty so caller invokes bounded fallback.
            return np.zeros((0,), dtype=np.int32)
        cur = m - 1
    else:
        tail_start = max(0, m - int(round(1.5 * t_s[-1])))
        cur = tail_start + int(np.argmax(dp[tail_start:]))
        if dp[cur] <= neg_inf * 0.5:
            cur = int(np.argmax(dp))

    beats: list[int] = []
    while cur >= 0:
        beats.append(s0 + cur)
        cur = int(back[cur])
    beats.reverse()
    return np.asarray(beats, dtype=np.int32)


def _solve_exact_k_span(
    obs: np.ndarray,
    start_f: float,
    end_f: float,
    k_intervals: int,
    t_loc: np.ndarray,
    c_loc: np.ndarray,
    stiffness: float,
    fps: float,
) -> np.ndarray:
    """Bounded exact-K interval DP connecting exact floating-point frames [start_f, end_f]."""
    k_int = max(1, int(k_intervals))
    if k_int == 1:
        return np.array([start_f / fps, end_f / fps], dtype=np.float64)

    span_f = end_f - start_f
    avg_step = span_f / k_int
    # Generate candidate grid around each uniform beat slot within ±25% of avg_step.
    half_win = max(2, int(round(0.28 * avg_step)))
    n = obs.size
    step_list = np.linspace(start_f, end_f, k_int + 1)

    cands: list[np.ndarray] = [np.array([start_f], dtype=np.float64)]
    for idx in range(1, k_int):
        c0 = int(round(step_list[idx]))
        lo = max(int(math.floor(start_f)) + 1, c0 - half_win)
        hi = min(int(math.ceil(end_f)) - 1, c0 + half_win)
        if hi < lo:
            cands.append(np.array([step_list[idx]], dtype=np.float64))
        else:
            cands.append(np.arange(lo, hi + 1, dtype=np.float64))
    cands.append(np.array([end_f], dtype=np.float64))

    dp = [np.full(c.size, -1e18, dtype=np.float64) for c in cands]
    back = [np.full(c.size, -1, dtype=np.int32) for c in cands]
    dp[0][0] = 0.0

    for j in range(1, k_int + 1):
        prev_c = cands[j - 1]
        cur_c = cands[j]
        for ci, cf in enumerate(cur_c):
            cf_i = int(np.clip(round(cf), 0, n - 1))
            t_ref = max(float(t_loc[cf_i]), 4.0)
            lam = stiffness * (1.0 + 2.5 * (1.0 - float(c_loc[cf_i])))
            emit = float(obs[cf_i]) if j < k_int else 0.0
            deltas = cf - prev_c
            valid = deltas >= max(2.0, 0.55 * avg_step)
            if not np.any(valid):
                continue
            pen = np.where(valid, lam * (np.log(np.maximum(deltas, 1.0) / t_ref) ** 2), 1e18)
            scores = dp[j - 1] - pen
            bi = int(np.argmax(scores))
            dp[j][ci] = float(scores[bi]) + emit
            back[j][ci] = bi

    if dp[-1][0] <= -1e17:
        # Pure linear fallback preserves exact endpoints with zero interval corruption.
        return step_list / fps

    frames = np.empty(k_int + 1, dtype=np.float64)
    cur_idx = 0
    for j in range(k_int, -1, -1):
        frames[j] = cands[j][cur_idx]
        if j > 0:
            cur_idx = int(back[j][cur_idx])
    frames[0] = start_f
    frames[-1] = end_f
    return frames / fps


def _refine_subframe_times(
    beat_frames: np.ndarray,
    beat_logits: np.ndarray,
    p: np.ndarray,
    fps: float,
) -> tuple[np.ndarray, np.ndarray]:
    """3-point parabolic refinement on beat_logits around chosen peaks (p >= 0.30)."""
    n = beat_logits.size
    m = beat_frames.size
    times = np.empty(m, dtype=np.float64)
    confs = np.empty(m, dtype=np.float64)

    for i, f_raw in enumerate(beat_frames):
        f = int(np.clip(f_raw, 0, n - 1))
        # Snap to immediate ±1 frame peak if strictly higher.
        best_f = f
        if f > 0 and beat_logits[f - 1] > beat_logits[best_f]:
            best_f = f - 1
        if f + 1 < n and beat_logits[f + 1] > beat_logits[best_f]:
            best_f = f + 1
        conf = float(p[best_f])
        offset = 0.0
        if conf >= 0.30 and 0 < best_f < n - 1:
            offset = _parabolic_vertex(
                float(beat_logits[best_f - 1]),
                float(beat_logits[best_f]),
                float(beat_logits[best_f + 1]),
            )
        times[i] = (best_f + offset) / fps
        confs[i] = conf
    return times, confs


def _rts_kalman_smooth(
    times: np.ndarray,
    confs: np.ndarray,
    *,
    obs_sigma: float = 0.014,
    q_t: float = 0.002,
    q_ibi: float = 0.002,
    pinned_mask: np.ndarray | None = None,
) -> np.ndarray:
    """Confidence-weighted RTS Kalman smoother on state [t_i, ibi_i]."""
    m = times.size
    if m <= 2:
        return times.copy()

    ibis = np.diff(times)
    init_ibi = float(np.median(ibis)) if ibis.size > 0 else 0.5
    if init_ibi <= 0.05:
        init_ibi = 0.5

    x_filt = np.zeros((m, 2), dtype=np.float64)
    p_filt = np.zeros((m, 2, 2), dtype=np.float64)
    x_pred = np.zeros((m, 2), dtype=np.float64)
    p_pred = np.zeros((m, 2, 2), dtype=np.float64)

    f_mat = np.array([[1.0, 1.0], [0.0, 1.0]], dtype=np.float64)
    q_mat = np.array([[q_t**2, 0.0], [0.0, q_ibi**2]], dtype=np.float64)
    eye2 = np.eye(2, dtype=np.float64)

    # Initial state
    x_filt[0] = np.array([times[0], init_ibi], dtype=np.float64)
    p_filt[0] = np.array([[obs_sigma**2, 0.0], [0.0, 0.04**2]], dtype=np.float64)

    for i in range(1, m):
        # Predict
        xp = f_mat @ x_filt[i - 1]
        pp = f_mat @ p_filt[i - 1] @ f_mat.T + q_mat
        x_pred[i] = xp
        p_pred[i] = pp

        # Measurement variance
        if pinned_mask is not None and bool(pinned_mask[i]):
            r_var = 1e-10
        else:
            p_eff = float(np.clip(confs[i], 0.04, 1.0))
            r_var = (obs_sigma**2) / (p_eff**2)

        innov = times[i] - xp[0]
        s_var = pp[0, 0] + r_var
        k_gain = pp[:, 0] / s_var
        x_filt[i] = xp + k_gain * innov
        # Joseph-form-like simple update
        kh = np.array([[k_gain[0], 0.0], [k_gain[1], 0.0]], dtype=np.float64)
        p_filt[i] = (eye2 - kh) @ pp

    # Backward RTS pass
    x_smooth = x_filt.copy()
    for i in range(m - 2, -1, -1):
        pp_next = p_pred[i + 1]
        det = pp_next[0, 0] * pp_next[1, 1] - pp_next[0, 1] * pp_next[1, 0]
        if abs(det) < 1e-18:
            continue
        inv_pp = np.array(
            [[pp_next[1, 1], -pp_next[0, 1]], [-pp_next[1, 0], pp_next[0, 0]]],
            dtype=np.float64,
        ) / det
        g_mat = p_filt[i] @ f_mat.T @ inv_pp
        x_smooth[i] = x_filt[i] + g_mat @ (x_smooth[i + 1] - x_pred[i + 1])

    out = x_smooth[:, 0]
    if pinned_mask is not None:
        out = np.where(pinned_mask, times, out)
    # Guarantee strictly increasing timestamps.
    for i in range(1, m):
        if out[i] <= out[i - 1] + 0.05:
            if pinned_mask is not None and bool(pinned_mask[i]):
                continue
            out[i] = out[i - 1] + 0.05
    return out


def _irls_linear_fit(indices: np.ndarray, times: np.ndarray, n_iter: int = 8) -> tuple[float, float]:
    """Robust IRLS (Huber) linear fit: times ≈ t0 + indices * period."""
    k = indices.astype(np.float64)
    y = times.astype(np.float64)
    if k.size < 2:
        return (float(y[0]) if y.size else 0.0), 0.5

    # Initial OLS fit
    k_mean = float(np.mean(k))
    y_mean = float(np.mean(y))
    denom = float(np.sum((k - k_mean) ** 2))
    period = float(np.sum((k - k_mean) * (y - y_mean)) / max(denom, 1e-9))
    t0 = y_mean - period * k_mean

    delta = 0.015  # 15 ms Huber transition
    for _ in range(n_iter):
        res = y - (t0 + k * period)
        abs_r = np.abs(res)
        w = np.where(abs_r <= delta, 1.0, delta / np.maximum(abs_r, 1e-9))
        w_sum = float(np.sum(w))
        if w_sum < 1e-9:
            break
        k_w = float(np.sum(w * k) / w_sum)
        y_w = float(np.sum(w * y) / w_sum)
        denom = float(np.sum(w * (k - k_w) ** 2))
        if denom < 1e-9:
            break
        period = float(np.sum(w * (k - k_w) * (y - y_w)) / denom)
        t0 = y_w - period * k_w
    return float(t0), float(max(period, 0.05))


def _classify_and_fit_grid(
    times: np.ndarray,
    confs: np.ndarray,
    mode_override: str,
) -> tuple[np.ndarray, dict[str, Any]]:
    """Auto-classify constant-grid vs adaptive-tempo and optionally snap to integer BPM."""
    m = times.size
    if m < 4:
        med_bpm = 120.0 if m < 2 else float(60.0 / max(np.median(np.diff(times)), 0.05))
        return times.copy(), {
            "autoMode": "adaptive-tempo",
            "chosenMode": "adaptive-tempo" if mode_override == "auto" else mode_override,
            "snappedBpm": None,
            "snappedToInteger": False,
            "medianBpm": round(med_bpm, 3),
            "hcResMedMs": 0.0,
            "hcResP95Ms": 0.0,
            "driftBpmPerMin": 0.0,
        }

    ibis = np.diff(times)
    med_ibi = float(np.median(ibis))
    median_bpm = 60.0 / max(med_ibi, 0.05)

    hc_mask = confs >= 0.70
    if int(np.sum(hc_mask)) < 8:
        hc_mask = np.ones(m, dtype=bool)
    hc_idx = np.flatnonzero(hc_mask)
    hc_times = times[hc_idx]

    # Compute drift BPM/min using linear fit on high-confidence local BPM samples.
    if m >= 16:
        mid_t = 0.5 * (times[:-1] + times[1:])
        bpm_inst = 60.0 / np.maximum(ibis, 0.05)
        hc_pair = hc_mask[:-1] & hc_mask[1:]
        ok_b = hc_pair & (bpm_inst > median_bpm * 0.7) & (bpm_inst < median_bpm * 1.3)
        if int(np.sum(ok_b)) < 8:
            ok_b = (bpm_inst > median_bpm * 0.7) & (bpm_inst < median_bpm * 1.3)
        if int(np.sum(ok_b)) >= 8:
            t_min = (mid_t[ok_b] - mid_t[ok_b][0]) / 60.0
            span_min = max(float(t_min[-1] - t_min[0]), 0.1)
            if span_min >= 0.1:
                slope = float(np.polyfit(t_min, bpm_inst[ok_b], 1)[0])
                drift_bpm_per_min = slope
            else:
                drift_bpm_per_min = 0.0
        else:
            drift_bpm_per_min = 0.0
    else:
        drift_bpm_per_min = 0.0

    t0, period = _irls_linear_fit(hc_idx, hc_times)
    res_ms = np.abs(hc_times - (t0 + hc_idx * period)) * 1000.0
    hc_res_med_ms = float(np.median(res_ms))
    hc_res_p95_ms = float(np.percentile(res_ms, 95))

    auto_mode = (
        "constant-grid"
        if (hc_res_med_ms <= 8.5 and hc_res_p95_ms <= 24.0 and abs(drift_bpm_per_min) <= 0.15)
        else "adaptive-tempo"
    )
    chosen_mode = auto_mode if mode_override == "auto" else mode_override

    raw_bpm = 60.0 / period
    snapped_to_integer = False
    snapped_bpm: float | None = None
    final_t0 = t0
    final_period = period

    if chosen_mode == "constant-grid":
        nearest_int = float(round(raw_bpm))
        if abs(raw_bpm - nearest_int) <= 0.08:
            int_period = 60.0 / nearest_int
            int_t0 = float(np.median(hc_times - hc_idx * int_period))
            int_res_ms = np.abs(hc_times - (int_t0 + hc_idx * int_period)) * 1000.0
            int_med = float(np.median(int_res_ms))
            if abs(int_med - hc_res_med_ms) <= 3.0:
                snapped_to_integer = True
                snapped_bpm = nearest_int
                final_t0 = int_t0
                final_period = int_period
                hc_res_med_ms = int_med
                hc_res_p95_ms = float(np.percentile(int_res_ms, 95))
        if snapped_bpm is None:
            snapped_bpm = round(raw_bpm, 3)

    if chosen_mode == "constant-grid":
        grid_times = final_t0 + np.arange(m, dtype=np.float64) * final_period
    else:
        grid_times = times.copy()

    return grid_times, {
        "autoMode": auto_mode,
        "chosenMode": chosen_mode,
        "snappedBpm": round(snapped_bpm, 3) if snapped_bpm is not None else None,
        "snappedToInteger": snapped_to_integer,
        "medianBpm": round(median_bpm, 3),
        "hcResMedMs": round(hc_res_med_ms, 2),
        "hcResP95Ms": round(hc_res_p95_ms, 2),
        "driftBpmPerMin": round(drift_bpm_per_min, 3),
    }


def _extract_downbeat_anchor_indices(
    anchors: list[dict[str, Any]] | None,
    times: np.ndarray,
    *,
    max_dist_sec: float = 0.15,
) -> list[int]:
    if not anchors or times.size == 0:
        return []
    indices: set[int] = set()
    for a in anchors:
        if not bool(a.get("isDownbeat")):
            continue
        at = float(a.get("timeSec", -1.0))
        if at < 0.0:
            continue
        nearest = int(np.argmin(np.abs(times - at)))
        if abs(float(times[nearest]) - at) <= max_dist_sec:
            indices.add(nearest)
    return sorted(indices)


def _score_meter_and_downbeats(
    times: np.ndarray,
    db_p: np.ndarray,
    fps: float,
    *,
    meter_override: str | int = "auto",
    downbeat_phase_offset: int = 0,
    downbeat_anchors: list[int] | None = None,
) -> tuple[dict[str, Any], np.ndarray, np.ndarray, np.ndarray]:
    """Score meters {2,3,4,5,6,7,12} and assign (isDownbeat, barIndex, beatInBar).

    Audit Fix #1: NEVER truncates downbeatInfo['ambiguousBars'] to [:20].
    """
    m = times.size
    n_frames = db_p.size
    db_at_beat = np.zeros(m, dtype=np.float64)
    for i, t in enumerate(times):
        f = int(round(t * fps))
        lo = max(0, f - 1)
        hi = min(n_frames, f + 2)
        if hi > lo:
            db_at_beat[i] = float(np.max(db_p[lo:hi]))

    meter_scores: dict[str, float] = {}
    best_meter = 4
    best_score = -1e9
    best_phase = 0
    best_margin = 0.0

    candidates = (
        (int(meter_override),)
        if meter_override != "auto" and str(meter_override).isdigit()
        else SUPPORTED_METERS
    )

    for meter in candidates:
        phase_scores = []
        for ph in range(meter):
            in_mask = np.zeros(m, dtype=bool)
            in_mask[ph::meter] = True
            if not np.any(in_mask) or np.all(in_mask):
                phase_scores.append(0.0)
                continue
            sc = float(np.mean(db_at_beat[in_mask]) - np.mean(db_at_beat[~in_mask]))
            phase_scores.append(sc)
        sorted_sc = sorted(phase_scores, reverse=True)
        top_sc = sorted_sc[0]
        second_sc = sorted_sc[1] if len(sorted_sc) > 1 else 0.0
        margin = max(0.0, top_sc - second_sc)
        adj_sc = top_sc
        if meter == 4:
            adj_sc += 0.03
        elif meter == 2:
            adj_sc -= 0.04
        elif meter in (7, 12):
            adj_sc -= 0.025
        meter_scores[str(meter)] = round(float(top_sc), 4)
        if adj_sc > best_score:
            best_score = adj_sc
            best_meter = meter
            best_phase = int(np.argmax(phase_scores))
            best_margin = margin

    shifted_db_anchors = (
        sorted(
            {
                int(idx) + int(downbeat_phase_offset)
                for idx in downbeat_anchors
                if 0 <= int(idx) + int(downbeat_phase_offset) < m
            }
        )
        if downbeat_anchors
        else []
    )

    is_downbeat = np.zeros(m, dtype=bool)
    bar_index = np.zeros(m, dtype=np.int32)
    beat_in_bar = np.zeros(m, dtype=np.int32)

    if shifted_db_anchors:
        first_origin = shifted_db_anchors[0]
        phase = first_origin % best_meter
        reset_set = set(shifted_db_anchors)
        active_origin = first_origin
        for i in range(m):
            if i in reset_set:
                active_origin = i
            is_downbeat[i] = (i - active_origin) % best_meter == 0
    else:
        phase = (best_phase + int(downbeat_phase_offset)) % best_meter
        for i in range(m):
            is_downbeat[i] = (i - phase) % best_meter == 0

    cur_bar = -1
    cur_bib = 0
    for i in range(m):
        if bool(is_downbeat[i]):
            cur_bar += 1
            cur_bib = 0
        else:
            if cur_bar < 0:
                cur_bar = 0
                cur_bib = (i - phase) % best_meter
            else:
                cur_bib += 1
        bar_index[i] = max(0, cur_bar)
        beat_in_bar[i] = cur_bib

    # Audit Fix #1: collect ALL ambiguous bars across the entire song (no [:20] slice!).
    ambiguous_bars: list[int] = []
    db_indices = np.flatnonzero(is_downbeat)
    for b_idx, start_i in enumerate(db_indices):
        end_i = int(db_indices[b_idx + 1]) if b_idx + 1 < db_indices.size else m
        p0 = float(db_at_beat[start_i])
        if end_i > start_i + 1:
            p_other = float(np.max(db_at_beat[start_i + 1 : end_i]))
        else:
            p_other = 0.0
        if p0 < 0.40 or (p0 - p_other) < 0.15:
            ambiguous_bars.append(int(bar_index[start_i]))

    downbeat_info = {
        "meter": int(best_meter),
        "phase": int(phase),
        "phaseMargin": round(float(best_margin), 4),
        "meterScores": meter_scores,
        "ambiguousBars": ambiguous_bars,
    }
    return downbeat_info, is_downbeat, bar_index, beat_in_bar


def _build_local_bpm_curve_1hz(times: np.ndarray, duration_sec: float) -> list[float]:
    """Compute 1 Hz instantaneous BPM curve across [0, duration_sec]."""
    n_sec = max(1, int(math.ceil(duration_sec)))
    if times.size < 2:
        return [120.0] * n_sec
    ibis = np.diff(times)
    bpms = 60.0 / np.maximum(ibis, 0.05)
    mids = 0.5 * (times[:-1] + times[1:])
    grid_t = np.arange(n_sec, dtype=np.float64) + 0.5
    curve = np.interp(grid_t, mids, bpms, left=bpms[0], right=bpms[-1])
    return [round(float(v), 2) for v in curve]


def _detect_flagged_regions(
    times: np.ndarray,
    confs: np.ndarray,
    p: np.ndarray,
    fps: float,
    duration_sec: float,
    raw_first_sec: float,
    raw_last_sec: float,
    ac_half_ratio: float,
    ac_dbl_ratio: float,
    downbeat_info: dict[str, Any],
    section_splits: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Detect intro/trailing silence, octave ambiguity, low confidence, jumps, downbeat uncertainty, and phase mismatch."""
    flags: list[dict[str, Any]] = []
    fid = 0

    def _add(
        kind: str,
        severity: str,
        start_sec: float,
        end_sec: float,
        reason: str,
        metric: float | None = None,
    ) -> None:
        nonlocal fid
        fid += 1
        entry: dict[str, Any] = {
            "id": f"flag-{fid:04d}",
            "kind": kind,
            "severity": severity,
            "startSec": round(max(0.0, start_sec), 3),
            "endSec": round(min(duration_sec, max(start_sec, end_sec)), 3),
            "reason": reason,
        }
        if metric is not None:
            entry["metric"] = round(float(metric), 4)
        flags.append(entry)

    # Intro / trailing silence
    if raw_first_sec > 2.0:
        _add(
            "intro_silence",
            "info",
            0.0,
            raw_first_sec,
            f"Intro silence / no strong pulse until {raw_first_sec:.1f}s",
            raw_first_sec,
        )
    if duration_sec - raw_last_sec > 2.0:
        _add(
            "trailing_silence",
            "info",
            raw_last_sec,
            duration_sec,
            f"Trailing silence from {raw_last_sec:.1f}s to {duration_sec:.1f}s",
            duration_sec - raw_last_sec,
        )

    # Octave ambiguity
    if ac_half_ratio > 0.72 or ac_dbl_ratio > 0.72:
        ratio = max(ac_half_ratio, ac_dbl_ratio)
        which = "half-time (½×)" if ac_half_ratio >= ac_dbl_ratio else "double-time (2×)"
        _add(
            "octave_ambiguity",
            "warning",
            0.0,
            duration_sec,
            f"Strong {which} autocorrelation peak (ratio {ratio:.2f})",
            ratio,
        )

    m = times.size
    if m == 0:
        return flags

    # Low-confidence contiguous runs (require >= 2 consecutive beats so alternating
    # half-time grooves like [0.01, 1.0, 0.01, 1.0] do not emit 100+ single-beat flags).
    i = 0
    while i < m:
        if confs[i] < 0.50:
            j = i
            min_c = float(confs[i])
            while j + 1 < m and confs[j + 1] < 0.50:
                j += 1
                min_c = min(min_c, float(confs[j]))
            if j > i:
                sev = "critical" if min_c < 0.25 else "warning"
                _add(
                    "low_confidence",
                    sev,
                    float(times[i]),
                    float(times[j]),
                    f"Low beat confidence ({j - i + 1} beats, min p={min_c:.2f})",
                    min_c,
                )
            i = j + 1
        else:
            i += 1

    # Tempo jumps (> ±4% warning, > ±8% critical)
    if m >= 3:
        ibis = np.diff(times)
        j = 0
        while j < ibis.size - 1:
            rel = abs(float(ibis[j + 1] - ibis[j])) / max(float(ibis[j]), 0.05)
            if rel > 0.04:
                sev = "critical" if rel > 0.08 else "warning"
                _add(
                    "tempo_jump",
                    sev,
                    float(times[j]),
                    float(times[j + 2]),
                    f"Beat interval jump {rel * 100.0:.1f}%",
                    rel * 100.0,
                )
            j += 1

    # Phase mismatch & sustained tempo-modulation detector (catches 07 Too Many Kicks ~215-225s).
    # Distinguish genuine off-phase/modulated sections from steady half-time grooves
    # ([0.01, 1.0, 0.01, 1.0]) where p75 ~ 1.0 and local BPM matches global median BPM.
    ref_bpm = 60.0 / max(float(np.median(np.diff(times))), 0.05) if m >= 2 else 120.0
    win_sec = 8.0
    hop_sec = 2.0
    t_cur = 0.0
    pm_windows: list[tuple[float, float, float]] = []
    while t_cur + win_sec <= duration_sec:
        f0 = int(round(t_cur * fps))
        f1 = min(p.size, int(round((t_cur + win_sec) * fps)))
        if f1 > f0:
            win_max_p = float(np.max(p[f0:f1]))
            if win_max_p > 0.70:
                in_win = (times >= t_cur) & (times < t_cur + win_sec)
                n_in = int(np.sum(in_win))
                if n_in < 2:
                    pm_windows.append((t_cur, t_cur + win_sec, 0.0))
                else:
                    p75_c = float(np.percentile(confs[in_win], 75))
                    med_c = float(np.median(confs[in_win]))
                    w_times = times[in_win]
                    w_bpm = 60.0 / max(float(np.median(np.diff(w_times))), 0.05)
                    bpm_dev = abs(w_bpm - ref_bpm) / max(ref_bpm, 1.0)
                    if p75_c < 0.25 or (med_c < 0.25 and bpm_dev > 0.15):
                        pm_windows.append((t_cur, t_cur + win_sec, med_c))
        t_cur += hop_sec

    if pm_windows:
        cur_s, cur_e, cur_min = pm_windows[0]
        for ws, we, mc in pm_windows[1:]:
            if ws <= cur_e + 0.5:
                cur_e = max(cur_e, we)
                cur_min = min(cur_min, mc)
            else:
                _add(
                    "phase_mismatch",
                    "critical",
                    cur_s,
                    cur_e,
                    f"Model sees strong beats (p>0.70) off the current grid (placed med p={cur_min:.2f}) — try Split Section",
                    cur_min,
                )
                cur_s, cur_e, cur_min = ws, we, mc
        _add(
            "phase_mismatch",
            "critical",
            cur_s,
            cur_e,
            f"Model sees strong beats (p>0.70) off the current grid (placed med p={cur_min:.2f}) — try Split Section",
            cur_min,
        )

    # Downbeat uncertainty (uses FULL non-truncated ambiguousBars list — Audit Fix #1!)
    margin = float(downbeat_info["phaseMargin"])
    if margin < 0.15:
        _add(
            "downbeat_uncertainty",
            "warning",
            0.0,
            duration_sec,
            f"Global downbeat phase margin is low ({margin:.2f})",
            margin,
        )

    amb = sorted(set(int(b) for b in downbeat_info["ambiguousBars"]))
    meter = max(1, int(downbeat_info["meter"]))
    if amb:
        run_s = amb[0]
        run_e = amb[0]
        for b in amb[1:] + [amb[-1] + 999]:
            if b == run_e + 1:
                run_e = b
            else:
                if run_e - run_s + 1 >= 2:
                    s_idx = min(m - 1, run_s * meter)
                    e_idx = min(m - 1, (run_e + 1) * meter - 1)
                    if e_idx >= s_idx:
                        _add(
                            "downbeat_uncertainty",
                            "warning",
                            float(times[s_idx]),
                            float(times[e_idx]),
                            f"Ambiguous downbeat across bars {run_s + 1}–{run_e + 1}",
                            float(run_e - run_s + 1),
                        )
                run_s = b
                run_e = b

    if section_splits:
        for sp in section_splits:
            t_sp = float(sp.get("timeSec", 0.0))
            _add(
                "tempo_change",
                "info",
                max(0.0, t_sp - 0.5),
                min(duration_sec, t_sp + 0.5),
                f"Section split at {t_sp:.2f}s",
                t_sp,
            )

    flags.sort(key=lambda f: (f["startSec"], f["kind"]))
    return flags


def _assemble_beats_list(
    times: np.ndarray,
    confs: np.ndarray,
    is_downbeat: np.ndarray,
    bar_index: np.ndarray,
    beat_in_bar: np.ndarray,
    pinned_indices: set[int] | None = None,
) -> list[dict[str, Any]]:
    beats: list[dict[str, Any]] = []
    pinned_set = pinned_indices or set()
    for i in range(times.size):
        entry: dict[str, Any] = {
            "timeSec": round(float(times[i]), 6),
            "confidence": round(float(confs[i]), 4),
            "isDownbeat": bool(is_downbeat[i]),
            "barIndex": int(bar_index[i]),
            "beatInBar": int(beat_in_bar[i]),
        }
        if i in pinned_set:
            entry["pinned"] = True
        if confs[i] < 0.25 and i not in pinned_set:
            entry["inferred"] = True
        beats.append(entry)
    return beats


def _solve_section(
    beat_logits: np.ndarray,
    p: np.ndarray,
    fps: float,
    *,
    bpm_hint: float | None = None,
    octave_mode: str = "auto",
    mode_override: str = "auto",
    stiffness: float = DEFAULT_STIFFNESS,
    time_offset_sec: float = 0.0,
) -> tuple[np.ndarray, np.ndarray, dict[str, Any], list[dict[str, Any]], float, float, float, float]:
    """Solve one contiguous section of logits."""
    n = beat_logits.size
    dur_sec = n / fps
    s0, s1, raw_first_sec, raw_last_sec = _detect_active_region(p, fps)
    p_act = p[s0:s1]

    t_global, candidates, ac_half_ratio, ac_dbl_ratio = _estimate_global_period(
        p_act,
        fps,
        bpm_hint=bpm_hint,
        octave_mode=octave_mode,
    )
    t_loc, c_loc = _estimate_local_tempo_curve(p, fps, t_global)
    obs = _compute_emission_score(beat_logits, p, c_loc)

    beat_frames = dp_inertial_beats(
        obs,
        t_loc,
        c_loc,
        stiffness=stiffness,
        start_frame=s0,
        end_frame=max(s0, s1 - 1),
    )
    if beat_frames.size == 0:
        beat_frames = np.arange(s0, max(s0 + 1, s1), max(4, int(round(t_global))), dtype=np.int32)

    times, confs = _refine_subframe_times(beat_frames, beat_logits, p, fps)
    times = _rts_kalman_smooth(times, confs)
    times, grid_info = _classify_and_fit_grid(times, confs, mode_override)

    # Re-sample confidences after constant-grid snap.
    if grid_info["chosenMode"] == "constant-grid":
        for i, t in enumerate(times):
            f = int(round(t * fps))
            if 0 <= f < n:
                lo = max(0, f - 1)
                hi = min(n, f + 2)
                confs[i] = float(np.max(p[lo:hi]))

    times_shifted = times + time_offset_sec
    return (
        times_shifted,
        confs,
        grid_info,
        candidates,
        ac_half_ratio,
        ac_dbl_ratio,
        raw_first_sec + time_offset_sec,
        raw_last_sec + time_offset_sec if raw_last_sec <= dur_sec else time_offset_sec + dur_sec,
    )


def solve_drift_guard(
    beat_logits: np.ndarray,
    downbeat_logits: np.ndarray,
    *,
    fps: float = DEFAULT_FPS,
    track_id: str = "trk-local",
    beatmap_id: str | None = None,
    revision: int = 1,
    base_revision: int | None = None,
    status: str = "draft",
    bpm_hint: float | None = None,
    octave_mode: str = "auto",
    mode_override: str = "auto",
    meter_override: str | int = "auto",
    downbeat_phase_offset: int = 0,
    stiffness: float = DEFAULT_STIFFNESS,
    global_offset_ms: float = 0.0,
    section_splits: list[dict[str, Any]] | None = None,
    anchors: list[dict[str, Any]] | None = None,
    default_click_style: dict[str, Any] | None = None,
    extraction_config: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Run full Drift-Guard CPU solver and return a BeatMapV1 dictionary."""
    t_start = time.perf_counter()
    beat_l = np.asarray(beat_logits, dtype=np.float32).reshape(-1)
    db_l = np.asarray(downbeat_logits, dtype=np.float32).reshape(-1)
    n = min(beat_l.size, db_l.size)
    beat_l = beat_l[:n]
    db_l = db_l[:n]
    p = _sigmoid(beat_l)
    db_p = _sigmoid(db_l)
    duration_sec = float(n / fps)

    splits = sorted(
        [s for s in (section_splits or []) if 0.5 < float(s.get("timeSec", 0.0)) < duration_sec - 0.5],
        key=lambda s: float(s["timeSec"]),
    )

    if not splits:
        (
            times,
            confs,
            grid_info,
            candidates,
            ac_half_ratio,
            ac_dbl_ratio,
            raw_first_sec,
            raw_last_sec,
        ) = _solve_section(
            beat_l,
            p,
            fps,
            bpm_hint=bpm_hint,
            octave_mode=octave_mode,
            mode_override=mode_override,
            stiffness=stiffness,
        )
    else:
        boundaries = [0.0] + [float(s["timeSec"]) for s in splits] + [duration_sec]
        all_t: list[np.ndarray] = []
        all_c: list[np.ndarray] = []
        candidates = []
        ac_half_ratio = 0.0
        ac_dbl_ratio = 0.0
        raw_first_sec = 0.0
        raw_last_sec = duration_sec

        for idx in range(len(boundaries) - 1):
            t0_s = boundaries[idx]
            t1_s = boundaries[idx + 1]
            f0 = max(0, int(round(t0_s * fps)))
            f1 = min(n, int(round(t1_s * fps)))
            if f1 - f0 < int(fps):
                continue
            sp_cfg = splits[idx - 1] if idx > 0 else {}
            sec_hint = sp_cfg.get("bpmHint", bpm_hint)
            sec_mode = sp_cfg.get("modeOverride", mode_override)
            t_sec, c_sec, _gi, cand_sec, ah, ad, rf, rl = _solve_section(
                beat_l[f0:f1],
                p[f0:f1],
                fps,
                bpm_hint=float(sec_hint) if sec_hint is not None else None,
                octave_mode=octave_mode,
                mode_override=str(sec_mode),
                stiffness=stiffness,
                time_offset_sec=f0 / fps,
            )
            if idx == 0:
                candidates = cand_sec
                ac_half_ratio = ah
                ac_dbl_ratio = ad
                raw_first_sec = rf
            raw_last_sec = rl
            all_t.append(t_sec)
            all_c.append(c_sec)

        times = np.concatenate(all_t) if all_t else np.zeros((0,), dtype=np.float64)
        confs = np.concatenate(all_c) if all_c else np.zeros((0,), dtype=np.float64)
        # Keep merged adaptive mode when section splits are active.
        _, grid_info = _classify_and_fit_grid(times, confs, "adaptive-tempo")

    db_anchor_indices = _extract_downbeat_anchor_indices(anchors, times)
    downbeat_info, is_downbeat, bar_index, beat_in_bar = _score_meter_and_downbeats(
        times,
        db_p,
        fps,
        meter_override=meter_override,
        downbeat_phase_offset=downbeat_phase_offset,
        downbeat_anchors=db_anchor_indices,
    )
    local_bpm_curve = _build_local_bpm_curve_1hz(times, duration_sec)
    flagged = _detect_flagged_regions(
        times,
        confs,
        p,
        fps,
        duration_sec,
        raw_first_sec,
        raw_last_sec,
        ac_half_ratio,
        ac_dbl_ratio,
        downbeat_info,
        section_splits=splits,
    )

    click_style = dict(DEFAULT_CLICK_STYLE)
    if default_click_style:
        click_style.update(default_click_style)
    # Lock default unaccented click unless explicitly overridden.
    if default_click_style is None or "accentDownbeat" not in default_click_style:
        click_style["accentDownbeat"] = False

    ext_cfg = {
        "tracker": "beat-this-final0",
        "solver": "drift-guard-v1",
        "inputSource": "full_mix",
        "resampler": "soxr_hq",
    }
    if extraction_config:
        ext_cfg.update(extraction_config)

    bm_id = beatmap_id or f"{track_id}-rev-{revision:04d}"
    beatmap: dict[str, Any] = {
        "schemaVersion": 1,
        "id": bm_id,
        "trackId": track_id,
        "revision": int(revision),
        "status": status if status in ("draft", "approved") else "draft",
        "durationSec": round(duration_sec, 6),
        "globalOffsetMs": float(global_offset_ms),
        "extractionConfig": ext_cfg,
        "solverKnobs": {
            "modeOverride": mode_override,
            "bpmHint": float(bpm_hint) if bpm_hint is not None else None,
            "octaveMode": octave_mode,
            "meterOverride": meter_override,
            "downbeatPhaseOffset": int(downbeat_phase_offset),
            "stiffness": float(stiffness),
            "defaultClickStyle": click_style,
        },
        "gridInfo": grid_info,
        "downbeatInfo": downbeat_info,
        "tempoCandidates": candidates,
        "sectionSplits": splits,
        "timeSignatures": [
            {
                "startBeatIndex": 0,
                "numerator": int(downbeat_info["meter"]),
                "denominator": 8 if int(downbeat_info["meter"]) in (6, 7, 12) else 4,
            }
        ],
        "beats": _assemble_beats_list(times, confs, is_downbeat, bar_index, beat_in_bar),
        "anchors": list(anchors or []),
        "flaggedRegions": flagged,
        "localBpmCurve1Hz": local_bpm_curve,
    }
    if base_revision is not None:
        beatmap["baseRevision"] = int(base_revision)

    # Apply anchors via fast path if provided at solve time.
    if anchors:
        beatmap = resolve_with_anchors(
            beatmap,
            beat_l,
            db_l,
            anchors,
            fps=fps,
            stiffness=stiffness,
            meter_override=meter_override,
            downbeat_phase_offset=downbeat_phase_offset,
            mode_override=mode_override,
        )

    beatmap["solveTimeMs"] = round((time.perf_counter() - t_start) * 1000.0, 2)
    return beatmap


def _build_local_tempo_from_curve(
    local_bpm_curve_1hz: list[float],
    n_frames: int,
    fps: float,
    fallback_bpm: float,
) -> tuple[np.ndarray, np.ndarray]:
    if not local_bpm_curve_1hz:
        t_val = fps * 60.0 / max(fallback_bpm, 30.0)
        return np.full(n_frames, t_val, dtype=np.float64), np.full(n_frames, 0.5, dtype=np.float64)
    sec_centers = np.arange(len(local_bpm_curve_1hz), dtype=np.float64) + 0.5
    frame_sec = np.arange(n_frames, dtype=np.float64) / fps
    bpm_arr = np.interp(frame_sec, sec_centers, np.asarray(local_bpm_curve_1hz, dtype=np.float64))
    t_loc = (fps * 60.0) / np.clip(bpm_arr, 30.0, 300.0)
    return t_loc, np.full(n_frames, 0.5, dtype=np.float64)


def _solve_bounded_span(
    obs: np.ndarray,
    beat_logits: np.ndarray,
    p: np.ndarray,
    t_loc: np.ndarray,
    c_loc: np.ndarray,
    fps: float,
    start_time: float,
    end_time: float,
    *,
    stiffness: float,
    pin_start: bool,
    pin_end: bool,
) -> tuple[np.ndarray, np.ndarray]:
    """Solve one bounded span [start_time, end_time] with Audit Fixes #2 & #3."""
    n = obs.size
    a_f = float(np.clip(start_time * fps, 0.0, float(n - 1)))
    b_f = float(np.clip(end_time * fps, a_f, float(n - 1)))

    # Audit Fix #2: estimate beat count by integrating 1 / T_loc[f] over the local span,
    # NOT from global median_bpm.
    i0 = int(np.clip(math.floor(a_f), 0, n - 1))
    i1 = int(np.clip(math.ceil(b_f), i0 + 1, n))
    est_beats = float(np.sum(1.0 / np.maximum(t_loc[i0:i1], 4.0)))
    k_est = max(1, int(round(est_beats)))

    if b_f <= a_f + 1.0:
        f_idx = int(round(a_f))
        return np.array([start_time], dtype=np.float64), np.array([float(p[f_idx])], dtype=np.float64)

    # Try inertial DP first on integer endpoints.
    dp_frames = dp_inertial_beats(
        obs,
        t_loc,
        c_loc,
        stiffness=stiffness,
        start_frame=int(round(a_f)),
        end_frame=int(round(b_f)),
        pin_start=pin_start,
        pin_end=pin_end,
    )

    # Audit Fix #3: NEVER overwrite t_seg[-1] = b_s when dp_inertial_beats fell back or missed end.
    dp_hit_end = (
        dp_frames.size >= 2
        and (not pin_start or abs(int(dp_frames[0]) - int(round(a_f))) <= 1)
        and (not pin_end or abs(int(dp_frames[-1]) - int(round(b_f))) <= 1)
    )

    if dp_hit_end:
        t_seg, c_seg = _refine_subframe_times(dp_frames, beat_logits, p, fps)
        # Build pin mask so endpoints stay exact.
        pin_mask = np.zeros(t_seg.size, dtype=bool)
        if pin_start:
            t_seg[0] = start_time
            pin_mask[0] = True
        if pin_end:
            t_seg[-1] = end_time
            pin_mask[-1] = True
        t_seg = _rts_kalman_smooth(t_seg, c_seg, pinned_mask=pin_mask)
        if pin_start:
            t_seg[0] = start_time
        if pin_end:
            t_seg[-1] = end_time
        return t_seg, c_seg

    # Bounded exact-K fallback guarantees exact endpoints with zero interval corruption.
    t_seg = _solve_exact_k_span(obs, a_f, b_f, k_est, t_loc, c_loc, stiffness, fps)
    c_seg = np.empty(t_seg.size, dtype=np.float64)
    for i, ts in enumerate(t_seg):
        fi = int(np.clip(round(ts * fps), 0, n - 1))
        lo = max(0, fi - 1)
        hi = min(n, fi + 2)
        c_seg[i] = float(np.max(p[lo:hi]))
    t_seg[0] = start_time
    t_seg[-1] = end_time
    return t_seg, c_seg


def resolve_with_anchors(
    existing_beatmap: dict[str, Any],
    beat_logits: np.ndarray,
    downbeat_logits: np.ndarray,
    anchors: list[dict[str, Any]],
    *,
    fps: float = DEFAULT_FPS,
    stiffness: float | None = None,
    meter_override: str | int | None = None,
    downbeat_phase_offset: int | None = None,
    mode_override: str | None = None,
) -> dict[str, Any]:
    """Fast CPU anchor re-solve (<16 ms typical) using cached f16 logits.

    Implements Audit Fixes #2, #3, and #4.
    """
    t0 = time.perf_counter()
    beat_l = np.asarray(beat_logits, dtype=np.float32).reshape(-1)
    db_l = np.asarray(downbeat_logits, dtype=np.float32).reshape(-1)
    n = min(beat_l.size, db_l.size)
    beat_l = beat_l[:n]
    db_l = db_l[:n]
    p = _sigmoid(beat_l)
    db_p = _sigmoid(db_l)
    duration_sec = float(n / fps)

    knobs = dict(existing_beatmap.get("solverKnobs") or {})
    eff_stiffness = float(stiffness if stiffness is not None else knobs.get("stiffness", DEFAULT_STIFFNESS))
    eff_meter = meter_override if meter_override is not None else knobs.get("meterOverride", "auto")
    eff_db_off = int(
        downbeat_phase_offset if downbeat_phase_offset is not None else knobs.get("downbeatPhaseOffset", 0)
    )
    eff_mode = str(mode_override if mode_override is not None else knobs.get("modeOverride", "auto"))

    base_beats = existing_beatmap.get("beats") or []
    old_times = np.array([float(b["timeSec"]) for b in base_beats], dtype=np.float64)
    old_confs = np.array([float(b["confidence"]) for b in base_beats], dtype=np.float64)

    sorted_anchors = sorted(
        [a for a in anchors if 0.0 <= float(a.get("timeSec", -1.0)) <= duration_sec],
        key=lambda a: float(a["timeSec"]),
    )

    idx_act = np.flatnonzero(p > 0.15)
    raw_first_sec = float(idx_act[0] / fps) if idx_act.size else 0.0
    raw_last_sec = float(idx_act[-1] / fps) if idx_act.size else duration_sec

    all_pure_downbeat_markers = (
        bool(sorted_anchors)
        and old_times.size >= 1
        and all(
            bool(a.get("isDownbeat"))
            and float(np.min(np.abs(old_times - float(a["timeSec"])))) <= 0.005
            for a in sorted_anchors
        )
    )

    pinned_indices: set[int] = set()
    if all_pure_downbeat_markers:
        new_times = old_times.copy()
        new_confs = old_confs.copy()
        for a in sorted_anchors:
            at = float(a["timeSec"])
            nearest = int(np.argmin(np.abs(new_times - at)))
            if abs(float(new_times[nearest]) - at) <= 0.05:
                pinned_indices.add(nearest)
    elif sorted_anchors and old_times.size >= 4:
        med_bpm = float(existing_beatmap.get("gridInfo", {}).get("medianBpm", 120.0))
        a_min = float(sorted_anchors[0]["timeSec"])
        a_max = float(sorted_anchors[-1]["timeSec"])
        tail_end_sec = min(duration_sec, max(float(old_times[-1]), raw_last_sec) + 0.35)
        tail_end_sec = max(tail_end_sec, a_max)

        first_anchor = sorted_anchors[0]
        is_dragged_first = first_anchor.get("beatIndex") is not None

        if is_dragged_first:
            req_idx = int(first_anchor["beatIndex"])
            if 0 <= req_idx < old_times.size and abs(float(old_times[req_idx]) - a_min) < 2.0:
                left_idx = req_idx
            else:
                left_idx = int(np.searchsorted(old_times, a_min))
            prefix_t = old_times[:left_idx]
            prefix_c = old_confs[:left_idx]
            while prefix_t.size > 0 and float(prefix_t[-1]) >= a_min - 0.08:
                prefix_t = prefix_t[:-1]
                prefix_c = prefix_c[:-1]
            left_idx = int(prefix_t.size)
            slice_start_sec = a_min
        else:
            left_idx = max(0, int(np.searchsorted(old_times, a_min)) - 3)
            prefix_t = old_times[:left_idx]
            prefix_c = old_confs[:left_idx]
            slice_start_sec = float(old_times[left_idx])

        f_lo = max(0, int(math.floor(slice_start_sec * fps)) - 5)
        f_hi = min(n, int(math.ceil(tail_end_sec * fps)) + 5)

        t_loc_full, c_loc_full = _build_local_tempo_from_curve(
            existing_beatmap.get("localBpmCurve1Hz") or [],
            n,
            fps,
            med_bpm,
        )
        # Only compute emission score inside the active slice [f_lo, f_hi]!
        obs_slice = _compute_emission_score(beat_l[f_lo:f_hi], p[f_lo:f_hi], c_loc_full[f_lo:f_hi])
        t_loc_slice = t_loc_full[f_lo:f_hi]
        c_loc_slice = c_loc_full[f_lo:f_hi]
        t_off = f_lo / fps

        if is_dragged_first:
            waypoints: list[tuple[float, bool]] = [(a_min - t_off, True)]
            for a in sorted_anchors[1:]:
                at = float(a["timeSec"])
                if at > a_min + 0.05:
                    waypoints.append((at - t_off, True))
        else:
            waypoints = [(slice_start_sec - t_off, False)]
            for a in sorted_anchors:
                at = float(a["timeSec"])
                if at > slice_start_sec + 0.05:
                    waypoints.append((at - t_off, True))

        seg_times: list[np.ndarray] = []
        seg_confs: list[np.ndarray] = []
        local_pinned: list[int] = []
        cursor = left_idx

        if len(waypoints) == 1:
            wt0, p0 = waypoints[0]
            seg_times.append(np.array([wt0 + t_off], dtype=np.float64))
            fi = int(np.clip(round((wt0 + t_off) * fps), 0, n - 1))
            seg_confs.append(np.array([float(np.max(p[max(0, fi - 1) : min(n, fi + 2)]))], dtype=np.float64))
            cursor += 1
            if p0:
                local_pinned.append(cursor - 1)
        else:
            for wi in range(len(waypoints) - 1):
                wt0, p0 = waypoints[wi]
                wt1, p1 = waypoints[wi + 1]
                st, sc = _solve_bounded_span(
                    obs_slice,
                    beat_l[f_lo:f_hi],
                    p[f_lo:f_hi],
                    t_loc_slice,
                    c_loc_slice,
                    fps,
                    wt0,
                    wt1,
                    stiffness=eff_stiffness,
                    pin_start=p0,
                    pin_end=p1,
                )
                st_abs = st + t_off
                if wi == 0:
                    seg_times.append(st_abs)
                    seg_confs.append(sc)
                    cursor += st_abs.size
                    if p0:
                        local_pinned.append(left_idx)
                else:
                    seg_times.append(st_abs[1:])
                    seg_confs.append(sc[1:])
                    cursor += st_abs.size - 1
                if p1:
                    local_pinned.append(cursor - 1)

        # Downstream tail propagation from the last anchor to tail_end_sec.
        a_last = waypoints[-1][0] + t_off
        snapped_bpm = existing_beatmap.get("gridInfo", {}).get("snappedBpm")
        grid_bpm = max(30.0, float(snapped_bpm if snapped_bpm else med_bpm))
        period = 60.0 / grid_bpm

        if tail_end_sec > a_last + 0.05:
            if eff_mode == "constant-grid":
                k_count = int(math.floor((tail_end_sec - a_last) / period))
                if k_count >= 1:
                    tail_abs = a_last + np.arange(1, k_count + 1, dtype=np.float64) * period
                    tail_abs = tail_abs[tail_abs <= tail_end_sec]
                    tail_confs = np.empty(tail_abs.size, dtype=np.float64)
                    for ti, ts in enumerate(tail_abs):
                        fi = int(np.clip(round(ts * fps), 0, n - 1))
                        tail_confs[ti] = float(np.max(p[max(0, fi - 1) : min(n, fi + 2)]))
                    if tail_abs.size > 0:
                        seg_times.append(tail_abs)
                        seg_confs.append(tail_confs)
            else:
                start_f_tail = int(np.clip(round((a_last - t_off) * fps), 0, obs_slice.size - 1))
                end_f_tail = int(np.clip(round((tail_end_sec - t_off) * fps), start_f_tail, obs_slice.size - 1))
                dp_tail = dp_inertial_beats(
                    obs_slice,
                    t_loc_slice,
                    c_loc_slice,
                    stiffness=eff_stiffness,
                    start_frame=start_f_tail,
                    end_frame=end_f_tail,
                    pin_start=True,
                    pin_end=False,
                )
                if dp_tail.size >= 2:
                    t_tail, c_tail = _refine_subframe_times(dp_tail, beat_l[f_lo:f_hi], p[f_lo:f_hi], fps)
                    t_tail[0] = a_last - t_off
                    pin_mask = np.zeros(t_tail.size, dtype=bool)
                    pin_mask[0] = True
                    t_tail = _rts_kalman_smooth(t_tail, c_tail, pinned_mask=pin_mask)
                    t_tail[0] = a_last - t_off
                    seg_times.append(t_tail[1:] + t_off)
                    seg_confs.append(c_tail[1:])
                elif tail_end_sec - a_last > period:
                    k_count = int(math.floor((tail_end_sec - a_last) / period))
                    tail_abs = a_last + np.arange(1, k_count + 1, dtype=np.float64) * period
                    tail_confs = np.array(
                        [
                            float(np.max(p[max(0, int(round(ts * fps)) - 1) : min(n, int(round(ts * fps)) + 2)]))
                            for ts in tail_abs
                        ],
                        dtype=np.float64,
                    )
                    seg_times.append(tail_abs)
                    seg_confs.append(tail_confs)

        combined_t = np.concatenate([prefix_t, *seg_times])
        combined_c = np.concatenate([prefix_c, *seg_confs])

        # Ensure strict monotonicity across any segment join boundary.
        keep_mask = np.ones(combined_t.size, dtype=bool)
        last_kept = -1e9
        for idx in range(combined_t.size):
            val = float(combined_t[idx])
            if idx == 0 or val > last_kept + 0.05:
                last_kept = val
            else:
                keep_mask[idx] = False

        if not np.all(keep_mask):
            old_to_new = np.cumsum(keep_mask) - 1
            new_pinned: set[int] = set()
            for pi in local_pinned:
                if 0 <= pi < keep_mask.size and keep_mask[pi]:
                    new_pinned.add(int(old_to_new[pi]))
            pinned_indices = new_pinned
            new_times = combined_t[keep_mask]
            new_confs = combined_c[keep_mask]
        else:
            new_times = combined_t
            new_confs = combined_c
            pinned_indices = set(local_pinned)

        # Ensure exact anchor timestamp parity (0.000000 ms error).
        for a in sorted_anchors:
            at = float(a["timeSec"])
            nearest = int(np.argmin(np.abs(new_times - at)))
            if abs(new_times[nearest] - at) < 0.05:
                new_times[nearest] = at
                pinned_indices.add(nearest)
    else:
        new_times = old_times.copy()
        new_confs = old_confs.copy()

    # Audit Fix #4: ALWAYS recompute downbeatInfo, flags, gridInfo, and localBpmCurve1Hz!
    db_anchor_indices = _extract_downbeat_anchor_indices(sorted_anchors, new_times)
    downbeat_info, is_downbeat, bar_index, beat_in_bar = _score_meter_and_downbeats(
        new_times,
        db_p,
        fps,
        meter_override=eff_meter,
        downbeat_phase_offset=eff_db_off,
        downbeat_anchors=db_anchor_indices,
    )
    local_bpm_curve = _build_local_bpm_curve_1hz(new_times, duration_sec)
    _, grid_info = _classify_and_fit_grid(new_times, new_confs, eff_mode if eff_mode != "auto" else "adaptive-tempo")

    # Preserve existing active-region bounds for silence flags.
    ac_half_ratio = 0.0
    ac_dbl_ratio = 0.0
    for old_f in existing_beatmap.get("flaggedRegions") or []:
        if old_f.get("kind") == "octave_ambiguity" and old_f.get("metric") is not None:
            ac_half_ratio = float(old_f["metric"])
            break

    flagged = _detect_flagged_regions(
        new_times,
        new_confs,
        p,
        fps,
        duration_sec,
        raw_first_sec,
        raw_last_sec,
        ac_half_ratio,
        ac_dbl_ratio,
        downbeat_info,
        section_splits=existing_beatmap.get("sectionSplits") or [],
    )

    out = dict(existing_beatmap)
    knobs["stiffness"] = eff_stiffness
    knobs["meterOverride"] = eff_meter
    knobs["downbeatPhaseOffset"] = eff_db_off
    knobs["modeOverride"] = eff_mode
    out["solverKnobs"] = knobs
    out["gridInfo"] = grid_info
    out["downbeatInfo"] = downbeat_info
    out["timeSignatures"] = [
        {
            "startBeatIndex": 0,
            "numerator": int(downbeat_info["meter"]),
            "denominator": 8 if int(downbeat_info["meter"]) in (6, 7, 12) else 4,
        }
    ]
    out["beats"] = _assemble_beats_list(
        new_times,
        new_confs,
        is_downbeat,
        bar_index,
        beat_in_bar,
        pinned_indices=pinned_indices,
    )
    out["anchors"] = list(sorted_anchors)
    out["flaggedRegions"] = flagged
    out["localBpmCurve1Hz"] = local_bpm_curve
    out["solveTimeMs"] = round((time.perf_counter() - t0) * 1000.0, 2)
    return out
