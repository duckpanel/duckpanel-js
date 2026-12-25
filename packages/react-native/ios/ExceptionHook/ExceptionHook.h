#include <stddef.h>

typedef struct DPWriter DPWriter;
typedef void (*DPAfter)(void *, const char *);
DPWriter *DPInstall(int fd, DPAfter after, void *context);
void DPAttempt(void (^work)(void));
int DPCancelled(void);
int DPExceptionStarted(void);
void DPRemove(DPWriter *writer);
void DPAppend(DPWriter *writer, const void *bytes, size_t length);
void DPClear(DPWriter *writer);

#include <stdint.h>
#include <stdbool.h>

typedef struct {
    uintptr_t base, textEnd;
    uint8_t uuid[16];
    const char *arch;
    bool inApp;
    char name[64];
} DPImage;

void DPImagesStart(void);
int DPImageCount(void);
const DPImage *DPImageAt(int index);
int DPImageFind(uintptr_t addr);

#include <TargetConditionals.h>
#if !TARGET_OS_WATCH
#if !TARGET_OS_TV
void DPPrepareMainStack(void);
#endif
void DPSignalsStart(void);
void DPSignalsStop(void);
#include <mach/mach.h>
void DPMainCapture(void);
int DPSampleMain(uintptr_t *out, int max);
int DPSample(thread_t target, uintptr_t low, uintptr_t high, uintptr_t *out, int max);
#ifndef __swift__
#include <stdatomic.h>
#include <pthread.h>
extern _Atomic(pthread_t) DPCrashing;
extern _Atomic(thread_t) DPSuspendedTarget;
extern atomic_bool DPWritten, DPReading;
extern atomic_int DPSignalFD;
char *DPSignalCrumbs(int fd, char *out);
#endif

// Both callers can run while another thread holds locks. Only read the bounded
// frame chain and write into caller-provided storage.
static inline int DPStackFrames(uintptr_t pc, uintptr_t lr, uintptr_t fp, uintptr_t low,
                                uintptr_t high, uintptr_t *out, int max) {
    if (max <= 0) return 0;
    const uintptr_t mask = 0x0000ffffffffffffULL;
    int count = 0;
    out[count++] = pc & mask;
    lr &= mask;
    // A call immediately before a trap leaves LR pointing at the trap itself.
    if (count < max && lr != out[0]) out[count++] = lr;
    const uintptr_t first = fp;
    while (count < max && !(fp & 7) && fp >= low && fp < high && high - fp >= 16) {
        const uintptr_t *pair = (const uintptr_t *)fp;
        uintptr_t addr = pair[1] & mask;
        if (fp != first || count == 1 || addr != lr) out[count++] = addr;
        if (pair[0] <= fp) break;
        fp = pair[0];
    }
    return count;
}
#endif
