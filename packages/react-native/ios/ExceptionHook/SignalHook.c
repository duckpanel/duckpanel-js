#include "ExceptionHook.h"
#if !TARGET_OS_WATCH
#include <dispatch/dispatch.h>
#include <signal.h>
#include <sys/ucontext.h>
#include <unistd.h>

_Static_assert(ATOMIC_POINTER_LOCK_FREE == 2 && ATOMIC_INT_LOCK_FREE == 2 &&
               ATOMIC_BOOL_LOCK_FREE == 2, "Signal-safe atomics required");

_Atomic(pthread_t) DPCrashing;
_Atomic(thread_t) DPSuspendedTarget;
atomic_bool DPWritten, DPReading;
atomic_int DPSignalFD = -1;

// 0xff cannot occur in a UTF-8 exception name.
#define SIGNAL_MARKER "\xffSIG\0"
#define RECORD(sig, message) [sig] = { SIGNAL_MARKER #sig "\0" message, sizeof(SIGNAL_MARKER #sig "\0" message) }
static const struct { const char *data; size_t length; } records[NSIG] = {
    RECORD(SIGSEGV, "Invalid memory access"), RECORD(SIGBUS, "Invalid memory access"),
    RECORD(SIGILL, "Illegal instruction"), RECORD(SIGFPE, "Arithmetic exception"),
    RECORD(SIGTRAP, "Trace or breakpoint trap"), RECORD(SIGABRT, "Abort"),
    RECORD(SIGSYS, "Bad system call")
};
static atomic_bool chained;
static struct sigaction previous[NSIG];
static uintptr_t addresses[100];
static const DPImage *modules[50];
// F + address:index, M + base:uuid:arch:flag:name, each NUL terminated.
static char body[100 * 24 + 50 * 128 + 100 * 2049];

static char *hex(char *p, uintptr_t value, unsigned digits) {
    while (digits) *p++ = "0123456789abcdef"[(value >> (4 * --digits)) & 15];
    return p;
}

static char *stack(char *p, pthread_t self, ucontext_t *context) {
    unsigned count = 0, used = 0;
    if (!context || !context->uc_mcontext) return p;
    const mcontext_t mc = context->uc_mcontext;
    uintptr_t top = (uintptr_t)pthread_get_stackaddr_np(self);
    uintptr_t low = top - pthread_get_stacksize_np(self);
#if defined(__arm64__)
    uintptr_t pc = __darwin_arm_thread_state64_get_pc(mc->__ss);
    uintptr_t lr = __darwin_arm_thread_state64_get_lr(mc->__ss);
    uintptr_t fp = __darwin_arm_thread_state64_get_fp(mc->__ss);
#else
    uintptr_t pc = mc->__ss.__rip;
    uintptr_t lr = pc; // x86 has no link register.
    uintptr_t fp = mc->__ss.__rbp;
#endif
    count = DPStackFrames(pc, lr, fp, low, top, addresses, 100);
    for (unsigned i = 0; i < count; ++i) {
        const DPImage *image = DPImageAt(DPImageFind(addresses[i]));
        if (!image) continue;
        unsigned index = 0;
        while (index < used && modules[index] != image) ++index;
        if (index == 50) continue;
        if (index == used) modules[used++] = image;
        *p++ = 'F';
        p = hex(p, addresses[i], 16);
        *p++ = ':';
        p = hex(p, index, 2);
        *p++ = 0;
    }
    for (unsigned i = 0; i < used; ++i) {
        const DPImage *image = modules[i];
        *p++ = 'M';
        p = hex(p, image->base, 16);
        *p++ = ':';
        for (unsigned j = 0; j < 16; ++j) p = hex(p, image->uuid[j], 2);
        *p++ = ':';
        for (const char *s = image->arch; *s; ++s) *p++ = *s;
        *p++ = ':';
        *p++ = image->inApp ? '1' : '0';
        *p++ = ':';
        for (const char *s = image->name; *s; ++s) *p++ = *s;
        *p++ = 0;
    }
    return p;
}

static void handle(int sig, siginfo_t *info, void *uap) {
    thread_t target = atomic_exchange(&DPSuspendedTarget, MACH_PORT_NULL);
    if (target) thread_resume(target);
    pthread_t self = pthread_self(), owner = NULL;
    if (!atomic_compare_exchange_strong(&DPCrashing, &owner, self)) {
        if (owner != self) {
            sleep(1);
            sleep(1);
        }
    } else {
        atomic_store(&DPReading, true);
        int fd = atomic_load(&DPSignalFD);
        if (fd >= 0 && !atomic_load(&DPWritten)) {
            write(fd, records[sig].data, records[sig].length);
            fsync(fd);
            char *end = stack(body, self, uap);
            end = DPSignalCrumbs(fd, end);
            write(fd, body, end - body);
            fsync(fd);
        }
        atomic_store(&DPReading, false);
    }
    DPSignalsStop();
    const struct sigaction *old = &previous[sig];
    // Darwin uses positive SI_USER and SI_QUEUE codes for sent signals.
    int sent = info && (info->si_code <= 0 || info->si_code == SI_USER ||
                        info->si_code == SI_QUEUE);
#if defined(__arm64__)
    // Darwin can report SEGV_ACCERR or ILL_ILLTRP even for raise().
    // Exception class 0x15 is SVC64 (a system call), not a hardware fault.
    const ucontext_t *context = uap;
    if (context && context->uc_mcontext &&
        (context->uc_mcontext->__es.__esr >> 26) == 0x15) sent = 1;
#endif
    if (old->sa_handler != SIG_DFL && old->sa_handler != SIG_IGN &&
        old->sa_sigaction != handle) {
        // A later reporter may have saved us before a close and reopen.
        if (atomic_exchange(&chained, true)) {
            // Retrying a faulting instruction must not re-enter that reporter.
            struct sigaction action = { .sa_handler = SIG_DFL };
            sigaction(sig, &action, NULL);
        } else if (old->sa_flags & SA_SIGINFO) old->sa_sigaction(sig, info, uap);
        else old->sa_handler(sig);
    }
    // A sent signal has no faulting instruction to retry. Queue it for return
    // only if the earlier handler left the default action in place.
    struct sigaction current;
    if (sent && !sigaction(sig, NULL, &current) && current.sa_handler == SIG_DFL)
        raise(sig);
}

void DPSignalsStop(void) {
    for (int sig = 1; sig < NSIG; ++sig) {
        struct sigaction action;
        if (records[sig].data && !sigaction(sig, NULL, &action) &&
            action.sa_sigaction == handle) sigaction(sig, &previous[sig], NULL);
    }
}

#if !TARGET_OS_TV
static void installAlternateStack(void) {
    static char alternate[64 * 1024] __attribute__((aligned(16)));
    stack_t stack = { .ss_sp = alternate, .ss_size = sizeof(alternate) };
    stack_t existing;
    if (!sigaltstack(NULL, &existing) && (existing.ss_flags & SS_DISABLE))
        sigaltstack(&stack, NULL);
}

void DPPrepareMainStack(void) {
    if (pthread_main_np() == 1) installAlternateStack();
}
#endif

void DPSignalsStart(void) {
    atomic_store(&chained, false);
    DPImagesStart();
#if !TARGET_OS_TV
    if (pthread_main_np() == 1) installAlternateStack();
    else dispatch_async(dispatch_get_main_queue(), ^{ installAlternateStack(); });
#endif
    struct sigaction action = { .sa_flags = SA_SIGINFO | SA_ONSTACK };
    action.sa_sigaction = handle;
    for (int sig = 1; sig < NSIG; ++sig) {
        if (records[sig].data) sigaction(sig, &action, &previous[sig]);
    }
}
#endif
