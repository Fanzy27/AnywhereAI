#!/usr/bin/env python3
"""Synthesizes a studio-grade minimalist electronic soundtrack + frame-synced UI micro-SFX
for the 42.0s AnywhereAI README hero promo trailer (Linear / Apple teaser aesthetic).

Produces a mastered 48 kHz stereo WAV and optionally muxes it as 160 kbps AAC into
docs/assets/readme/videos/hero-loop-{zh,en}.mp4 (keeping files well under GitHub's 10 MB cap).

Run via:
  uv run --with numpy --with scipy --with imageio-ffmpeg python scripts/readme-demos/compose-hero-audio.py [--mux]
"""
import argparse
import math
import subprocess
import sys
from pathlib import Path
import numpy as np
from scipy import signal
import imageio_ffmpeg

REPO = Path(__file__).resolve().parents[2]
VIDEOS_OUT = REPO / "docs" / "assets" / "readme" / "videos"
FFMPEG = imageio_ffmpeg.get_ffmpeg_exe()

SR = 48000
DURATION = 42.0
N = int(SR * DURATION)
RNG = np.random.default_rng(20261204)


def midi_to_hz(m: float) -> float:
    return 440.0 * (2.0 ** ((m - 69.0) / 12.0))


def add_stereo(buf: np.ndarray, mono_or_stereo: np.ndarray, start_s: float, gain: float = 1.0, pan: float = 0.0) -> None:
    """Mix a mono or (2, L) stereo clip into buf (2, N) at start_s with equal-power pan in [-1, 1]."""
    idx = int(round(start_s * SR))
    if idx >= N:
        return
    arr = np.asarray(mono_or_stereo, dtype=np.float64)
    if arr.ndim == 1:
        angle = (np.clip(pan, -1.0, 1.0) + 1.0) * (math.pi / 4.0)
        gl = math.cos(angle) * gain
        gr = math.sin(angle) * gain
        L = arr.shape[0]
        src_start = max(0, -idx)
        dst_start = max(0, idx)
        copy_len = min(L - src_start, N - dst_start)
        if copy_len <= 0:
            return
        seg = arr[src_start : src_start + copy_len]
        buf[0, dst_start : dst_start + copy_len] += seg * gl
        buf[1, dst_start : dst_start + copy_len] += seg * gr
    else:
        L = arr.shape[1]
        src_start = max(0, -idx)
        dst_start = max(0, idx)
        copy_len = min(L - src_start, N - dst_start)
        if copy_len <= 0:
            return
        buf[:, dst_start : dst_start + copy_len] += arr[:, src_start : src_start + copy_len] * gain


def lp_filter(x: np.ndarray, cutoff_hz: float, order: int = 2) -> np.ndarray:
    wn = min(0.98, max(0.001, cutoff_hz / (SR * 0.5)))
    sos = signal.butter(order, wn, btype="low", output="sos")
    return signal.sosfilt(sos, x)


def hp_filter(x: np.ndarray, cutoff_hz: float, order: int = 2) -> np.ndarray:
    wn = min(0.98, max(0.001, cutoff_hz / (SR * 0.5)))
    sos = signal.butter(order, wn, btype="high", output="sos")
    return signal.sosfilt(sos, x)


def bp_filter(x: np.ndarray, low_hz: float, high_hz: float, order: int = 2) -> np.ndarray:
    lo = min(0.95, max(0.001, low_hz / (SR * 0.5)))
    hi = min(0.98, max(lo + 0.002, high_hz / (SR * 0.5)))
    sos = signal.butter(order, [lo, hi], btype="band", output="sos")
    return signal.sosfilt(sos, x)


# =============================================================================
# INSTRUMENTS (Warm editorial Rhodes, lush analog pad, velvet sub, plucks, groove)
# =============================================================================

def synth_rhodes_note(midi: float, dur: float, vel: float = 0.8) -> np.ndarray:
    """Warm Fender-Rhodes / felt electric piano tone with gentle tine shimmer & natural decay."""
    n = int(SR * (dur + 0.6))
    t = np.arange(n, dtype=np.float64) / SR
    f = midi_to_hz(midi)

    # Gentle attack + exponential musical decay
    attack = np.clip(t / 0.012, 0.0, 1.0) ** 0.7
    release_start = dur
    rel_env = np.where(t > release_start, np.exp(-(t - release_start) / 0.18), 1.0)
    body_env = attack * np.exp(-t / (1.35 + 0.35 * dur)) * rel_env

    # Subtle bell tine FM (classic Rhodes warmth)
    tine_env = attack * np.exp(-t / 0.14) * rel_env
    mod = 0.42 * vel * tine_env * np.sin(2.0 * math.pi * f * 3.0 * t)
    body = np.sin(2.0 * math.pi * f * t + mod)
    h2 = 0.22 * np.sin(2.0 * math.pi * f * 2.0 * t) * np.exp(-t / 0.65)
    h3 = 0.06 * np.sin(2.0 * math.pi * f * 4.0 * t) * np.exp(-t / 0.22)

    # Tiny warm felt hammer thump
    hammer = lp_filter(RNG.standard_normal(n), 750.0, 2) * np.exp(-t / 0.014) * 0.08

    sig = (body + h2 + h3) * body_env + hammer
    sig = lp_filter(sig, 2600.0 + 1400.0 * vel, 2)
    return sig * vel * 0.42


def synth_pad_chord(midis: list[float], dur: float, cutoff: float = 1150.0, attack_s: float = 0.65, release_s: float = 0.95) -> np.ndarray:
    """Lush wide stereo warm analog pad with subtle chorus detune & breathy slow envelope."""
    total = dur + release_s
    n = int(SR * total)
    t = np.arange(n, dtype=np.float64) / SR
    out = np.zeros((2, n), dtype=np.float64)

    env = np.ones(n, dtype=np.float64)
    a_n = max(1, int(attack_s * SR))
    r_n = max(1, int(release_s * SR))
    if a_n < n:
        env[:a_n] = 0.5 - 0.5 * np.cos(math.pi * np.linspace(0, 1, a_n))
    if r_n < n:
        env[-r_n:] *= 0.5 + 0.5 * np.cos(math.pi * np.linspace(0, 1, r_n))

    # Gentle LFO vibrato / movement
    lfo = 0.0018 * np.sin(2.0 * math.pi * 0.35 * t)

    for i, m in enumerate(midis):
        f = midi_to_hz(m)
        # 3 gently detuned warm voices (fundamental + soft octave/5th warmth)
        for det_cents, pan in [(-7.5, -0.55), (0.0, 0.0), (+7.5, 0.55)]:
            fd = f * (2.0 ** (det_cents / 1200.0))
            phase = 2.0 * math.pi * np.cumsum(np.full(n, fd / SR) * (1.0 + lfo))
            # Warm triangle-sine blend (richer than sine, zero harsh buzz)
            v = 0.72 * np.sin(phase) + 0.20 * np.sin(2.0 * phase + 0.3) + 0.08 * np.sin(3.0 * phase)
            angle = (pan + 1.0) * (math.pi / 4.0)
            out[0] += v * math.cos(angle)
            out[1] += v * math.sin(angle)

    out /= max(1.0, len(midis) * 2.2)
    out[0] = lp_filter(out[0], cutoff, 2) * env
    out[1] = lp_filter(out[1], cutoff * 1.04, 2) * env
    return out * 0.34


def synth_sub_note(midi: float, dur: float, gain: float = 0.34) -> np.ndarray:
    """Pillowy warm sub-bass with rounded 2nd harmonic so it reads clearly on MacBook speakers."""
    n = int(SR * (dur + 0.18))
    t = np.arange(n, dtype=np.float64) / SR
    f = midi_to_hz(midi)
    atk = np.clip(t / 0.025, 0.0, 1.0)
    rel = np.where(t > dur, np.exp(-(t - dur) / 0.08), 1.0)
    dec = 0.75 + 0.25 * np.exp(-t / 0.6)
    sig = 0.78 * np.sin(2.0 * math.pi * f * t) + 0.22 * np.sin(2.0 * math.pi * f * 2.0 * t)
    sig = lp_filter(sig, 260.0, 2)
    return sig * atk * rel * dec * gain


def synth_marimba_pluck(midi: float, vel: float = 0.7) -> np.ndarray:
    """Crisp glassy wooden/kalimba pluck for subtle modern rhythmic arpeggios."""
    n = int(SR * 0.55)
    t = np.arange(n, dtype=np.float64) / SR
    f = midi_to_hz(midi)
    env = (np.clip(t / 0.003, 0.0, 1.0)) * np.exp(-t / 0.145)
    o1 = np.sin(2.0 * math.pi * f * t)
    o2 = 0.18 * np.sin(2.0 * math.pi * f * 3.98 * t) * np.exp(-t / 0.026)
    click = lp_filter(RNG.standard_normal(n), 2400.0, 2) * np.exp(-t / 0.004) * 0.07
    return (o1 * env + o2 * env + click) * vel * 0.28


def synth_soft_kick(gain: float = 0.42) -> np.ndarray:
    """Minimalist Apple/Linear muted kick (deep, soft, warm — zero harsh click)."""
    n = int(SR * 0.28)
    t = np.arange(n, dtype=np.float64) / SR
    freq = 44.0 + 78.0 * np.exp(-t / 0.026)
    phase = 2.0 * math.pi * np.cumsum(freq) / SR
    env = np.clip(t / 0.003, 0.0, 1.0) * np.exp(-t / 0.095)
    sig = np.sin(phase) * env
    sig = lp_filter(sig, 210.0, 2)
    return sig * gain


def synth_shaker(vel: float = 0.5, accent: bool = False) -> np.ndarray:
    """Silky micro-shaker brush tick."""
    n = int(SR * 0.055)
    t = np.arange(n, dtype=np.float64) / SR
    noise = RNG.standard_normal(n)
    filt = bp_filter(noise, 6200.0 if accent else 7400.0, 11800.0, 2)
    env = np.clip(t / 0.004, 0.0, 1.0) * np.exp(-t / (0.019 if accent else 0.011))
    return filt * env * vel * 0.14


def synth_rim_tap(vel: float = 0.45) -> np.ndarray:
    """Warm wooden muted rim click on beats 2 & 4."""
    n = int(SR * 0.07)
    t = np.arange(n, dtype=np.float64) / SR
    body = np.sin(2.0 * math.pi * 410.0 * t) * np.exp(-t / 0.014)
    snap = bp_filter(RNG.standard_normal(n), 1400.0, 3800.0, 2) * np.exp(-t / 0.008) * 0.45
    return (body + snap) * vel * 0.18


# =============================================================================
# FRAME-SYNCED BESPOKE UI MICRO-SFX (Apple / Linear tactile foley)
# =============================================================================

def sfx_pop(pitch_hz: float = 740.0, gain: float = 0.14) -> np.ndarray:
    """Ultra-crisp, subtle macOS/Linear tactile glass micro-tap (no cartoonish pitch drop)."""
    n = int(SR * 0.065)
    t = np.arange(n, dtype=np.float64) / SR
    env = np.clip(t / 0.002, 0.0, 1.0) * np.exp(-t / 0.015)
    body = 0.78 * np.sin(2.0 * math.pi * pitch_hz * t) + 0.22 * np.sin(2.0 * math.pi * pitch_hz * 2.0 * t) * np.exp(-t / 0.007)
    tap = bp_filter(RNG.standard_normal(n), 2400.0, 5800.0, 2) * np.exp(-t / 0.003) * 0.18
    return (body * env + tap) * gain


def sfx_air_whoosh(dur: float = 0.55, f_start: float = 280.0, f_end: float = 1400.0, gain: float = 0.12) -> np.ndarray:
    """Velvet-soft filtered air transition breath (subtle and refined)."""
    n = int(SR * dur)
    t = np.arange(n, dtype=np.float64) / SR
    env = np.sin(math.pi * (t / dur)) ** 2.0
    noise = RNG.standard_normal(n)
    low_band = bp_filter(noise, f_start * 0.8, max(f_start * 1.7, 460.0), 2)
    high_band = bp_filter(noise, min(f_end * 0.55, 900.0), f_end, 2)
    blend = t / dur
    sig = low_band * (1.0 - blend) + high_band * blend
    return sig * env * gain


def sfx_magnetic_converge(dur: float = 0.92) -> np.ndarray:
    """Act 1 signature sound: silky reverse-swell harmonic bloom converging into the brand logo."""
    n = int(SR * dur)
    t = np.arange(n, dtype=np.float64) / SR
    p = t / dur
    # Smooth reverse-piano/glass chord swell (Eb4 + Bb4 + F5 — zero sci-fi laser sweep!)
    env = (p ** 2.6) * np.clip((1.0 - p) / 0.05, 0.0, 1.0)
    chord = (
        0.45 * np.sin(2.0 * math.pi * midi_to_hz(63) * t)
        + 0.35 * np.sin(2.0 * math.pi * midi_to_hz(70) * t)
        + 0.25 * np.sin(2.0 * math.pi * midi_to_hz(74) * t)
    )
    air = bp_filter(RNG.standard_normal(n), 380.0, 1900.0, 2) * 0.28
    return (chord + air) * env * 0.22


def sfx_glass_chime(midis: list[float], stagger_s: float = 0.055, gain: float = 0.24, decay: float = 0.65) -> np.ndarray:
    """Crystalline editorial chime chord (for Brand Reveal, Approve Confirm, Cat Sparkle)."""
    total = stagger_s * len(midis) + decay * 4.5
    n = int(SR * total)
    out = np.zeros((2, n), dtype=np.float64)
    for i, m in enumerate(midis):
        f = midi_to_hz(m)
        s0 = int(i * stagger_s * SR)
        rem = n - s0
        t = np.arange(rem, dtype=np.float64) / SR
        env = np.clip(t / 0.005, 0.0, 1.0) * np.exp(-t / decay)
        v = (
            0.72 * np.sin(2.0 * math.pi * f * t)
            + 0.20 * np.sin(2.0 * math.pi * f * 2.0 * t) * np.exp(-t / (decay * 0.45))
            + 0.08 * np.sin(2.0 * math.pi * f * 3.0 * t) * np.exp(-t / (decay * 0.2))
        ) * env
        pan = np.linspace(-0.4, 0.4, max(2, len(midis)))[i] if len(midis) > 1 else 0.0
        angle = (pan + 1.0) * (math.pi / 4.0)
        out[0, s0:] += v * math.cos(angle)
        out[1, s0:] += v * math.sin(angle)
    return out * (gain / math.sqrt(max(1, len(midis))))


def sfx_packet_shimmer(midis: list[float], gain: float = 0.13) -> np.ndarray:
    """Delicate high-register crystalline shimmer when routing packets travel along SVG paths."""
    return sfx_glass_chime(midis, stagger_s=0.045, gain=gain, decay=0.28)


def sfx_trackpad_click(gain: float = 0.40) -> np.ndarray:
    """Ultra-crisp Apple Force Touch trackpad click for the Accept button moment."""
    n = int(SR * 0.04)
    t = np.arange(n, dtype=np.float64) / SR
    thump = np.sin(2.0 * math.pi * 185.0 * t) * np.exp(-t / 0.0045)
    tick = bp_filter(RNG.standard_normal(n), 1800.0, 6200.0, 2) * np.exp(-t / 0.0022)
    return (0.65 * thump + 0.55 * tick) * gain


def sfx_dark_sweep(dur: float = 0.90) -> np.ndarray:
    """Sleek cinematic low-end bloom when transitioning into Obsidian Dark Mode (Act 3)."""
    n = int(SR * dur)
    t = np.arange(n, dtype=np.float64) / SR
    freq = 86.0 * np.exp(-t / 0.35) + 46.0
    phase = 2.0 * math.pi * np.cumsum(freq) / SR
    env = np.clip(t / 0.04, 0.0, 1.0) * np.exp(-t / 0.34)
    sub = np.sin(phase) * env * 0.36
    air = sfx_air_whoosh(dur, 820.0, 240.0, gain=0.10)
    return sub + air


# =============================================================================
# STUDIO STEREO REVERB & DELAY BUS
# =============================================================================

def apply_stereo_reverb(dry: np.ndarray, wet: float = 0.26) -> np.ndarray:
    """Lush velvet-noise stereo convolution reverb (warm studio hall, damped highs)."""
    ir_s = 1.85
    ir_n = int(SR * ir_s)
    t = np.arange(ir_n, dtype=np.float64) / SR
    ir = np.zeros((2, ir_n), dtype=np.float64)

    for ch in range(2):
        # Decorrelated warm stereo tail with gentle pre-delay (18ms)
        predelay = int((0.018 + ch * 0.004) * SR)
        noise = RNG.standard_normal(ir_n)
        # Early reflections + smooth exponential decay
        env = np.exp(-t / 0.52)
        tail = noise * env
        tail = lp_filter(tail, 4200.0, 2)
        tail = hp_filter(tail, 140.0, 2)
        ir[ch, predelay:] = tail[: ir_n - predelay]
        # Normalize IR energy
        ir[ch] /= np.sqrt(np.sum(ir[ch] ** 2) + 1e-12)

    out = np.zeros_like(dry)
    for ch in range(2):
        conv = signal.fftconvolve(dry[ch], ir[ch], mode="full")[: dry.shape[1]]
        out[ch] = dry[ch] * (1.0 - wet * 0.35) + conv * wet
    return out


def apply_pingpong_delay(dry: np.ndarray, delay_s: float = 0.45, feedback: float = 0.30, mix: float = 0.24) -> np.ndarray:
    """Soft filtered dotted-eighth ping-pong echo for delicate pluck depth."""
    d = int(round(delay_s * SR))
    wet = np.zeros_like(dry)
    cur_l = lp_filter(dry[0], 2800.0, 1)
    cur_r = lp_filter(dry[1], 2800.0, 1)
    gain = 1.0
    for tap in range(1, 5):
        off = tap * d
        if off >= N:
            break
        gain *= feedback
        if tap % 2 == 1:
            wet[0, off:] += cur_r[:-off] * gain
            wet[1, off:] += cur_l[:-off] * gain
        else:
            wet[0, off:] += cur_l[:-off] * gain
            wet[1, off:] += cur_r[:-off] * gain
    return dry + wet * mix


# =============================================================================
# FULL 42.0-SECOND MUSICAL & SFX COMPOSITION
# =============================================================================

def compose_soundtrack() -> np.ndarray:
    melodic = np.zeros((2, N), dtype=np.float64)   # Rhodes + Pad + Plucks (gets lush reverb)
    plucks_bus = np.zeros((2, N), dtype=np.float64) # Marimba arpeggios (gets ping-pong delay + reverb)
    low_bus = np.zeros((2, N), dtype=np.float64)    # Sub-bass + Kick (dry & tight)
    perc_bus = np.zeros((2, N), dtype=np.float64)   # Shakers & rim ticks
    sfx_bus = np.zeros((2, N), dtype=np.float64)    # Frame-synced UI foley (subtle hall polish)

    # Musical grid: 100 BPM (beat = 0.60s, bar = 2.40s) in Eb Major / C Minor
    # MIDI reference: Eb2=39, F2=41, G2=43, Ab2=44, Bb2=46, C3=48, D3=50, Eb3=51, F3=53, G3=55, Ab3=56, Bb3=58, C4=60, D4=62, Eb4=63, F4=65, G4=67, Bb4=70, C5=72, D5=74, Eb5=75

    # ---- 1. LUSH AMBIENT PAD PROGRESSION (evolves smoothly across all 6 acts) ----
    pad_sections = [
        # Act 1a (Chaos — gentle unresolved suspense Cm9)
        (0.0,  3.3,  [48, 55, 58, 62, 63],  820.0, 0.50, 0.55, 0.45),
        # Act 1b (Brand Reveal — warm bright Ebmaj9 bloom!)
        (3.45, 3.3,  [51, 58, 62, 65, 67], 1380.0, 0.35, 0.85, 0.80),
        # Act 2 (Sources & Routing — luminous Abmaj9 -> Bb6/9 -> Ebmaj9)
        (6.6,  3.8,  [44, 51, 55, 58, 60], 1180.0, 0.65, 0.85, 0.68),
        (10.4, 4.0,  [46, 53, 55, 60, 62], 1240.0, 0.65, 0.85, 0.70),
        # Act 3 (Dark Workbench — intimate, focused, deeper Cm11 -> Fm9 -> Abmaj7)
        (14.4, 4.2,  [48, 53, 55, 58, 63],  940.0, 0.65, 0.85, 0.75),
        (18.6, 4.0,  [41, 48, 51, 55, 60],  980.0, 0.65, 0.85, 0.72),
        # Act 4 (Inbox Review — open, confident Abmaj9 -> Ebmaj9 lift!)
        (22.6, 4.0,  [44, 51, 55, 58, 63], 1360.0, 0.65, 0.85, 0.76),
        (26.6, 4.0,  [51, 58, 62, 65, 67], 1520.0, 0.55, 0.85, 0.82),
        # Act 5 (Markdown Vault — warm nostalgic Cm9 -> Abmaj9 -> Bbadd9)
        (30.6, 3.6,  [48, 55, 58, 62, 67], 1380.0, 0.60, 0.85, 0.78),
        (34.2, 3.4,  [44, 51, 55, 58, 65], 1440.0, 0.60, 0.90, 0.78),
        # Act 6 (Finale — serene resolving Ebmaj9 fading into calm)
        (37.4, 3.4,  [51, 58, 62, 65, 67], 1200.0, 0.55, 1.35, 0.75),
    ]
    for start, dur, notes, cutoff, atk, rel, gain in pad_sections:
        pad = synth_pad_chord(notes, dur, cutoff=cutoff, attack_s=atk, release_s=rel)
        add_stereo(melodic, pad, start, gain=gain)

    # ---- 2. WARM RHODES CHORD VOICINGS (humanized slight strum on key phrases) ----
    rhodes_hits = [
        # Act 1 Brand Reveal chord
        (3.50, [51, 58, 62, 65, 67], 2.5, 0.72),
        # Act 2 Sources & Routing
        (6.60, [56, 60, 63, 67], 2.2, 0.58),
        (9.00, [58, 62, 65, 67], 1.8, 0.54),
        (11.40, [51, 58, 62, 67], 2.4, 0.60),
        # Act 3 Dark Workbench (cooler minor voicings)
        (14.55, [48, 55, 58, 62, 63], 2.4, 0.56),
        (17.10, [53, 56, 60, 63], 2.2, 0.52),
        (19.65, [56, 60, 63, 67], 2.3, 0.56),
        # Act 4 Inbox Acceptance (warm luminous lift)
        (22.65, [56, 60, 63, 67, 70], 2.2, 0.62),
        (24.65, [58, 62, 65, 70], 2.2, 0.64),
        (28.50, [51, 58, 63, 67, 74], 2.2, 0.74),  # Luminous bloom right on Accept!
        # Act 5 Markdown Vault & Multi-Device
        (30.65, [48, 55, 58, 63, 67], 2.2, 0.60),
        (33.05, [56, 60, 63, 67], 2.1, 0.58),
        (35.45, [58, 62, 65, 70], 2.0, 0.56),
        # Act 6 Finale
        (37.65, [51, 58, 62, 65, 67], 3.2, 0.64),
    ]
    for t0, notes, dur, vel in rhodes_hits:
        for i, m in enumerate(notes):
            pan = np.linspace(-0.35, 0.35, len(notes))[i]
            note = synth_rhodes_note(m, dur, vel=vel * (0.92 + 0.08 * (i % 2)))
            add_stereo(melodic, note, t0 + i * 0.022, gain=0.68 / math.sqrt(len(notes)), pan=pan)

    # ---- 3. SUB-BASS LINE (smooth warm foundation from Act 1b -> Act 6) ----
    bass_notes = [
        (3.50, 39, 2.7, 0.28),   # Eb2 Brand Reveal
        (6.60, 44, 3.6, 0.30),   # Ab2
        (10.20, 46, 2.1, 0.28),  # Bb2
        (12.30, 39, 2.0, 0.30),  # Eb2
        (14.40, 36, 4.0, 0.36),  # C2 (deeper Obsidian dark mode!)
        (18.60, 41, 2.0, 0.34),  # F2
        (20.60, 44, 1.9, 0.32),  # Ab2
        (22.60, 44, 3.8, 0.30),  # Ab2
        (26.40, 46, 2.0, 0.30),  # Bb2
        (28.50, 39, 2.0, 0.34),  # Eb2 on Accept!
        (30.60, 36, 3.4, 0.30),  # C2
        (34.00, 44, 1.7, 0.30),  # Ab2
        (35.70, 46, 1.7, 0.28),  # Bb2
        (37.55, 39, 3.2, 0.26),  # Eb2 Finale
    ]
    for t0, midi, dur, gain in bass_notes:
        add_stereo(low_bus, synth_sub_note(midi, dur, gain=gain), t0, gain=1.0, pan=0.0)

    # ---- 4. MINIMALIST PULSE GROOVE (Acts 2, 3, 4, 5: t = 6.6s .. 37.2s) ----
    beat = 0.60  # 100 BPM
    kick_clip = synth_soft_kick(0.40)
    shaker_a = synth_shaker(0.60, accent=True)
    shaker_b = synth_shaker(0.36, accent=False)
    rim_clip = synth_rim_tap(0.38)

    t_cur = 6.60
    step_idx = 0
    while t_cur < 37.15:
        bar_step = step_idx % 8  # eighth notes (0.30s each)
        # Subtle energy scaling per act: tighter in Act 3 Dark Mode, breezier in Acts 2/4/5
        is_dark = 14.4 <= t_cur < 22.5
        e_kick = 1.05 if is_dark else 0.82
        e_perc = 0.92 if is_dark else 0.78

        # Soft kick on beats 1 and 3 (plus gentle syncopated pickup on 3.5 in dark mode)
        if bar_step in (0, 4) or (is_dark and bar_step == 7 and (step_idx // 8) % 2 == 1):
            add_stereo(low_bus, kick_clip, t_cur, gain=e_kick * (0.65 if bar_step == 7 else 1.0), pan=0.0)

        # Muted rim tap on beat 2 & 4
        if bar_step in (2, 6):
            add_stereo(perc_bus, rim_clip, t_cur, gain=e_perc * 0.72, pan=-0.12 if bar_step == 2 else 0.12)

        # Feather-light shaker on off-beats
        if bar_step % 2 == 1:
            add_stereo(perc_bus, shaker_a if bar_step in (1, 5) else shaker_b, t_cur, gain=e_perc * 0.68, pan=0.22 if bar_step in (1, 5) else -0.22)

        t_cur += beat * 0.5  # eighth note = 0.30s
        step_idx += 1

    # ---- 5. DELICATE GLASSY MARIMBA PLUCK MOTIFS (subtle modern motion!) ----
    # Eb major pentatonic motifs timed gently between acts
    motifs = [
        # Act 2 (gentle flowing arpeggio)
        (7.20,  [67, 70, 72, 75, 70, 67, 74, 75], 0.30, 0.48),
        (11.40, [67, 70, 74, 75, 72, 70],         0.30, 0.44),
        # Act 3 (focused sleek minor motif)
        (15.60, [63, 67, 70, 72, 70, 67, 65, 67], 0.30, 0.46),
        (18.60, [65, 67, 70, 72, 75, 72],         0.30, 0.44),
        # Act 4 (optimistic bright motif)
        (23.20, [67, 70, 75, 74, 70, 72],         0.30, 0.46),
        # Act 5 (calm warm sync motif)
        (31.20, [67, 72, 74, 75, 74, 70, 67, 70], 0.30, 0.44),
    ]
    for start_t, seq, step_s, vel in motifs:
        for i, m in enumerate(seq):
            pan = math.sin(i * 0.9) * 0.42
            add_stereo(plucks_bus, synth_marimba_pluck(m, vel=vel), start_t + i * step_s, gain=0.72, pan=pan)

    # =========================================================================
    # 6. FRAME-SYNCED UI FOLEY & TRANSITION SFX (EXACT TIMESTAMPS!)
    # =========================================================================

    # Act 1: 6 floating notification cards pop in (subtle crisp musical pentatonic taps in Eb major!)
    card_pans = [-0.62, 0.58, -0.72, 0.68, -0.28, 0.25]
    card_midis = [75, 79, 72, 82, 74, 79]
    for i in range(6):
        add_stereo(sfx_bus, sfx_pop(midi_to_hz(card_midis[i]), gain=0.10), 0.18 + i * 0.12, pan=card_pans[i])

    # Act 1: Silky reverse-chord magnetic swell (2.60s -> 3.52s) + Iconic Brand Reveal Chime (3.48s)
    add_stereo(sfx_bus, sfx_magnetic_converge(0.92), 2.58, gain=0.92)
    add_stereo(sfx_bus, sfx_glass_chime([63, 70, 74, 79], stagger_s=0.045, gain=0.28, decay=0.85), 3.48)

    # Act 2: 5 source tiles stagger in + delicate crystalline shimmers + Calendar chime + Project Bot chips + Today slide
    for i, m in enumerate([67, 70, 72, 74, 75]):
        add_stereo(sfx_bus, sfx_pop(midi_to_hz(m), gain=0.08), 6.82 + i * 0.11, pan=-0.65)
    add_stereo(sfx_bus, sfx_packet_shimmer([70, 75], gain=0.11), 7.90, pan=-0.32)
    add_stereo(sfx_bus, sfx_packet_shimmer([72, 79], gain=0.12), 8.90, pan=-0.05)
    add_stereo(sfx_bus, sfx_glass_chime([70, 75], stagger_s=0.055, gain=0.15, decay=0.40), 9.48, pan=0.18)
    add_stereo(sfx_bus, sfx_packet_shimmer([74, 70], gain=0.11), 10.00, pan=0.0)
    for i, m in enumerate([72, 74, 75]):
        add_stereo(sfx_bus, sfx_pop(midi_to_hz(m), gain=0.085), 10.92 + i * 0.22, pan=0.05)
    add_stereo(sfx_bus, sfx_air_whoosh(0.55, 320, 1250, gain=0.11), 11.05, pan=0.45)

    # Act 3: Sleek Obsidian Dark Mode sweep + machine connect ticks + 2 spotlight focus pings
    add_stereo(sfx_bus, sfx_dark_sweep(0.90), 14.35, gain=0.90)
    add_stereo(sfx_bus, sfx_pop(midi_to_hz(60), gain=0.10), 15.05, pan=-0.62)
    add_stereo(sfx_bus, sfx_pop(midi_to_hz(63), gain=0.10), 15.35, pan=-0.62)
    add_stereo(sfx_bus, sfx_glass_chime([70, 77], stagger_s=0.04, gain=0.15, decay=0.42), 17.05, pan=0.45)
    add_stereo(sfx_bus, sfx_glass_chime([72, 79], stagger_s=0.04, gain=0.15, decay=0.42), 19.70, pan=0.10)

    # Act 4: Warm light swell + iPhone float + HTML Report modal pop + Signature Accept click & emerald chime!
    add_stereo(sfx_bus, sfx_air_whoosh(0.55, 360, 1450, gain=0.11), 22.45)
    add_stereo(sfx_bus, sfx_air_whoosh(0.45, 420, 1300, gain=0.09), 23.65, pan=0.58)
    add_stereo(sfx_bus, sfx_glass_chime([63, 70, 75], stagger_s=0.035, gain=0.17, decay=0.48), 24.60, pan=-0.12)
    add_stereo(sfx_bus, sfx_air_whoosh(0.32, 1050, 380, gain=0.07), 27.30, pan=-0.12)
    # Exact Accept button click (28.44s) -> Satisfying emerald confirmation chord (28.50s)!
    add_stereo(sfx_bus, sfx_trackpad_click(gain=0.42), 28.44, pan=-0.18)
    add_stereo(sfx_bus, sfx_glass_chime([67, 70, 75, 79], stagger_s=0.048, gain=0.33, decay=0.82), 28.50, pan=-0.10)

    # Act 5: Vault slide + 3 pills + playful Cat Pet sparkle chime + Cloud sync bloom
    add_stereo(sfx_bus, sfx_air_whoosh(0.50, 340, 1300, gain=0.10), 30.70, pan=-0.25)
    for i, m in enumerate([72, 74, 75]):
        add_stereo(sfx_bus, sfx_pop(midi_to_hz(m), gain=0.09), 31.62 + i * 0.18, pan=-0.35 + i * 0.12)
    add_stereo(sfx_bus, sfx_glass_chime([75, 82], stagger_s=0.068, gain=0.17, decay=0.48), 32.42, pan=0.55)
    add_stereo(sfx_bus, sfx_pop(midi_to_hz(79), gain=0.09), 32.65, pan=0.38)

    # Act 6: Finale warm CTA resolving bell
    add_stereo(sfx_bus, sfx_air_whoosh(0.60, 780, 300, gain=0.09), 37.35)
    add_stereo(sfx_bus, sfx_glass_chime([63, 67, 70, 74], stagger_s=0.06, gain=0.23, decay=1.20), 38.95)

    # =========================================================================
    # MIXING & STUDIO MASTERING
    # =========================================================================
    plucks_wet = apply_pingpong_delay(plucks_bus, delay_s=0.45, feedback=0.32, mix=0.30)
    melodic_all = melodic + plucks_wet
    melodic_verb = apply_stereo_reverb(melodic_all, wet=0.28)
    sfx_verb = apply_stereo_reverb(sfx_bus, wet=0.18)

    master = melodic_verb * 0.88 + low_bus * 0.92 + perc_bus * 0.78 + sfx_verb * 0.96

    # Clean sub-rumble filter (28 Hz HPF)
    master[0] = hp_filter(master[0], 28.0, 2)
    master[1] = hp_filter(master[1], 28.0, 2)

    # Subtle gentle fade-in (120ms) and silky studio fade-out (40.3s -> 41.95s)
    fi_n = int(0.12 * SR)
    master[:, :fi_n] *= np.linspace(0.0, 1.0, fi_n)
    fo_start = int(40.35 * SR)
    fo_end = int(41.95 * SR)
    fo_len = fo_end - fo_start
    master[:, fo_start:fo_end] *= 0.5 + 0.5 * np.cos(math.pi * np.linspace(0.0, 1.0, fo_len))
    master[:, fo_end:] = 0.0

    # Gentle warm tape bus saturation + peak-safe normalization (-1.2 dBFS peak, clean RMS)
    rms = float(np.sqrt(np.mean(master ** 2) + 1e-12))
    target_rms = 10.0 ** (-16.5 / 20.0)  # Calm, rich editorial loudness (~ -14.5 LUFS)
    master *= target_rms / rms
    # Soft limiter glue so peaks never clip harshly
    master = np.tanh(master * 0.92) / 0.92
    peak = float(np.max(np.abs(master)) + 1e-12)
    if peak > 0.89:
        master *= 0.89 / peak

    return master


def write_wav(path: Path, stereo: np.ndarray) -> None:
    """Write 24-bit or 16-bit PCM WAV via standard wave module."""
    import wave
    pcm = np.clip(stereo.T, -1.0, 1.0)
    int16 = (pcm * 32767.0).astype("<i2")
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        wf.writeframes(int16.tobytes())


def run_ffmpeg(cmd: list[str]) -> None:
    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if res.returncode != 0:
        print("FFMPEG FAILED:", " ".join(cmd), file=sys.stderr)
        print(res.stderr[-2000:], file=sys.stderr)
        raise SystemExit(res.returncode)


def mux_into_mp4(wav_path: Path, mp4_path: Path) -> None:
    tmp_out = mp4_path.with_suffix(".mux.mp4")
    run_ffmpeg([
        FFMPEG, "-y",
        "-i", str(mp4_path),
        "-i", str(wav_path),
        "-c:v", "copy",
        "-c:a", "aac",
        "-b:a", "160k",
        "-ar", "48000",
        "-ac", "2",
        "-shortest",
        "-movflags", "+faststart",
        str(tmp_out),
    ])
    tmp_out.replace(mp4_path)
    mb = mp4_path.stat().st_size / (1024 * 1024)
    print(f"[audio] muxed AAC soundtrack into {mp4_path.name} ({mb:.2f} MB)")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out-wav", default="/tmp/aa-hero-soundtrack.wav")
    ap.add_argument("--preview-mp3", default="/tmp/aa-hero-soundtrack.mp3")
    ap.add_argument("--mux", action="store_true", help="Mux AAC audio into docs/assets/readme/videos/hero-loop-{zh,en}.mp4")
    args = ap.parse_args()

    print("[audio] synthesizing 42.0s minimalist electronic BGM + frame-synced UI SFX...")
    stereo = compose_soundtrack()
    wav_path = Path(args.out_wav)
    write_wav(wav_path, stereo)
    print(f"[audio] wrote {wav_path} ({wav_path.stat().st_size / (1024*1024):.2f} MB)")

    if args.preview_mp3:
        mp3_path = Path(args.preview_mp3)
        run_ffmpeg([
            FFMPEG, "-y", "-i", str(wav_path),
            "-c:a", "libmp3lame", "-b:a", "192k", str(mp3_path),
        ])
        print(f"[audio] wrote preview {mp3_path}")

    if args.mux:
        for lang in ("zh", "en"):
            mp4 = VIDEOS_OUT / f"hero-loop-{lang}.mp4"
            if mp4.exists():
                mux_into_mp4(wav_path, mp4)


if __name__ == "__main__":
    main()
