#include <cstddef>
#include <limits>

extern "C" int audiocode_stretch_finite(
    const float *const *, int, float *const *, int, int, int, bool
) noexcept;

// Adapt Blood's checked planar slice ABI to the vendored Signalsmith wrapper.
// No allocation, callbacks or retained pointers cross this boundary.
extern "C" int ac_native_stretch(
    const float *left, size_t in_length, const float *right, size_t in_right,
    float *out_left, size_t out_length, float *out_right, size_t out_right_length,
    int channels, int rate, int preview
) noexcept {
    const auto bound = std::numeric_limits<int>::max();
    if (in_length != in_right || out_length != out_right_length ||
        !in_length || !out_length || in_length > bound || out_length > bound ||
        channels < 1 || channels > 2 || rate < 8000 || rate > 192000) return 2;
    const float *input[] = { left, right };
    float *output[] = { out_left, out_right };
    return audiocode_stretch_finite(input, static_cast<int>(in_length),
        output, static_cast<int>(out_length), channels, rate, preview != 0);
}
