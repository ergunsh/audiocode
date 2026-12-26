#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <sys/resource.h>

// Opt-in telemetry only. Match the process-wide units used by the Rust audit.
// The CPU-only probe around DSP does not open files.
extern "C" int ac_process_usage(std::uint64_t *values, std::size_t count) noexcept {
    rusage data{};
    if (count < 1 || getrusage(RUSAGE_SELF, &data) != 0) return 0;
    values[0] = (data.ru_utime.tv_sec + data.ru_stime.tv_sec) * 1000000ULL +
        data.ru_utime.tv_usec + data.ru_stime.tv_usec;
    if (count < 2) return 1;
#if defined(__APPLE__)
    values[1] = data.ru_maxrss;
#else
    values[1] = data.ru_maxrss * 1024ULL;
#endif
#if defined(__linux__)
    // ru_maxrss may still include the launcher's pre-exec address space.
    if (auto *file = std::fopen("/proc/self/status", "r")) {
        char line[256];
        // Avoid the C23 scanf symbols on recent build hosts. The kernel
        // supplies an unsigned decimal count of KiB in this field.
        while (std::fgets(line, sizeof(line), file)) {
            if (std::strncmp(line, "VmHWM:", 6) != 0) continue;
            const char *p = line + 6;
            while (*p == ' ' || *p == '\t') ++p;
            std::uint64_t kb = 0;
            while (*p >= '0' && *p <= '9') kb = kb * 10 + (*p++ - '0');
            if (kb && std::strncmp(p, " kB", 3) == 0) values[1] = kb * 1024ULL;
            break;
        }
        std::fclose(file);
    }
#endif
    return 1;
}
