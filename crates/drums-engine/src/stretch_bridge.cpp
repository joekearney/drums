#include "signalsmith-stretch.h"

#include <cstdint>
#include <new>

using StretchImpl = signalsmith::stretch::SignalsmithStretch<float>;

struct DrumsStretch {
    StretchImpl impl;
    int channels;
};

extern "C" {

DrumsStretch* drums_stretch_create(int channels, float sample_rate) {
    if (channels <= 0 || channels > 2 || sample_rate <= 0.0f) {
        return nullptr;
    }
    auto* s = new (std::nothrow) DrumsStretch{};
    if (!s) {
        return nullptr;
    }
    s->channels = channels;
    s->impl.presetDefault(channels, sample_rate, false);
    s->impl.setTransposeFactor(1.0f);
    return s;
}

void drums_stretch_destroy(DrumsStretch* s) {
    delete s;
}

void drums_stretch_reset(DrumsStretch* s) {
    if (!s) return;
    s->impl.reset();
    s->impl.setTransposeFactor(1.0f);
}

int drums_stretch_input_latency(const DrumsStretch* s) {
    return s ? s->impl.inputLatency() : 0;
}

int drums_stretch_output_latency(const DrumsStretch* s) {
    return s ? s->impl.outputLatency() : 0;
}

int drums_stretch_output_seek_length(const DrumsStretch* s, double playback_rate) {
    return s ? s->impl.outputSeekLength(static_cast<float>(playback_rate)) : 0;
}

void drums_stretch_output_seek(
    DrumsStretch* s,
    const float* in_l,
    const float* in_r,
    int in_frames
) {
    if (!s || !in_l || !in_r || in_frames <= 0) return;
    const float* inputs[2] = { in_l, in_r };
    s->impl.outputSeek(inputs, in_frames);
}

void drums_stretch_seek(
    DrumsStretch* s,
    const float* in_l,
    const float* in_r,
    int in_frames,
    double playback_rate
) {
    if (!s || !in_l || !in_r || in_frames <= 0) return;
    const float* inputs[2] = { in_l, in_r };
    s->impl.seek(inputs, in_frames, playback_rate);
}

void drums_stretch_process(
    DrumsStretch* s,
    const float* in_l,
    const float* in_r,
    int in_frames,
    float* out_l,
    float* out_r,
    int out_frames
) {
    if (!s || !out_l || !out_r || out_frames <= 0) return;
    const float* inputs[2] = { in_l, in_r };
    float* outputs[2] = { out_l, out_r };
    s->impl.process(inputs, in_frames, outputs, out_frames);
}

} // extern "C"
