#if defined(__APPLE__)
#include <cmath>
#include <cstdint>
#include <cstring>

// LLVM combines Rust's equal-power pan into Darwin's paired operation.
// Separate sinf/cosf calls can differ by one ULP on Apple silicon.
extern "C" std::uint64_t ac_mac_pan(float angle) noexcept {
    float gains[2];
    __sincosf(angle, &gains[1], &gains[0]);
    std::uint64_t bits;
    std::memcpy(&bits, gains, sizeof(bits));
    return bits; // left in the low word on both supported Mac architectures
}
#endif
