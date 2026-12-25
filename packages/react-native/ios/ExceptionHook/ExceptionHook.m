#import "ExceptionHook.h"
#import <Foundation/Foundation.h>
#include <stdatomic.h>
#include <unistd.h>
#include <pthread.h>

// Only normal client queues wait. The exception callback makes one nonblocking
// attempt to claim the pre-opened descriptor and its pre-encoded breadcrumb ring.
struct DPWriter {
    int fd;
    DPAfter after;
    void *context;
    struct DPWriter *previous;
    unsigned next, count;
    char crumbs[100][2048];
    size_t lengths[100];
};
static DPWriter *current;
static _Atomic(NSUncaughtExceptionHandler *) chained;
static pthread_mutex_t clients = PTHREAD_MUTEX_INITIALIZER;
static atomic_flag busy = ATOMIC_FLAG_INIT;
static char buffer[1024 + 8192 + 100 * 2048 + 102 + 100 * 2049];

static void enter(void) {
    while (atomic_flag_test_and_set(&busy)) sched_yield();
}

// NUL-separated UTF-8 strings, then newline-separated JSON crumbs.
static char *field(char *out, NSString *value, CFIndex limit) {
    CFIndex used = 0;
    if (value) {
        CFStringGetBytes((__bridge CFStringRef)value, CFRangeMake(0, value.length),
                         kCFStringEncodingUTF8, '?', false, (UInt8 *)out, limit, &used);
    }
    for (CFIndex i = 0; i < used; ++i) if (!out[i]) out[i] = '?';
    out[used] = 0;
    return out + used + 1;
}

static atomic_flag handling = ATOMIC_FLAG_INIT;
static atomic_bool cancelled, started;

int DPCancelled(void) { return atomic_load(&cancelled); }

int DPExceptionStarted(void) { return atomic_load(&started); }

void DPAttempt(void (^work)(void)) {
    @try { work(); }
    @catch (NSException *exception) { atomic_store(&cancelled, true); }
}

static void capture(NSException *exception) {
    NSUncaughtExceptionHandler *next = atomic_load(&chained);
    if (atomic_flag_test_and_set(&handling)) {
        atomic_store(&cancelled, true);
        if (next) next(exception);
        return;
    }
    atomic_store(&cancelled, false);
    // From here on JavaScript builds and sends nothing in this process.
    if (current) atomic_store(&started, true);
    DPAfter after = NULL;
    void *context = NULL;
    char name[1025];
    NSArray<NSString *> *symbols = exception.callStackSymbols;
    if (!atomic_flag_test_and_set(&busy)) {
        DPWriter *w = current;
        if (w) {
            char *p = field(buffer, exception.name, 1024);
            p = field(p, exception.reason, 8192);
            for (NSUInteger i = 0; i < MIN(symbols.count, 100); ++i)
                p = field(p, symbols[i], 2048);
            for (unsigned i = 0; i < w->count; ++i) {
                unsigned slot = (w->next + 100 - w->count + i) % 100;
                memcpy(p, w->crumbs[slot], w->lengths[slot]);
                p += w->lengths[slot];
                *p++ = '\n';
            }
            ssize_t written = write(w->fd, buffer, p - buffer);
            bool synced = fsync(w->fd) == 0 && written == p - buffer;
#if !TARGET_OS_WATCH
            if (synced) atomic_store(&DPWritten, true);
#endif
            if (synced && w->after) {
                strlcpy(name, buffer, sizeof(name));
                after = w->after;
                context = (void *)CFRetain(w->context);
            }
        }
        atomic_flag_clear(&busy);
    }
    if (after) {
        if (!DPCancelled()) after(context, name);
        CFRelease(context);
    }
    if (next) next(exception);
    atomic_flag_clear(&handling);
}

DPWriter *DPInstall(int fd, DPAfter after, void *context) {
    DPWriter *w = calloc(1, sizeof(*w));
    if (!w) return NULL;
    w->fd = fd;
    w->after = after;
    w->context = context;
    pthread_mutex_lock(&clients);
    enter();
    w->previous = current;
    current = w;
#if !TARGET_OS_WATCH
    atomic_store(&DPSignalFD, fd);
#endif
    atomic_flag_clear(&busy);
    if (!w->previous) {
#if !TARGET_OS_WATCH
        DPSignalsStart();
#endif
        atomic_store(&chained, NSGetUncaughtExceptionHandler());
        NSSetUncaughtExceptionHandler(capture);
    }
    pthread_mutex_unlock(&clients);
    return w;
}

void DPRemove(DPWriter *w) {
    pthread_mutex_lock(&clients);
    enter();
    DPWriter **link = &current;
    while (*link != w) link = &(*link)->previous;
    *link = w->previous;
#if !TARGET_OS_WATCH
    atomic_store(&DPSignalFD, current ? current->fd : -1);
    if (!current) DPSignalsStop();
    // A signal reader may still be using the old descriptor. Only removal waits.
    while (atomic_load(&DPReading)) sched_yield();
#endif
    atomic_flag_clear(&busy);
    if (!current && NSGetUncaughtExceptionHandler() == capture)
        NSSetUncaughtExceptionHandler(atomic_load(&chained));
    pthread_mutex_unlock(&clients);
    close(w->fd);
    free(w);
}

void DPAppend(DPWriter *w, const void *bytes, size_t length) {
    if (length > 2048) return;
    enter();
    memcpy(w->crumbs[w->next], bytes, length);
    w->lengths[w->next] = length;
    w->next = (w->next + 1) % 100;
    if (w->count < 100) ++w->count;
    atomic_flag_clear(&busy);
}

void DPClear(DPWriter *w) {
    enter();
    w->count = w->next = 0;
    atomic_flag_clear(&busy);
}

#if !TARGET_OS_WATCH
char *DPSignalCrumbs(int fd, char *out) {
    if (atomic_flag_test_and_set(&busy)) return out;
    DPWriter *w = current;
    if (w && w->fd == fd) {
        for (unsigned i = 0; i < w->count; ++i) {
            unsigned slot = (w->next + 100 - w->count + i) % 100;
            for (size_t j = 0; j < w->lengths[slot]; ++j) *out++ = w->crumbs[slot][j];
            *out++ = '\n';
        }
    }
    atomic_flag_clear(&busy);
    return out;
}
#endif
