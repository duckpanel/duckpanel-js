#include "ExceptionHook.h"
#if !TARGET_OS_WATCH
#include <sys/sysctl.h>
#include <unistd.h>

static atomic_bool captured;
static thread_t mainPort;
static uintptr_t mainLow, mainHigh;
static pthread_once_t once = PTHREAD_ONCE_INIT;
static bool traced;

// Set by a crash handler while it runs; none is installed yet, so both stay empty.
_Atomic(pthread_t) DPCrashing;
_Atomic(thread_t) DPSuspendedTarget;

static void checkDebugger(void) {
    int mib[] = { CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid() };
    struct kinfo_proc info = {0};
    size_t size = sizeof(info);
    traced = sysctl(mib, 4, &info, &size, NULL, 0) != 0 || (info.kp_proc.p_flag & P_TRACED);
}

void DPMainCapture(void) {
    if (pthread_main_np() != 1 || atomic_load(&captured)) return;
    pthread_t self = pthread_self();
    mainPort = pthread_mach_thread_np(self);
    mainHigh = (uintptr_t)pthread_get_stackaddr_np(self);
    mainLow = mainHigh - pthread_get_stacksize_np(self);
    atomic_store_explicit(&captured, true, memory_order_release);
}

int DPSampleMain(uintptr_t *out, int max) {
    if (!atomic_load_explicit(&captured, memory_order_acquire)) return 0;
    return DPSample(mainPort, mainLow, mainHigh, out, max);
}

int DPSample(thread_t target, uintptr_t low, uintptr_t high, uintptr_t *out, int max) {
    if (atomic_load(&DPCrashing) || !target || !out || max <= 0) return 0;
    pthread_once(&once, checkDebugger);
    if (traced || target == pthread_mach_thread_np(pthread_self())) return 0;
    if (max > 100) max = 100;
#if defined(__arm64__)
    arm_thread_state64_t state;
    mach_msg_type_number_t size = ARM_THREAD_STATE64_COUNT;
    int flavor = ARM_THREAD_STATE64;
#else
    x86_thread_state64_t state;
    mach_msg_type_number_t size = x86_THREAD_STATE64_COUNT;
    int flavor = x86_THREAD_STATE64;
#endif
    int count = 0;
    thread_t empty = MACH_PORT_NULL;
    // Publish before suspension so a fault on this thread can release the target.
    if (!atomic_compare_exchange_strong(&DPSuspendedTarget, &empty, target)) return 0;
    bool crashing = atomic_load(&DPCrashing);
    if (crashing || thread_suspend(target) != KERN_SUCCESS) {
        atomic_store(&DPSuspendedTarget, MACH_PORT_NULL);
        return 0;
    }
    // The handler may have tried to resume the target before suspension.
    if (atomic_load(&DPSuspendedTarget) != target || atomic_load(&DPCrashing)) {
        thread_resume(target);
        return 0;
    }
    if (thread_get_state(target, flavor, (thread_state_t)&state, &size) != KERN_SUCCESS)
        goto resume;
#if defined(__arm64__)
    uintptr_t pc = __darwin_arm_thread_state64_get_pc(state);
    uintptr_t lr = __darwin_arm_thread_state64_get_lr(state);
    uintptr_t fp = __darwin_arm_thread_state64_get_fp(state);
#else
    uintptr_t pc = state.__rip;
    uintptr_t lr = pc; // x86 has no link register.
    uintptr_t fp = state.__rbp;
#endif
    count = DPStackFrames(pc, lr, fp, low, high, out, max);
resume:
    if (atomic_exchange(&DPSuspendedTarget, MACH_PORT_NULL)) thread_resume(target);
    return count;
}
#endif
