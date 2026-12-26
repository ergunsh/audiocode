#include "signalsmith-stretch.h"
#include <new>

namespace {
// The upstream algorithm requests lookahead and historical context. Symmetric
// endpoint extension is computed virtually, within the borrowed input slices.
struct Input {
    const float *const *channels;
    int frames;
    int offset;
    struct Channel {
        const float *samples;
        int frames;
        int offset;
        float operator[](int frame) const {
            const auto position = static_cast<long long>(offset) + frame;
            const auto period = 2LL * frames;
            const auto wrapped = (position % period + period) % period;
            return samples[wrapped < frames ? wrapped : period - 1 - wrapped];
        }
    };
    Channel operator[](int channel) const { return {channels[channel], frames, offset}; }
};

// Store only the latency prefix. The remainder writes straight into the
// caller's final buffer, avoiding a second full-length PCM allocation/copy.
struct Output {
    float *const *channels;
    std::vector<std::vector<float>> &prefix;
    int latency;
    int offset;
    struct Channel {
        float *samples;
        std::vector<float> &prefix;
        int latency;
        int offset;
        float &operator[](int frame) const {
            const auto position = static_cast<long long>(offset) + frame;
            return position < latency ? prefix[position] : samples[position - latency];
        }
    };
    Channel operator[](int channel) const {
        return {channels[channel], prefix[channel], latency, offset};
    }
};
}

// Only called through the checked engine wrappers. No exception crosses the ABI.
extern "C" int audiocode_stretch_finite(
    const float *const *input, int input_frames,
    float *const *output, int output_frames,
    int channels, int sample_rate, bool preview
) noexcept {
    try {
        signalsmith::stretch::SignalsmithStretch<float> stretch(0);
        stretch.configure(channels, static_cast<int>(sample_rate * (preview ? 0.06 : 0.08)), static_cast<int>(sample_rate * 0.002), false);

        // Finite PCM uses symmetric endpoint extension for spectral windows.
        // Give the STFT its complete past/future window at frame zero, then
        // drain with the same boundary condition instead of folding the end.
        const int latency = stretch.outputLatency();
        Input source{input, input_frames, stretch.inputLatency() - stretch.seekLength()};
        stretch.seek(source, stretch.seekLength(), double(input_frames)/output_frames);
        source.offset = stretch.inputLatency();
        std::vector<std::vector<float>> prefix(channels, std::vector<float>(latency));
        Output destination{output, prefix, latency, 0};
        stretch.process(source, input_frames, destination, output_frames);
        destination.offset = output_frames;
        source.offset += input_frames;
        const auto padding_wide = std::llround(double(latency)*input_frames/output_frames);
        if (padding_wide + input_frames > std::numeric_limits<int>::max()) return 1;
        const int padding = static_cast<int>(padding_wide);
        stretch.process(source, padding, destination, latency);
        return 0;
    } catch (const std::bad_alloc &) {
        return 1;
    } catch (...) {
        return 2;
    }
}
